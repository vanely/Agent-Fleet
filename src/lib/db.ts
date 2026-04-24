/**
 * Shared Postgres pool + small query helpers used across CLI + dispatcher.
 */
import { Pool } from 'pg'

let pool: Pool | null = null

export function getPool(databaseUrl: string): Pool {
  if (!pool) {
    pool = new Pool({ connectionString: databaseUrl, max: 4, idleTimeoutMillis: 30_000 })
  }
  return pool
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end()
    pool = null
  }
}

export async function recordEvent(
  databaseUrl: string,
  taskId: string,
  eventType: string,
  payload: Record<string, unknown> = {},
): Promise<void> {
  try {
    await getPool(databaseUrl).query(
      `INSERT INTO fleet.task_events (task_id, event_type, payload) VALUES ($1, $2, $3)`,
      [taskId, eventType, payload],
    )
  } catch (err: any) {
    console.warn(`[fleet] recordEvent failed: ${err.message}`)
  }
}
