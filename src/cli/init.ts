/**
 * fleet init — bootstrap the fleet.
 *
 * Steps:
 *   1. Apply the SQL schema
 *   2. Discover employee definitions (Kazi, Sanaa, Tafiti, ...)
 *   3. For each employee:
 *      a. Create their CWD (agent-fleet/employees/<name>/)
 *      b. Write their CLAUDE.md (copied from the shared role definition)
 *      c. Symlink their memory/ → shared agent memory dir
 *      d. Spawn `claude --name <name> -p <init-prompt>` to create their session
 *      e. Scan ~/.claude/projects/<slug>/ for the new jsonl → that's the UUID
 *      f. INSERT INTO fleet.employees with the UUID
 *   4. Report
 *
 * Idempotent: safe to re-run. Existing employees are updated in place.
 */
import 'dotenv/config'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { mkdir, writeFile, symlink, readdir, readFile, stat, lstat, unlink } from 'fs/promises'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { homedir } from 'os'
import { getPool, closePool } from '../lib/db.js'
import { discoverEmployees, EMPLOYEE_DEFINITIONS_DIR } from '../lib/registry.js'

const execFileAsync = promisify(execFile)

const __filename = fileURLToPath(import.meta.url)
const FLEET_ROOT = dirname(dirname(dirname(__filename)))  // agent-fleet/
const EMPLOYEES_DIR = join(FLEET_ROOT, 'employees')
const SHARED_MEMORY = `${homedir()}/.claude/projects/-home-vnly-Projects-agent-co/memory`

const DATABASE_URL = process.env.DATABASE_URL
  ?? `postgres://agentco:${process.env.POSTGRES_PASSWORD ?? 'super_strong_database_password_min_16_chars'}@localhost:5432/${process.env.POSTGRES_DB ?? 'agentco'}`

async function applySchema(): Promise<void> {
  const sqlPath = join(FLEET_ROOT, 'sql', 'schema.sql')
  const sql = await readFile(sqlPath, 'utf-8')
  await getPool(DATABASE_URL).query(sql)
  console.log('✓ schema applied')
}

/** Find the Claude project slug for a given CWD. */
function projectSlugForCwd(cwd: string): string {
  return cwd.replace(/\//g, '-').replace(/^-/, '-')
}

/** Find the most-recently-created jsonl with customTitle matching `name`. */
async function findSessionUuidForEmployee(employeeName: string, cwd: string): Promise<string | null> {
  const projectDir = join(homedir(), '.claude', 'projects', projectSlugForCwd(cwd))
  try {
    const files = await readdir(projectDir)
    const needle = `"customTitle":"${employeeName}"`
    let best: { uuid: string; mtime: number } | null = null
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue
      const full = join(projectDir, f)
      const s = await stat(full)
      const content = await readFile(full, 'utf-8')
      if (!content.includes(needle)) continue
      if (!best || s.mtimeMs > best.mtime) {
        best = { uuid: f.replace('.jsonl', ''), mtime: s.mtimeMs }
      }
    }
    return best?.uuid ?? null
  } catch {
    return null
  }
}

async function ensureSymlink(linkPath: string, target: string): Promise<void> {
  try {
    const existing = await lstat(linkPath).catch(() => null)
    if (existing?.isSymbolicLink()) return  // already there
    if (existing) await unlink(linkPath)    // stale file/dir — remove
    await symlink(target, linkPath)
  } catch (err: any) {
    console.warn(`  ⚠ symlink ${linkPath} failed: ${err.message}`)
  }
}

