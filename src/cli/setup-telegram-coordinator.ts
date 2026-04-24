/**
 * setup-telegram-coordinator — one-shot script to register a Telegram group
 * as the fleet's coordination channel.
 *
 * Flow:
 *   1. Pause the telegram-bot service (so we can poll getUpdates without
 *      conflict — only one consumer per bot token at a time)
 *   2. Print instructions: "Create a Telegram group, add your Pocket bot,
 *      send a message there like 'register fleet'"
 *   3. Poll getUpdates every 2s; when we see a message from a chat other than
 *      your primary chat, capture its chat_id
 *   4. Write FLEET_COORDINATOR_TELEGRAM_CHAT_ID=<id> to agent-co/.env
 *   5. Restart telegram-bot + fleet dispatcher
 *   6. Send a confirmation message to the new chat — you know it worked when
 *      Pocket says "hi" in the new group.
 *
 * If you already know the chat_id (e.g. from another tool), skip this and
 * just add the env var manually.
 */
import 'dotenv/config'
import { readFileSync, writeFileSync, existsSync } from 'fs'
import { execFileSync } from 'child_process'

const BOT_TOKEN    = process.env.TELEGRAM_BOT_TOKEN
const PRIMARY_CHAT = process.env.TELEGRAM_CHAT_ID
const ENV_PATH     = '/home/vnly/Projects/agent-co/agent-company/.env'
const STOP_SCRIPT  = '/home/vnly/Projects/agent-co/agent-company/telegram-bot/stop.sh'
const START_SCRIPT = '/home/vnly/Projects/agent-co/agent-company/telegram-bot/start.sh'
const POLL_TIMEOUT_S = 120
const POLL_INTERVAL_MS = 2_000

if (!BOT_TOKEN)    { console.error('TELEGRAM_BOT_TOKEN required'); process.exit(1) }
if (!PRIMARY_CHAT) { console.error('TELEGRAM_CHAT_ID required (your primary chat with the bot)'); process.exit(1) }

async function tg<T = unknown>(method: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json() as { ok: boolean; result?: T; description?: string }
  if (!data.ok) throw new Error(`Telegram ${method}: ${data.description}`)
  return data.result as T
}

function sh(cmd: string, ...args: string[]): void {
  try { execFileSync(cmd, args, { stdio: 'inherit' }) }
  catch (err: any) { console.warn(`  (non-fatal) ${cmd} ${args.join(' ')} failed: ${err.message}`) }
}

function upsertEnv(path: string, key: string, value: string): void {
  let contents = existsSync(path) ? readFileSync(path, 'utf-8') : ''
  const line = `${key}=${value}`
  const keyRe = new RegExp(`^${key}=.*$`, 'm')
  if (keyRe.test(contents)) {
    contents = contents.replace(keyRe, line)
  } else {
    if (!contents.endsWith('\n')) contents += '\n'
    contents += `\n# Fleet coordination Telegram chat — auto-registered ${new Date().toISOString()}\n${line}\n`
  }
  writeFileSync(path, contents, 'utf-8')
}

async function main(): Promise<void> {
  console.log(`\n── Telegram fleet-coordinator setup ──────────────────────────`)
  console.log(`Primary chat:  ${PRIMARY_CHAT} (reserved for you ↔ Pocket)`)
  console.log(`We'll register the FIRST new chat that messages the bot.\n`)

  // 1. Pause telegram-bot so we can poll without conflict
  console.log(`[1/5] Pausing telegram-bot service...`)
  sh(STOP_SCRIPT)
  // Pkill hard-reset in case the PID file is stale
  try { execFileSync('pkill', ['-f', 'tsx src/bot.ts']) } catch { /* none running */ }
  await new Promise(r => setTimeout(r, 3_000))

  // 2. Drain any existing updates so we only see NEW messages
  console.log(`[2/5] Draining stale updates...`)
  const drain = await tg<Array<{ update_id: number }>>('getUpdates', { timeout: 0, limit: 100 })
  let lastUpdateId = drain.length > 0 ? drain[drain.length - 1].update_id : 0

  // 3. Print instructions
  console.log(`\n── Do this in Telegram now ──`)
  console.log(`  1. Create a new Telegram group (any name — e.g. "Fleet")`)
  console.log(`  2. Add your Pocket bot to the group`)
  console.log(`  3. Send any message in the group (e.g. "register")`)
  console.log(`\nWaiting up to ${POLL_TIMEOUT_S}s for a message from a non-primary chat...\n`)

  // 4. Poll for a new chat_id
  const deadline = Date.now() + POLL_TIMEOUT_S * 1_000
  let newChatId: string | null = null
  let newChatTitle: string | null = null

  while (Date.now() < deadline && !newChatId) {
    try {
      const updates = await tg<Array<{
        update_id: number
        message?: { chat: { id: number; type: string; title?: string } }
        my_chat_member?: { chat: { id: number; type: string; title?: string } }
      }>>('getUpdates', { offset: lastUpdateId + 1, timeout: 10 })

      for (const u of updates) {
        lastUpdateId = u.update_id
        const chat = u.message?.chat ?? u.my_chat_member?.chat
        if (!chat) continue
        if (String(chat.id) === String(PRIMARY_CHAT)) {
          console.log(`  (skipping message in primary chat ${chat.id})`)
          continue
        }
        newChatId = String(chat.id)
        newChatTitle = chat.title ?? `(${chat.type} ${chat.id})`
        console.log(`\n✓ Captured chat: ${newChatTitle} (id: ${newChatId})`)
        break
      }
    } catch (err: any) {
      console.warn(`  poll error (non-fatal): ${err.message}`)
      await new Promise(r => setTimeout(r, POLL_INTERVAL_MS))
    }
  }

  if (!newChatId) {
    console.error(`\n❌ Timed out waiting for a new chat. Restart the bot and try again.`)
    sh(START_SCRIPT)
    process.exit(2)
  }

  // 5. Write env + restart services + confirm
  console.log(`\n[3/5] Writing FLEET_COORDINATOR_TELEGRAM_CHAT_ID=${newChatId} to ${ENV_PATH}`)
  upsertEnv(ENV_PATH, 'FLEET_COORDINATOR_TELEGRAM_CHAT_ID', newChatId)

  console.log(`[4/5] Restarting telegram-bot...`)
  sh(START_SCRIPT)

  console.log(`[5/5] Restarting fleet dispatcher...`)
  sh('systemctl', '--user', 'restart', 'agentco-fleet-dispatcher.service')

  // Confirmation message in the new chat
  try {
    await tg('sendMessage', {
      chat_id: newChatId,
      text: `✓ *Fleet coordinator registered*\n\nFrom now on, task completions, escalations, and memory proposals from your agent employees will post here.`,
      parse_mode: 'MarkdownV2',
    })
  } catch {
    // Plain fallback
    await tg('sendMessage', {
      chat_id: newChatId,
      text: `✓ Fleet coordinator registered. Task events will now post here.`,
    })
  }

  console.log(`\n✓ setup complete`)
  console.log(`  New chat: ${newChatTitle} (${newChatId})`)
  console.log(`  Dispatcher is now posting task events there.\n`)
}

main().catch(err => {
  console.error('[setup] fatal:', err)
  // Try to bring the bot back up even on failure
  sh(START_SCRIPT)
  process.exit(1)
})
