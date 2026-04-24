/**
 * Fleet types — shared between CLI, dispatcher, and fleet-api consumers.
 */

export type TaskStatus = 'pending' | 'in_progress' | 'needs_input' | 'completed' | 'failed'

export interface Employee {
  name: string
  role: string
  cwd: string
  session_uuid: string | null
  status: 'idle' | 'working' | 'blocked'
  last_task_at: string | null
}

export interface Task {
  id: string
  employee_name: string
  created_by: string
  prompt: string
  context: Record<string, unknown>
  status: TaskStatus
  result: string | null
  escalation: string | null
  error: string | null
  duration_ms: number | null
  created_at: string
  started_at: string | null
  completed_at: string | null
}

export interface FleetConfig {
  /** Postgres connection string. */
  databaseUrl: string
  /** Abs path to the repo that hosts the fleet (for spawning claude). */
  fleetRoot: string
  /** Abs path to shared memory dir — symlinked into each employee CWD. */
  sharedMemoryPath: string
  /** How often dispatcher polls for pending tasks (ms). */
  pollIntervalMs?: number
  /** Default claude model for employees. */
  model?: string
  /** Optional: Discord webhook URL for #fleet coordination channel. */
  coordinatorWebhookUrl?: string
}
