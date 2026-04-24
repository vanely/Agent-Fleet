/**
 * Fleet dispatcher — long-running service that:
 *   1. Polls fleet.tasks for status='pending'
 *   2. For each, looks up the employee + their session UUID
 *   3. Spawns `claude --resume <uuid> -p "<task>"` in the employee's CWD
 *   4. Parses output for ESCALATION / normal result
 *   5. Writes result back to fleet.tasks + fleet.task_events
 *   6. (If configured) posts a summary to the #fleet Discord channel via webhook
 *
 * Runs as a systemd user service — see systemd/agentco-fleet-dispatcher.service.
 */
import 'dotenv/config'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { getPool, closePool, recordEvent } from './lib/db.js'
import { listPending, updateTaskStatus } from './lib/fleet-api.js'
import { getEmployee } from './lib/registry.js'

const execFileAsync = promisify(execFile)

const DATABASE_URL = process.env.DATABASE_URL
  ?? `postgres://agentco:${process.env.POSTGRES_PASSWORD ?? 'super_strong_database_password_min_16_chars'}@localhost:5432/${process.env.POSTGRES_DB ?? 'agentco'}`

const POLL_INTERVAL_MS = Number(process.env.FLEET_POLL_MS ?? 5_000)
const CLAUDE_TIMEOUT_MS = Number(process.env.FLEET_CLAUDE_TIMEOUT_MS ?? 10 * 60_000)
const MODEL = process.env.FLEET_MODEL ?? 'opus'
const COORDINATOR_WEBHOOK = process.env.FLEET_COORDINATOR_WEBHOOK_URL  // Discord webhook for #fleet (optional)
const COORDINATOR_TG_TOKEN   = process.env.FLEET_COORDINATOR_TELEGRAM_TOKEN   ?? process.env.TELEGRAM_BOT_TOKEN
const COORDINATOR_TG_CHAT_ID = process.env.FLEET_COORDINATOR_TELEGRAM_CHAT_ID  // separate chat for fleet events
const TELEGRAM_MSG_LIMIT = 4000

let running = true
process.on('SIGINT',  () => { running = false; console.log('\n[dispatcher] SIGINT') })
process.on('SIGTERM', () => { running = false; console.log('\n[dispatcher] SIGTERM') })

async function main(): Promise<void> {
  console.log(`[dispatcher] started · db=${DATABASE_URL.replace(/:[^:@]*@/, ':***@')} · poll=${POLL_INTERVAL_MS}ms · model=${MODEL}`)

  while (running) {
    try {
      const pending = await listPending(DATABASE_URL, 5)
      for (const task of pending) {
        if (!running) break
        await runTask(task.id)
      }
    } catch (err: any) {
      console.error(`[dispatcher] poll error: ${err.message}`)
    }
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS))
  }

  await closePool()
  console.log('[dispatcher] clean exit')
  process.exit(0)
}

async function runTask(taskId: string): Promise<void> {
  const task = await getPool(DATABASE_URL).query<{
    id: string; employee_name: string; prompt: string; context: Record<string, unknown>
  }>(
    `SELECT id, employee_name, prompt, context FROM fleet.tasks WHERE id = $1 AND status = 'pending'`,
    [taskId],
  )
  if (task.rows.length === 0) return   // someone else grabbed it or it was cancelled
  const t = task.rows[0]

  const emp = await getEmployee(DATABASE_URL, t.employee_name)
  if (!emp) {
    await updateTaskStatus(DATABASE_URL, taskId, 'failed', { error: `Employee ${t.employee_name} not found` })
    return
  }

  await updateTaskStatus(DATABASE_URL, taskId, 'in_progress')
  await recordEvent(DATABASE_URL, taskId, 'spawned', {
    employee: emp.name, cwd: emp.cwd, has_session: !!emp.session_uuid,
  })

  const startedMs = Date.now()
  console.log(`[dispatcher] ▶ ${emp.name}: ${t.prompt.slice(0, 100).replace(/\n/g, ' ')}...`)

  // Build claude args
  const args = ['--dangerously-skip-permissions', '--model', MODEL]
  if (emp.session_uuid) {
    args.push('--resume', emp.session_uuid)
  } else {
    args.push('--name', emp.name)
  }
  // Flatten context into a prefix if any was provided
  const contextPrefix = Object.keys(t.context).length > 0
    ? `\n\n---\nContext from Pocket:\n${JSON.stringify(t.context, null, 2)}\n---\n\n`
    : ''
  const finalPrompt = `${t.prompt}${contextPrefix}`
  args.push('-p', finalPrompt, '--output-format', 'json')

  try {
    const { stdout } = await execFileAsync('claude', args, {
      cwd: emp.cwd,
      timeout: CLAUDE_TIMEOUT_MS,
      maxBuffer: 20 * 1024 * 1024,
      env: { ...process.env },
    })

    let resultText = stdout
    try {
      const parsed = JSON.parse(stdout)
      resultText = parsed.result ?? stdout
    } catch { /* plain text output */ }

    const durationMs = Date.now() - startedMs
    const escalation = extractEscalation(resultText)

    // Detect self-improvement proposals alongside the main result. An employee
    // may return both a task result AND a PROPOSED MEMORY UPDATE — we log the
    // proposal as its own event so the coordinator can review & merge.
    const proposal = extractMemoryProposal(resultText)
    if (proposal) {
      await recordEvent(DATABASE_URL, taskId, 'memory_proposal', { proposal })
      console.log(`[dispatcher] 💡 ${emp.name} proposed memory update: ${proposal.slice(0, 100)}...`)
    }

    if (escalation) {
      await updateTaskStatus(DATABASE_URL, taskId, 'needs_input', {
        result: resultText, escalation, duration_ms: durationMs,
      })
      await recordEvent(DATABASE_URL, taskId, 'needs_input', { preview: escalation.slice(0, 200) })
      await notifyCoordinator(emp.name, 'needs_input', taskId, escalation)
      console.log(`[dispatcher] 🚨 ${emp.name} ESCALATION after ${durationMs}ms`)
    } else {
      await updateTaskStatus(DATABASE_URL, taskId, 'completed', {
        result: resultText, duration_ms: durationMs,
      })
      await recordEvent(DATABASE_URL, taskId, 'completed', {
        preview: resultText.slice(0, 200), duration_ms: durationMs,
      })
      await notifyCoordinator(emp.name, 'completed', taskId, resultText)
      console.log(`[dispatcher] ✓ ${emp.name} done in ${durationMs}ms`)
    }
  } catch (err: any) {
    const durationMs = Date.now() - startedMs
    const errMsg = err.message ?? String(err)
    await updateTaskStatus(DATABASE_URL, taskId, 'failed', {
      error: errMsg.slice(0, 1000), duration_ms: durationMs,
    })
    await recordEvent(DATABASE_URL, taskId, 'failed', { error: errMsg.slice(0, 500) })
    await notifyCoordinator(emp.name, 'failed', taskId, errMsg)
    console.error(`[dispatcher] ✗ ${emp.name} failed in ${durationMs}ms: ${errMsg.slice(0, 200)}`)
  }
}

