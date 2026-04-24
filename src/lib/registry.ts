/**
 * Employee registry. Reads role definitions from the shared agent-co docs
 * dir, seeds the fleet.employees table on bootstrap, and exposes lookups.
 */
import { readdir, readFile } from 'fs/promises'
import { join, basename } from 'path'
import { getPool } from './db.js'

/** Where the employee role definition markdown files live. */
export const EMPLOYEE_DEFINITIONS_DIR =
  `${process.env.HOME}/.agent-co/workspace/context/self-build/agents/employees`

/** Discover employee names from the filesystem. Each <name>.md (except the
 *  registry + template) is one employee. */
export async function discoverEmployees(): Promise<Array<{ name: string; role: string; definitionPath: string }>> {
  const files = await readdir(EMPLOYEE_DEFINITIONS_DIR)
  const employees: Array<{ name: string; role: string; definitionPath: string }> = []

  for (const f of files) {
    if (!f.endsWith('.md')) continue
    if (f === 'REGISTRY.md' || f === '_template.md') continue
    const name = basename(f, '.md')  // e.g. 'backend-engineer.md' → 'backend-engineer'
    const content = await readFile(join(EMPLOYEE_DEFINITIONS_DIR, f), 'utf-8')
    const firstLine = content.split('\n').find(l => l.startsWith('# ')) ?? ''
    const role = firstLine.replace(/^#\s*/, '').trim() || name
    employees.push({
      name: extractEmployeeNameFromRole(role) ?? name,
      role,
      definitionPath: join(EMPLOYEE_DEFINITIONS_DIR, f),
    })
  }
  return employees
}

/** Title lines look like "Kazi — Backend Engineer". Pull the first proper noun. */
function extractEmployeeNameFromRole(role: string): string | null {
  // Match "Kazi — Backend Engineer" or similar dash patterns
  const match = role.match(/^(\w+)\s*[—\-]/)
  return match ? match[1].toLowerCase() : null
}

/** Look up an employee by name (case-insensitive). */
export async function getEmployee(
  databaseUrl: string,
  name: string,
): Promise<{ name: string; role: string; cwd: string; session_uuid: string | null } | null> {
  const res = await getPool(databaseUrl).query<{
    name: string; role: string; cwd: string; session_uuid: string | null
  }>(
    `SELECT name, role, cwd, session_uuid FROM fleet.employees WHERE LOWER(name) = LOWER($1)`,
    [name],
  )
  return res.rows[0] ?? null
}

/** All employees, sorted by name. */
export async function listEmployees(databaseUrl: string): Promise<Array<{
  name: string; role: string; status: string; session_uuid: string | null; last_task_at: string | null
}>> {
  const res = await getPool(databaseUrl).query(
    `SELECT name, role, status, session_uuid, last_task_at FROM fleet.employees ORDER BY name`,
  )
  return res.rows
}
