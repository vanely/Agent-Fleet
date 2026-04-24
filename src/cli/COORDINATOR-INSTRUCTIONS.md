# Fleet Coordinator — Setup Instructions

**Purpose:** Configure the channel where the fleet dispatcher posts task events (completions, escalations, memory proposals). The coordinator channel is where the human operator watches the fleet work without needing to run CLI commands.

Two platforms are supported — Telegram (recommended, simpler) and Discord (also supported, more setup). You can enable either, both, or neither. Neither is enabled by default.

---

## Telegram (recommended)

### One-command setup

From a terminal:

```bash
cd ~/Projects/agent-fleet
set -a && source /home/vnly/Projects/agent-co/agent-company/.env && set +a
npx tsx src/cli/setup-telegram-coordinator.ts
```

The script walks you through it. Follow the prompts.

### What the script does (for reference)

1. **Pauses the telegram-bot service** — Telegram allows only one `getUpdates` consumer per bot token at a time, so the fleet setup temporarily takes over polling.
2. **Drains stale updates** — ensures we only capture NEW messages, not anything queued up.
3. **Prints instructions** and waits up to 120 seconds for you to:
   - Create a new Telegram group (any name — "Fleet", "Pocket's Team", whatever fits)
   - Add your Pocket bot to the group
   - Send any message in the new group (e.g. "register")
4. **Captures the new group's chat_id** — the first message from a non-primary chat.
5. **Writes** `FLEET_COORDINATOR_TELEGRAM_CHAT_ID=<id>` to `~/Projects/agent-co/agent-company/.env` (upsert — won't duplicate).
6. **Restarts** the telegram-bot and the fleet dispatcher so both pick up the new env.
7. **Sends a confirmation** message in the new group so you visibly know it worked.

### How it works after setup

Every fleet event posts to the coordinator group in real time:

```
✓ tafiti · task 9f4fc601 · completed
[employee's result preview here]

🚨 tatua · task 40746f95 · needs_input
**ESCALATION:** Can't answer — the arb bot isn't part of my equipped stack...

💡 kazi · task 2a8c10f3 · memory_proposal
(the full task result also lands here; the memory_proposal is logged separately
in fleet.task_events for Pocket to merge during review)
```

Pocket (the coordinator) is subscribed to the same group — sees the events alongside you.

---

## Discord (alternative)

Only needed if you want Discord coordination instead of (or in addition to) Telegram.

### One-command setup (if the bot has `MANAGE_WEBHOOKS` permission)

```bash
cd ~/Projects/agent-fleet
set -a && source /home/vnly/Projects/agent-co/agent-company/.env && set +a
npx tsx src/cli/setup-webhook.ts
```

The script finds or creates a `#fleet` text channel, creates a "Fleet Coordinator" webhook, writes the URL to `.env`, and restarts the dispatcher.

### If the bot lacks permission

Two options:

**Option A — grant the permission, then re-run:**
1. Discord → Server Settings → Roles → Pocket's role → enable **Manage Webhooks** (and **Manage Channels** if the `#fleet` channel doesn't exist yet)
2. Re-run the one-command setup above.

**Option B — create manually:**
1. Create a `#fleet` text channel in Discord
2. Channel settings → Integrations → Webhooks → **New Webhook**
3. Name it "Fleet Coordinator" → copy the URL
4. Add to `~/Projects/agent-co/agent-company/.env`:
   ```
   FLEET_COORDINATOR_WEBHOOK_URL=<paste the URL>
   ```
5. Restart dispatcher:
   ```bash
   systemctl --user restart agentco-fleet-dispatcher.service
   ```

---

## Running both Telegram + Discord at the same time

Set both env vars. The dispatcher sends to each in parallel; failures for one don't block the other.

```
FLEET_COORDINATOR_TELEGRAM_CHAT_ID=-1001234567890
FLEET_COORDINATOR_WEBHOOK_URL=https://discord.com/api/webhooks/.../...
```

---

## Disabling the coordinator channel

Leave the env vars unset (or remove them from `.env`). The dispatcher silently skips the notification step. Task results still land in Postgres (`fleet.tasks.result`) — you see them via:

```bash
cd ~/Projects/agent-fleet && npx tsx src/cli/fleet.ts tail --limit 20
```

---

## Rotating the coordinator (e.g. moving to a new group)

Telegram:
```bash
# Edit ~/Projects/agent-co/agent-company/.env — delete the old line:
#   FLEET_COORDINATOR_TELEGRAM_CHAT_ID=...
# Then re-run setup:
cd ~/Projects/agent-fleet
set -a && source /home/vnly/Projects/agent-co/agent-company/.env && set +a
npx tsx src/cli/setup-telegram-coordinator.ts
```

Discord: delete the webhook in Discord UI, re-run `setup-webhook.ts` (it'll create a new one).

---

## Troubleshooting

**Telegram setup script times out waiting for a new chat.**
You likely sent the message in your primary chat (the one you talk to Pocket in) — the script ignores those. Create a SEPARATE group; add the bot; send a message IN THE GROUP.

**Fleet events aren't posting anywhere after setup.**
Check dispatcher logs:
```bash
tail -50 ~/Projects/agent-fleet/dispatcher.log
systemctl --user status agentco-fleet-dispatcher.service
```
If the dispatcher is down: `systemctl --user restart agentco-fleet-dispatcher.service`.
If the dispatcher is up but notifications fail: check the env var value is present and valid (`grep FLEET_COORDINATOR ~/Projects/agent-co/agent-company/.env`).

**Telegram messages arrive but formatting is garbled.**
The dispatcher uses MarkdownV2 and auto-falls-back to plain text if the parse fails. If you see raw backticks/asterisks, the fallback fired — not broken, just unformatted. Usually caused by special characters in employee names or result text.

**Multiple people should see fleet events.**
Telegram: add them to the group. They see everything.
Discord: they need access to the `#fleet` channel.

---

## Why the coordinator channel matters

Before this: you'd run `fleet tail` to see what the fleet was doing. Pull-based, requires a terminal.

After this: events stream to you — Telegram push notifications on your phone, Discord sidebar unread badge. You see what the fleet finished without asking.

Pocket benefits too: since I subscribe to the same channel (via Telegram's `memory.messages` persistence), I can review the fleet's recent output before picking my next delegation. Keeps the coordinator-side context fresh.
