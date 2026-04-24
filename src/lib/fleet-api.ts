/**
 * fleet-api — programmatic interface for creating + inspecting tasks.
 *
 * Used by both the CLI (`fleet delegate`) and external consumers (if I want
 * to delegate to an employee from inside my main session, I'd use this).
 */
import { getPool, recordEvent } from './db.js'
import type { Task, TaskStatus } from '../types.js'

export interface DelegateParams {
  databaseUrl: string
  to: string                  // employee name
  prompt: string
  context?: Record<string, unknown>
  createdBy?: string
}

export async function delegate(p: DelegateParams): Promise<string> {
  const { databaseUrl, to, prompt, context = {}, createdBy = 'pocket' } = p

  // Verify employee exists
  const empCheck = await getPool(databaseUrl).query(
    `SELECT name FROM fleet.employees WHERE LOWER(name) = LOWER($1)`,
    [to],
  )
  if (empCheck.rows.length === 0) {
    throw new Error(`Unknown employee: ${to}`)
  }

  const res = await getPool(databaseUrl).query<{ id: string }>(
    `INSERT INTO fleet.tasks (employee_name, created_by, prompt, context, status)
     VALUES ($1, $2, $3, $4, 'pending')
     RETURNING id`,
    [empCheck.rows[0].name, createdBy, prompt, JSON.stringify(context)],
  )
  const taskId = res.rows[0].id
  await recordEvent(databaseUrl, taskId, 'created', { to, prompt_preview: prompt.slice(0, 120) })
  return taskId
}

export async function getTask(databaseUrl: string, taskId: string): Promise<Task | null> {
  const res = await getPool(databaseUrl).query<Task>(
    `SELECT * FROM fleet.tasks WHERE id = $1`,
    [taskId],
  )
  return res.rows[0] ?? null
}

/** Wait for a task to reach a terminal state (completed / failed / needs_input). */
export async function awaitTask(
  databaseUrl: string,
  taskId: string,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<Task> {
  const timeoutMs = opts.timeoutMs ?? 10 * 60 * 1000
  const pollMs = opts.pollMs ?? 2_000
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    const task = await getTask(databaseUrl, taskId)
    if (!task) throw new Error(`Task ${taskId} not found`)
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'needs_input') {
      return task
    }
    await new Promise(r => setTimeout(r, pollMs))
  }
  throw new Error(`Task ${taskId} timed out after ${timeoutMs}ms`)
}

/** Pending tasks awaiting dispatch. */
export async function listPending(databaseUrl: string, limit = 50): Promise<Task[]> {
  const res = await getPool(databaseUrl).query<Task>(
    `SELECT * FROM fleet.tasks WHERE status = 'pending' ORDER BY created_at LIMIT $1`,
    [limit],
  )
  return res.rows
}

/** Recent tasks across all employees (for status views). */
export async function listRecent(
  databaseUrl: string,
  opts: { limit?: number; employee?: string; status?: TaskStatus } = {},
): Promise<Task[]> {
  const limit = opts.limit ?? 20
  const conditions: string[] = []
  const params: unknown[] = []
  if (opts.employee) { params.push(opts.employee); conditions.push(`employee_name = $${params.length}`) }
  if (opts.status)   { params.push(opts.status);   conditions.push(`status = $${params.length}`) }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  params.push(limit)
  const res = await getPool(databaseUrl).query<Task>(
    `SELECT * FROM fleet.tasks ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  )
  return res.rows
}

export async function updateTaskStatus(
  databaseUrl: string,
  taskId: string,
  status: TaskStatus,
  fields: Partial<Pick<Task, 'result' | 'escalation' | 'error' | 'duration_ms'>> = {},
): Promise<void> {
  const updates: string[] = ['status = $2']
  const params: unknown[] = [taskId, status]
  let idx = 3
  if (status === 'in_progress') updates.push(`started_at = NOW()`)
  if (status === 'completed' || status === 'failed') updates.push(`completed_at = NOW()`)
  if (fields.result !== undefined)      { params.push(fields.result);      updates.push(`result = $${idx++}`) }
  if (fields.escalation !== undefined)  { params.push(fields.escalation);  updates.push(`escalation = $${idx++}`) }
  if (fields.error !== undefined)       { params.push(fields.error);       updates.push(`error = $${idx++}`) }
  if (fields.duration_ms !== undefined) { params.push(fields.duration_ms); updates.push(`duration_ms = $${idx++}`) }

  await getPool(databaseUrl).query(
    `UPDATE fleet.tasks SET ${updates.join(', ')} WHERE id = $1`,
    params,
  )
}
