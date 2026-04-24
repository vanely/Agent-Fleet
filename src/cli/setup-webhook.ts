/**
 * setup-webhook — auto-create the Discord #fleet channel + webhook.
 *
 * Uses the existing Discord bot credentials to:
 *   1. Find our guild (first one the bot is in)
 *   2. Locate or create a #fleet text channel
 *   3. Create a webhook named "Fleet Coordinator" on that channel
 *   4. Write the webhook URL into agent-co/.env as FLEET_COORDINATOR_WEBHOOK_URL
 *   5. Restart the dispatcher service so it picks up the env change
 *
 * If the bot lacks Manage Channels / Manage Webhooks permission, the script
 * reports clearly and prints manual-setup instructions as a fallback.
 *
 * Idempotent: safe to re-run. Existing channel + webhook get reused.
 *
 * Run: cd ~/Projects/agent-fleet && npx tsx src/cli/setup-webhook.ts
 */
import 'dotenv/config'
import { readFileSync, writeFileSync, existsSync } from 'fs'
import { execFileSync } from 'child_process'
import { Client, GatewayIntentBits, ChannelType, PermissionFlagsBits } from 'discord.js'

const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN
if (!BOT_TOKEN) {
  console.error('DISCORD_BOT_TOKEN required. Source ~/Projects/agent-co/agent-company/.env and retry.')
  process.exit(1)
}

const ENV_PATH = '/home/vnly/Projects/agent-co/agent-company/.env'
const CHANNEL_NAME = 'fleet'
const WEBHOOK_NAME = 'Fleet Coordinator'
const WEBHOOK_ENV_KEY = 'FLEET_COORDINATOR_WEBHOOK_URL'

async function main(): Promise<void> {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildWebhooks],
  })

  await new Promise<void>((resolve, reject) => {
    client.once('clientReady', () => resolve())
    client.once('error', reject)
    void client.login(BOT_TOKEN)
  })
  console.log(`[setup-webhook] logged in as ${client.user?.tag}`)

  // Pick the first guild the bot is in. Single-tenant assumption — matches our setup.
  const guilds = await client.guilds.fetch()
  if (guilds.size === 0) {
    console.error('[setup-webhook] Bot is not in any guilds. Invite it to your Discord server first.')
    process.exit(2)
  }
  const guild = await guilds.first()!.fetch()
  console.log(`[setup-webhook] guild: ${guild.name}`)

  // Check perms before attempting to create
  const me = await guild.members.fetchMe()
  const canManageChannels = me.permissions.has(PermissionFlagsBits.ManageChannels)
  const canManageWebhooks = me.permissions.has(PermissionFlagsBits.ManageWebhooks)
  if (!canManageWebhooks) {
    console.error('\n[setup-webhook] ❌ Bot lacks MANAGE_WEBHOOKS permission.')
    printManualInstructions()
    process.exit(3)
  }

  // 1. Find or create the #fleet channel
  let channel = guild.channels.cache.find(c =>
    c.type === ChannelType.GuildText && c.name === CHANNEL_NAME,
  )
  if (!channel) {
    if (!canManageChannels) {
      console.error(`\n[setup-webhook] ❌ No #${CHANNEL_NAME} channel exists and bot lacks MANAGE_CHANNELS permission.`)
      printManualInstructions()
      process.exit(4)
    }
    console.log(`[setup-webhook] creating #${CHANNEL_NAME} channel...`)
    channel = await guild.channels.create({
      name: CHANNEL_NAME,
      type: ChannelType.GuildText,
      topic: 'Fleet coordination — task completions, escalations, and memory proposals from agent employees',
    })
    console.log(`[setup-webhook] ✓ created #${CHANNEL_NAME} (id: ${channel.id})`)
  } else {
    console.log(`[setup-webhook] ✓ found existing #${CHANNEL_NAME} (id: ${channel.id})`)
  }

  if (channel.type !== ChannelType.GuildText) {
    console.error(`[setup-webhook] ❌ #${CHANNEL_NAME} exists but is not a text channel.`)
    process.exit(5)
  }

  // 2. Find or create the webhook
  const webhooks = await channel.fetchWebhooks()
  let webhook = webhooks.find(w => w.name === WEBHOOK_NAME)
  if (!webhook) {
    console.log(`[setup-webhook] creating webhook "${WEBHOOK_NAME}"...`)
    webhook = await channel.createWebhook({
      name: WEBHOOK_NAME,
      reason: 'agent-fleet coordinator channel',
    })
    console.log(`[setup-webhook] ✓ created webhook`)
  } else {
    console.log(`[setup-webhook] ✓ found existing webhook`)
  }

  const webhookUrl = webhook.url
  console.log(`[setup-webhook] webhook URL (first 40): ${webhookUrl.slice(0, 40)}...`)

  // 3. Write to .env
  upsertEnv(ENV_PATH, WEBHOOK_ENV_KEY, webhookUrl)
  console.log(`[setup-webhook] ✓ wrote ${WEBHOOK_ENV_KEY} to ${ENV_PATH}`)

  // 4. Restart dispatcher so it picks up the env
  try {
    execFileSync('systemctl', ['--user', 'restart', 'agentco-fleet-dispatcher.service'], { stdio: 'inherit' })
    console.log(`[setup-webhook] ✓ dispatcher restarted`)
  } catch (err: any) {
    console.warn(`[setup-webhook] ⚠ dispatcher restart failed: ${err.message}. Run manually: systemctl --user restart agentco-fleet-dispatcher.service`)
  }

  // 5. Send a test message so we can see #fleet come alive
  await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: '👋 **Fleet coordination channel online.** Future employee task completions, escalations, and memory proposals will appear here.',
    }),
  })
  console.log(`[setup-webhook] ✓ test message sent to #${CHANNEL_NAME}`)

  await client.destroy()
  console.log(`\n✓ setup complete`)
}

function upsertEnv(path: string, key: string, value: string): void {
  let contents = existsSync(path) ? readFileSync(path, 'utf-8') : ''
  const line = `${key}=${value}`
  const keyRe = new RegExp(`^${key}=.*$`, 'm')
  if (keyRe.test(contents)) {
    contents = contents.replace(keyRe, line)
  } else {
    if (!contents.endsWith('\n')) contents += '\n'
    contents += `\n# Fleet dispatcher coordination — auto-created ${new Date().toISOString()}\n${line}\n`
  }
  writeFileSync(path, contents, 'utf-8')
}

function printManualInstructions(): void {
  console.error(`
Manual setup (until bot has perms):

1. In Discord, create a text channel called #${CHANNEL_NAME} (or whatever you prefer)
2. Channel settings → Integrations → Webhooks → New Webhook
3. Name it "Fleet Coordinator", copy the webhook URL
4. Add to ${ENV_PATH}:

     FLEET_COORDINATOR_WEBHOOK_URL=<paste url>

5. Restart dispatcher:

     systemctl --user restart agentco-fleet-dispatcher.service
`)
}

main().catch(err => {
  console.error('[setup-webhook] fatal:', err)
  process.exit(1)
})
