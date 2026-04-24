#!/usr/bin/env node
/**
 * fleet — CLI for Pocket to manage the employee fleet.
 *
 * Commands:
 *   fleet roster                  list all employees + status
 *   fleet delegate --to <name> "<task>" [--context <json>] [--wait]
 *   fleet status <task-id>
 *   fleet tail [--employee <name>] [--limit 20]
 *   fleet clear <task-id>
 *
 * For programmatic delegation (from inside my session) import fleet-api
 * directly instead of shelling out.
 */
import 'dotenv/config'
import { delegate, getTask, awaitTask, listRecent } from '../lib/fleet-api.js'
import { listEmployees } from '../lib/registry.js'
import { closePool } from '../lib/db.js'

const DATABASE_URL = process.env.DATABASE_URL
  ?? `postgres://agentco:${process.env.POSTGRES_PASSWORD ?? 'super_strong_database_password_min_16_chars'}@localhost:5432/${process.env.POSTGRES_DB ?? 'agentco'}`

const args = process.argv.slice(2)
const cmd = args.shift() ?? 'roster'

function flag(name: string): string | undefined {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
function flagPresent(name: string): boolean {
  return args.includes(`--${name}`)
}

async function main(): Promise<void> {
  switch (cmd) {
    case 'roster': await roster(); break
    case 'delegate': await doDelegate(); break
    case 'status': await doStatus(); break
    case 'tail': await doTail(); break
    case 'help':
    default:
      console.log(`\nfleet CLI\n`)
      console.log(`  fleet roster                                        list employees`)
      console.log(`  fleet delegate --to <name> "<task>" [--wait]        spawn a task`)
      console.log(`  fleet status <task-id>                              inspect a task`)
      console.log(`  fleet tail [--employee <name>] [--limit 20]         recent tasks`)
      console.log(``)
  }
  await closePool()
}

async function roster(): Promise<void> {
  const emps = await listEmployees(DATABASE_URL)
  if (emps.length === 0) {
    console.log('No employees. Run: npm run init')
    return
  }
  console.log(`\n── Fleet roster ──────────────────────────────────────────`)
  for (const e of emps) {
    const session = e.session_uuid ? e.session_uuid.slice(0, 8) : '(none)'
    const last = e.last_task_at ? new Date(e.last_task_at).toISOString().slice(0, 16).replace('T', ' ') : 'never'
    console.log(`  ${e.name.padEnd(14)} [${e.status}]  session=${session}  last=${last}  ${e.role}`)
  }
  console.log()
}

async function doDelegate(): Promise<void> {
  const to = flag('to')
  const prompt = args.find(a => !a.startsWith('--') && a !== to)
  const contextRaw = flag('context')
  const wait = flagPresent('wait')

  if (!to || !prompt) {
    console.error('Usage: fleet delegate --to <name> "<task>" [--context <json>] [--wait]')
    process.exit(1)
  }

  const context = contextRaw ? JSON.parse(contextRaw) : {}
  const taskId = await delegate({ databaseUrl: DATABASE_URL, to, prompt, context })
  console.log(`Task created: ${taskId}`)
  console.log(`Delegated to: ${to}`)

  if (wait) {
    console.log(`Waiting for completion...`)
    const task = await awaitTask(DATABASE_URL, taskId, { timeoutMs: 10 * 60_000 })
    console.log(`\n── Result ──────────────────────────────────────`)
    console.log(`Status: ${task.status}`)
    console.log(`Duration: ${task.duration_ms ?? '?'}ms`)
    if (task.escalation) console.log(`\n🚨 ESCALATION:\n${task.escalation}\n`)
    if (task.result)     console.log(`\n${task.result}\n`)
    if (task.error)      console.log(`\n⚠ ERROR: ${task.error}\n`)
  } else {
    console.log(`Run \`fleet status ${taskId.slice(0, 8)}\` to check, or \`fleet tail\` to watch all recent.`)
  }
}

async function doStatus(): Promise<void> {
  const idPrefix = args[0]
  if (!idPrefix) { console.error('Usage: fleet status <task-id>'); process.exit(1) }
  const task = await getTask(DATABASE_URL, idPrefix)
  if (!task) {
    // Try prefix match via tail
    const recent = await listRecent(DATABASE_URL, { limit: 50 })
    const match = recent.find(t => t.id.startsWith(idPrefix))
    if (match) return printTask(match)
    console.error(`Task not found: ${idPrefix}`)
    process.exit(1)
  }
  printTask(task)
}

function printTask(task: any): void {
  console.log(`\nTask ${task.id}`)
  console.log(`  Employee: ${task.employee_name}`)
  console.log(`  Status:   ${task.status}${task.duration_ms ? `  (${task.duration_ms}ms)` : ''}`)
  console.log(`  Created:  ${task.created_at}`)
  if (task.started_at)   console.log(`  Started:  ${task.started_at}`)
  if (task.completed_at) console.log(`  Done:     ${task.completed_at}`)
  console.log(`\n── Prompt ──`)
  console.log(task.prompt)
  if (task.escalation) { console.log(`\n🚨 ── Escalation ──`); console.log(task.escalation) }
  if (task.result)     { console.log(`\n── Result ──`); console.log(task.result) }
  if (task.error)      { console.log(`\n⚠ ── Error ──`); console.log(task.error) }
  console.log()
}

async function doTail(): Promise<void> {
  const employee = flag('employee')
  const limit = flag('limit') ? parseInt(flag('limit')!, 10) : 20
  const rows = await listRecent(DATABASE_URL, { limit, employee })
  console.log(`\n── Recent tasks ──────────────────────────────────────`)
  for (const t of rows) {
    const statusIcon = t.status === 'completed' ? '✓' : t.status === 'failed' ? '✗' :
                       t.status === 'needs_input' ? '🚨' : t.status === 'in_progress' ? '▶' : '⋯'
    const preview = t.prompt.slice(0, 60).replace(/\n/g, ' ')
    const when = new Date(t.created_at).toISOString().slice(11, 16)
    console.log(`  ${when}  ${statusIcon}  ${t.employee_name.padEnd(12)}  ${preview}`)
  }
  console.log()
}

main().catch(err => {
  console.error('Fatal:', err)
  process.exit(1)
})