/** Detect the ESCALATION: pattern from the employee template. */
function extractEscalation(text: string): string | null {
  const match = text.match(/\*\*ESCALATION:\*\*\s*(.+?)(?:\n\n|\n##|$)/s)
  return match ? match[1].trim() : null
}

/** Detect PROPOSED MEMORY UPDATE markers — the self-improvement pathway.
 *  Employees emit these when they notice a pattern worth capturing across
 *  multiple tasks. Pocket reviews and decides what lands in shared memory. */
function extractMemoryProposal(text: string): string | null {
  const match = text.match(/\*\*PROPOSED MEMORY UPDATE:\*\*\s*(.+?)(?:\n\n|\n##|$)/s)
  return match ? match[1].trim() : null
}

async function notifyCoordinator(
  employee: string,
  event: 'completed' | 'failed' | 'needs_input',
  taskId: string,
  preview: string,
): Promise<void> {
  const emoji = event === 'completed' ? '✓' : event === 'failed' ? '✗' : '🚨'
  const shortId = taskId.slice(0, 8)

  // Send to both Discord (if configured) and Telegram (if configured) in
  // parallel. Either can be disabled by leaving the env var unset.
  await Promise.all([
    COORDINATOR_WEBHOOK ? notifyDiscord(employee, event, shortId, preview, emoji) : Promise.resolve(),
    (COORDINATOR_TG_TOKEN && COORDINATOR_TG_CHAT_ID)
      ? notifyTelegram(employee, event, shortId, preview, emoji)
      : Promise.resolve(),
  ])
}

async function notifyDiscord(
  employee: string, event: string, shortId: string, preview: string, emoji: string,
): Promise<void> {
  const body = preview.length > 1800 ? preview.slice(0, 1800) + '...' : preview
  try {
    await fetch(COORDINATOR_WEBHOOK!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: `${emoji} **${employee}** · task \`${shortId}\` · ${event}\n\`\`\`\n${body}\n\`\`\``,
      }),
    })
  } catch (err: any) {
    console.warn(`[dispatcher] Discord notify failed: ${err.message}`)
  }
}

async function notifyTelegram(
  employee: string, event: string, shortId: string, preview: string, emoji: string,
): Promise<void> {
  // Compose the message. Telegram has a 4096-char limit; we reserve 200 chars
  // for the header + formatting and chunk the body if needed.
  const header = `${emoji} *${escapeMd(employee)}* · task \`${shortId}\` · ${escapeMd(event)}`
  const bodyBudget = TELEGRAM_MSG_LIMIT - header.length - 50
  const body = preview.length > bodyBudget ? preview.slice(0, bodyBudget) + '...' : preview

  try {
    const res = await fetch(`https://api.telegram.org/bot${COORDINATOR_TG_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: COORDINATOR_TG_CHAT_ID,
        text: `${header}\n\n\`\`\`\n${body}\n\`\`\``,
        parse_mode: 'MarkdownV2',
      }),
    })
    if (!res.ok) {
      // Markdown parse is the most common failure — retry plain.
      const plain = `${emoji} ${employee} · task ${shortId} · ${event}\n\n${body}`
      await fetch(`https://api.telegram.org/bot${COORDINATOR_TG_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: COORDINATOR_TG_CHAT_ID, text: plain }),
      })
    }
  } catch (err: any) {
    console.warn(`[dispatcher] Telegram notify failed: ${err.message}`)
  }
}

/** Minimal MarkdownV2 escape — protects the header from special chars in
 *  employee names / event types. The code-fenced body doesn't need escaping. */
function escapeMd(s: string): string {
  return s.replace(/([_*\[\]()~`>#+=|{}.!\\$-])/g, '\\$1')
}

main().catch(err => {
  console.error('[dispatcher] fatal:', err)
  process.exit(1)
})
