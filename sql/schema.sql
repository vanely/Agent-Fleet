-- ================================================================
-- agent-fleet — orchestration schema
-- Lives alongside agent-co's existing schemas (leads, memory, etc.)
-- in the same Postgres instance.
-- ================================================================

CREATE SCHEMA IF NOT EXISTS fleet;

-- Each employee gets one persistent Claude CLI session. The UUID is assigned
-- on bootstrap and stays stable (so the same employee accumulates context
-- across tasks).
CREATE TABLE IF NOT EXISTS fleet.employees (
  name           TEXT PRIMARY KEY,       -- e.g. 'kazi', 'tafiti'
  role           TEXT NOT NULL,
  cwd            TEXT NOT NULL,          -- absolute path to the employee's working dir
  session_uuid   TEXT,                   -- claude session UUID, assigned on first task
  status         TEXT DEFAULT 'idle',    -- 'idle' | 'working' | 'blocked'
  last_task_at   TIMESTAMPTZ,
  metadata       JSONB DEFAULT '{}',
  created_at     TIMESTAMPTZ DEFAULT NOW()
);

-- Tasks are the unit of work. Coordinator (Pocket) creates 'pending' tasks;
-- dispatcher picks them up, marks 'in_progress', runs the claude CLI, writes
-- result back.
CREATE TABLE IF NOT EXISTS fleet.tasks (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_name  TEXT NOT NULL REFERENCES fleet.employees(name),
  created_by     TEXT DEFAULT 'pocket',  -- who asked for this
  prompt         TEXT NOT NULL,
  context        JSONB DEFAULT '{}',     -- extra: file paths, prior results, env overrides
  status         TEXT DEFAULT 'pending', -- 'pending' | 'in_progress' | 'needs_input' | 'completed' | 'failed'
  result         TEXT,                   -- final output (claude's response text)
  escalation     TEXT,                   -- populated if claude returned "ESCALATION: ..."
  error          TEXT,
  duration_ms    INTEGER,
  created_at     TIMESTAMPTZ DEFAULT NOW(),
  started_at     TIMESTAMPTZ,
  completed_at   TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS fleet_tasks_status_idx ON fleet.tasks(status, created_at);
CREATE INDEX IF NOT EXISTS fleet_tasks_employee_idx ON fleet.tasks(employee_name, created_at DESC);

-- Event log for audit + debugging. Every significant state change on a task.
CREATE TABLE IF NOT EXISTS fleet.task_events (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id    UUID REFERENCES fleet.tasks(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,  -- 'created' | 'spawned' | 'needs_input' | 'completed' | 'failed' | 'log'
  payload    JSONB,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS fleet_task_events_task_idx ON fleet.task_events(task_id, created_at);
