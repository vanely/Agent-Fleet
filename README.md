# agent-fleet

Orchestration layer for a fleet of specialized Claude CLI agents ("employees"). Each employee has its own role, CWD, and persistent session. Tasks flow through Postgres; results stream back via the `@agentco/messaging` library (Discord webhook to the `#fleet` channel).

This is a **pluggable tool** — it lives outside agent-co and can be used by any project that needs agent orchestration. It depends on:
- The `@agentco/messaging` package (for Discord notification back to the coordinator)
- A running Postgres instance
- The `claude` CLI on PATH

## What's here

```
agent-fleet/
├── package.json             # deps: pg, @agentco/messaging
├── sql/schema.sql           # fleet.employees, fleet.tasks, fleet.task_events
├── src/
│   ├── cli/
│   │   ├── init.ts          # npm run init — bootstrap employees + sessions
│   │   └── fleet.ts         # `fleet roster|delegate|status|tail`
│   ├── lib/
│   │   ├── db.ts            # shared Postgres pool
│   │   ├── registry.ts      # discover + look up employees
│   │   └── fleet-api.ts     # delegate/await/status helpers (programmatic)
│   ├── dispatcher.ts        # long-running service that spawns claude per task
│   └── types.ts
├── systemd/                 # systemd unit file for the dispatcher
└── employees/               # populated by `init` — one dir per employee
    ├── kazi/                # CLAUDE.md + memory/ → symlink
    ├── sanaa/
    └── ...
```

## Setup

```bash
cd ~/Projects/agent-fleet
npm install

# 1. Bootstrap: applies schema, creates employee dirs, spawns claude once per
#    employee to get their session UUIDs, writes fleet.employees rows.
npm run init

# 2. Enable the dispatcher via systemd:
cp systemd/agentco-fleet-dispatcher.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now agentco-fleet-dispatcher.service

# 3. Verify
systemctl --user status agentco-fleet-dispatcher.service
tail -f dispatcher.log
```

## Usage

### As a CLI

```bash
# Who's on the team?
npx tsx src/cli/fleet.ts roster

# Delegate a task (fire and forget)
npx tsx src/cli/fleet.ts delegate --to kazi "Write a Postgres migration to add a 'priority' column to memory.messages"

# Delegate + wait for completion
npx tsx src/cli/fleet.ts delegate --to tatua "Look at dashboard.log for the last 24h and summarize any errors" --wait

# Status
npx tsx src/cli/fleet.ts status <task-id-prefix>

# Recent activity
npx tsx src/cli/fleet.ts tail
npx tsx src/cli/fleet.ts tail --employee kazi --limit 10
```

### Programmatically (from inside another script)

```ts
import { delegate, awaitTask } from 'agent-fleet/src/lib/fleet-api.js'

const taskId = await delegate({
  databaseUrl: process.env.DATABASE_URL!,
  to: 'kazi',
  prompt: 'Refactor the relay server to use the new messaging lib',
  context: { files: ['relay/src/server.ts'] },
})
const result = await awaitTask(process.env.DATABASE_URL!, taskId)
console.log(result.result)
```

## Concepts

**Employees** are persistent Claude CLI sessions. One session per employee, stable UUID, own CWD, own CLAUDE.md (built from the shared role definition). Context accumulates across tasks — Kazi on her 50th coding task has the memory of the first 49.

**Tasks** are discrete units of work. Each is a row in `fleet.tasks`. The dispatcher picks up `pending` rows, spawns `claude --resume <uuid> -p "<prompt>"` in the employee's CWD, parses the response, writes it back.

**Escalations** use the syntax from the employee template:
```
**ESCALATION:** <what's blocked> — <what you tried> — <what you need from Pocket>
```
When the dispatcher sees this, it marks the task `needs_input` instead of `completed`. The coordinator (Pocket) sees it in the #fleet channel and decides how to unblock.

**Memory sharing.** Each employee's CWD has `memory/` symlinked to the shared agent-co memory dir. Read-only access — employees reference patterns and rules but don't write new memory files (Pocket owns that).

## Environment variables

| Name | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | built from POSTGRES_* | Postgres connection |
| `FLEET_POLL_MS` | 5000 | Dispatcher poll interval |
| `FLEET_CLAUDE_TIMEOUT_MS` | 600000 | Per-task timeout |
| `FLEET_MODEL` | opus | Claude model for employees |
| `FLEET_COORDINATOR_WEBHOOK_URL` | unset | Discord webhook for #fleet notifications |

## Operating

Check the fleet daily:
```bash
npx tsx src/cli/fleet.ts roster       # confirm all 7 are idle + have sessions
npx tsx src/cli/fleet.ts tail         # recent activity
tail -50 dispatcher.log               # look for errors
```

Rotate a stuck employee (rare — happens if a session's context gets poisoned):
```bash
# Null out the session UUID — next task will fall back to --name mode, creating a fresh session
psql -c "UPDATE fleet.employees SET session_uuid = NULL WHERE name = 'kazi'"
```