async function initEmployee(
  employee: { name: string; role: string; definitionPath: string },
): Promise<void> {
  const cwd = join(EMPLOYEES_DIR, employee.name)
  console.log(`\n→ ${employee.name} (${employee.role})`)

  // (a) Create CWD
  await mkdir(cwd, { recursive: true })

  // (b) Write CLAUDE.md with the role definition + a note about the fleet
  const definition = await readFile(employee.definitionPath, 'utf-8')
  const claudeMd = `${definition}

---

## Fleet operating pattern

You are part of the agent-co employee fleet. Your manager is **Pocket** (Mpoki), who delegates tasks to you via the task queue. When you receive a task via \`claude -p\`:

1. **Read the task carefully.** If it's ambiguous, STOP and respond with an ESCALATION (see the employee template — \`**ESCALATION:** <blocked> — <tried> — <need from Pocket>\`). Pocket will clarify or reassign.
2. **Do the work** using your normal tools (Read, Edit, Bash, etc.). You can read from \`memory/\` (shared with other employees) but don't write there — that's Pocket's concern.
3. **Report cleanly.** Your response becomes the \`fleet.tasks.result\` field and is posted to the \`#fleet\` coordination channel. Keep it concise: what you did, what's notable, what Pocket should verify.

You are a specialist. Stay in your lane. If the task isn't a fit for you, ESCALATE — don't stretch into an area you're not good at.

## Self-improvement — you are expected to get better over time

Read \`memory/feedback_self_improvement_principle.md\` for the full protocol. The short version:

- Your role, rules, and patterns are LIVING. Static agents degrade; iterating agents compound.
- When you notice a heuristic that would have made a past task cleaner, propose it. When a pattern worked well, capture it.
- Propose updates IN YOUR RESPONSE via the marker:

    \`\`\`
    **PROPOSED MEMORY UPDATE:** <pattern noticed> — <why it matters> — <suggested phrasing>
    \`\`\`

- Pocket reviews proposals and decides what lands in shared memory. Don't write to memory yourself; propose, don't commit.
- Think creatively. Your role definition is a STARTING point, not a ceiling. Your value is the synthesis you layer on top.
`
  await writeFile(join(cwd, 'CLAUDE.md'), claudeMd, 'utf-8')

  // (c) Symlink shared memory
  await ensureSymlink(join(cwd, 'memory'), SHARED_MEMORY)

  // Check if we already have a session UUID for this employee
  const existing = await getPool(DATABASE_URL).query<{ session_uuid: string | null }>(
    `SELECT session_uuid FROM fleet.employees WHERE name = $1`,
    [employee.name],
  )
  let sessionUuid = existing.rows[0]?.session_uuid ?? null

  if (!sessionUuid) {
    // (d) Spawn claude to create the session
    const initPrompt = `You are ${employee.name}, ${employee.role}. Acknowledge your role in one sentence, then list the first 3 categories of task you'd be best suited to receive. That's it — short, specific.`
    console.log(`  spawning claude --name ${employee.name} to create session (this may take 20-40s)...`)
    try {
      const { stdout } = await execFileAsync('claude', [
        '--dangerously-skip-permissions',
        '--model', 'sonnet',  // init is cheap; save opus for real tasks
        '--name', employee.name,
        '-p', initPrompt,
        '--output-format', 'json',
      ], {
        cwd,
        timeout: 120_000,
        maxBuffer: 5 * 1024 * 1024,
      })
      const preview = stdout.slice(0, 200).replace(/\n/g, ' ')
      console.log(`  claude output preview: ${preview}...`)
    } catch (err: any) {
      console.warn(`  ⚠ claude init failed: ${err.message}`)
      // Even on failure, a session jsonl may exist. Proceed to scan.
    }

    // (e) Scan for the new session UUID
    sessionUuid = await findSessionUuidForEmployee(employee.name, cwd)
    if (sessionUuid) {
      console.log(`  session uuid: ${sessionUuid.slice(0, 8)}...`)
    } else {
      console.warn(`  ⚠ no session uuid found after init — subsequent tasks will fall back to --name mode`)
    }
  } else {
    console.log(`  existing session uuid: ${sessionUuid.slice(0, 8)}...`)
  }

  // (f) Upsert into fleet.employees
  await getPool(DATABASE_URL).query(
    `INSERT INTO fleet.employees (name, role, cwd, session_uuid, status, last_task_at)
     VALUES ($1, $2, $3, $4, 'idle', NOW())
     ON CONFLICT (name) DO UPDATE SET
       role = EXCLUDED.role,
       cwd = EXCLUDED.cwd,
       session_uuid = COALESCE(fleet.employees.session_uuid, EXCLUDED.session_uuid)`,
    [employee.name, employee.role, cwd, sessionUuid],
  )
  console.log(`  ✓ registered`)
}

async function main(): Promise<void> {
  console.log(`agent-fleet init`)
  console.log(`  fleet root:    ${FLEET_ROOT}`)
  console.log(`  employees dir: ${EMPLOYEES_DIR}`)
  console.log(`  shared memory: ${SHARED_MEMORY}`)
  console.log(`  definitions:   ${EMPLOYEE_DEFINITIONS_DIR}`)

  await applySchema()

  const employees = await discoverEmployees()
  console.log(`\nDiscovered ${employees.length} employee definitions`)

  for (const emp of employees) {
    await initEmployee(emp)
  }

  // Summary
  const summary = await getPool(DATABASE_URL).query(
    `SELECT name, role, session_uuid IS NOT NULL AS has_session FROM fleet.employees ORDER BY name`,
  )
  console.log(`\n── Fleet roster ──────────────────────────────────────`)
  for (const row of summary.rows) {
    console.log(`  ${row.name.padEnd(14)} ${row.has_session ? '✓' : '✗'}  ${row.role}`)
  }

  await closePool()
  console.log(`\n✓ fleet init complete`)
}

main().catch(err => {
  console.error('Fleet init failed:', err)
  process.exit(1)
})
