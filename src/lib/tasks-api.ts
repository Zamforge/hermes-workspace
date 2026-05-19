/**
 * Tasks API client with automatic backend detection.
 *
 * Three backend routes exist for task storage:
 *   /api/swarm-kanban   — hermes-proxy backend aggregating all profiles (preferred)
 *   /api/hermes-tasks   — flat-file store at ~/.hermes/tasks.json (used by agents/cron)
 *   /api/claude-tasks   — kanban-backend abstraction (local JSON, or Hermes Dashboard proxy)
 *
 * On first fetch this module probes all three in parallel. swarm-kanban is preferred
 * when it returns data because it aggregates cards from all Hermes profiles via the
 * proxy backend. If swarm-kanban is empty, hermes-tasks wins when it has data >= claude.
 * The decision is cached for the page session so subsequent calls never re-probe.
 *
 * All mutations (create, update, move, delete, launch) route through the same resolved
 * backend so reads and writes are always consistent.
 */

const HERMES_BASE = '/api/hermes-tasks'
const CLAUDE_BASE = '/api/claude-tasks'
const SWARM_BASE = '/api/swarm-kanban'

export type TasksBackend = 'hermes' | 'claude' | 'swarm'

// --- Backend resolution -------------------------------------------------

type BackendResolution = {
  base: string
  assigneesBase: string
  backend: TasksBackend
}

let _resolved: BackendResolution | null = null
let _resolving: Promise<BackendResolution> | null = null

async function probeBackend(base: string): Promise<number> {
  try {
    const res = await fetch(base, { signal: AbortSignal.timeout(3000) })
    if (!res.ok) return 0
    // Guard against HTML catch-all responses (route not found returns 200 HTML)
    const contentType = res.headers.get('content-type') ?? ''
    if (!contentType.includes('application/json')) return -1
    const data = await res.json()
    return Array.isArray(data.tasks) ? data.tasks.length : 0
  } catch {
    return 0
  }
}

async function probeSwarmBackend(): Promise<number> {
  try {
    const res = await fetch(SWARM_BASE, { signal: AbortSignal.timeout(3000) })
    if (!res.ok) return 0
    const contentType = res.headers.get('content-type') ?? ''
    if (!contentType.includes('application/json')) return 0
    const data = await res.json()
    return Array.isArray(data.cards) ? data.cards.length : 0
  } catch {
    return 0
  }
}

async function resolveBackend(): Promise<BackendResolution> {
  if (_resolved) return _resolved
  if (_resolving) return _resolving

  _resolving = (async () => {
    const [swarmCount, hermesCount, claudeCount] = await Promise.all([
      probeSwarmBackend(),
      probeBackend(HERMES_BASE),
      probeBackend(CLAUDE_BASE),
    ])

    // Prefer swarm-kanban when it has data — it aggregates all profiles via
    // the hermes-proxy backend and returns the most complete view.
    if (swarmCount > 0) {
      _resolved = {
        base: SWARM_BASE,
        assigneesBase: '/api/claude-tasks-assignees',
        backend: 'swarm',
      }
      return _resolved
    }

    // Prefer hermes if it has real data (> 0); fall back to claude if hermes is
    // missing (returns -1 for non-JSON / route-not-found) or empty.
    // Default to claude when both are empty — it is the active backend after the
    // hermes-tasks → claude-tasks route rename (commit efcb7d14).
    const useHermes = hermesCount > 0 && hermesCount >= claudeCount
    _resolved = {
      base: useHermes ? HERMES_BASE : CLAUDE_BASE,
      assigneesBase: useHermes ? '/api/hermes-tasks-assignees' : '/api/claude-tasks-assignees',
      backend: useHermes ? 'hermes' : 'claude',
    }
    return _resolved
  })()

  return _resolving
}

/** Returns the currently resolved backend id, or null if not yet probed. */
export function getActiveBackend(): TasksBackend | null {
  return _resolved?.backend ?? null
}

/** Force a fresh re-probe on the next fetchTasks() call (e.g. after backend config changes). */
export function resetBackendResolution(): void {
  _resolved = null
  _resolving = null
}

// --- Types --------------------------------------------------------------

export type TaskColumn = 'backlog' | 'todo' | 'in_progress' | 'review' | 'blocked' | 'done' | 'deleted'
export type TaskPriority = 'high' | 'medium' | 'low'

export type ClaudeTask = {
  id: string
  title: string
  description: string
  column: TaskColumn
  priority: TaskPriority
  assignee: string | null
  tags: Array<string>
  due_date: string | null
  position: number
  created_by: string
  created_at: string
  updated_at: string
  session_id?: string | null
  // Operational enrichment — present when the Hermes kanban backend is active
  last_heartbeat_at?: number | null
  worker_pid?: number | null
  max_runtime_seconds?: number | null
  latest_summary?: string | null
  consecutive_failures?: number | null
  last_failure_error?: string | null
  result?: string | null
  latest_run_outcome?: string | null
  age?: {
    created_age_seconds?: number | null
    started_age_seconds?: number | null
    time_to_complete_seconds?: number | null
  } | null
  diagnostics?: Array<{
    kind: string
    severity: string
    title: string
    detail?: string | null
    count?: number | null
  }> | null
}

export type CreateTaskInput = {
  title: string
  description?: string
  column?: TaskColumn
  priority?: TaskPriority
  assignee?: string | null
  tags?: Array<string>
  due_date?: string | null
  created_by?: string
}

export type UpdateTaskInput = Partial<Omit<CreateTaskInput, 'created_by'>>

export type TaskAssignee = {
  id: string
  label: string
  isHuman: boolean
}

export type AssigneesResponse = {
  assignees: Array<TaskAssignee>
  humanReviewer: string | null
}

// --- Swarm-kanban card mapping -------------------------------------------

type SwarmKanbanCardData = {
  id: string
  title: string
  spec: string
  assignedWorker: string | null
  status: string
  createdBy: string
  createdAt: number
  updatedAt: number
  labels?: string[] | null
  lastHeartbeatAt?: number | null
  workerPid?: number | null
  maxRuntimeSeconds?: number | null
  consecutiveFailures?: number | null
  lastFailureError?: string | null
  latestSummary?: string | null
  latestRun?: { summary?: string | null; outcome?: string | null } | null
  age?: {
    createdAgeSeconds?: number | null
    startedAgeSeconds?: number | null
    timeToCompleteSeconds?: number | null
  } | null
  diagnostics?: Array<{
    kind: string
    severity: string
    title: string
    detail?: string | null
    count?: number | null
  }> | null
}

const SWARM_STATUS_TO_COLUMN: Record<string, TaskColumn> = {
  backlog: 'backlog',
  todo: 'todo',
  ready: 'todo',
  running: 'in_progress',
  review: 'review',
  blocked: 'blocked',
  done: 'done',
}

const COLUMN_TO_SWARM_STATUS: Record<TaskColumn, string> = {
  backlog: 'backlog',
  todo: 'ready',
  in_progress: 'running',
  review: 'review',
  blocked: 'blocked',
  done: 'done',
  deleted: 'done',
}

function mapSwarmCardToTask(card: SwarmKanbanCardData, index: number): ClaudeTask {
  return {
    id: card.id,
    title: card.title,
    description: card.spec ?? '',
    column: SWARM_STATUS_TO_COLUMN[card.status] ?? 'backlog',
    priority: 'medium',
    assignee: card.assignedWorker ?? null,
    tags: Array.isArray(card.labels) ? card.labels : [],
    due_date: null,
    position: index,
    created_by: card.createdBy ?? 'swarm',
    created_at: new Date(card.createdAt).toISOString(),
    updated_at: new Date(card.updatedAt).toISOString(),
    session_id: null,
    last_heartbeat_at: card.lastHeartbeatAt ?? null,
    worker_pid: card.workerPid ?? null,
    max_runtime_seconds: card.maxRuntimeSeconds ?? null,
    latest_summary: card.latestSummary ?? card.latestRun?.summary ?? null,
    consecutive_failures: card.consecutiveFailures ?? null,
    last_failure_error: card.lastFailureError ?? null,
    result: card.latestRun?.outcome ?? null,
    latest_run_outcome: card.latestRun?.outcome ?? null,
    age: card.age
      ? {
          created_age_seconds: card.age.createdAgeSeconds ?? null,
          started_age_seconds: card.age.startedAgeSeconds ?? null,
          time_to_complete_seconds: card.age.timeToCompleteSeconds ?? null,
        }
      : null,
    diagnostics: card.diagnostics ?? null,
  }
}

// --- API functions -------------------------------------------------------

export async function fetchAssignees(): Promise<AssigneesResponse> {
  const { assigneesBase } = await resolveBackend()
  const res = await fetch(assigneesBase)
  if (!res.ok) return { assignees: [], humanReviewer: null }
  return res.json()
}

export async function fetchTasks(params?: {
  column?: TaskColumn
  assignee?: string
  priority?: TaskPriority
  include_done?: boolean
}): Promise<Array<ClaudeTask>> {
  const { base, backend } = await resolveBackend()

  if (backend === 'swarm') {
    const res = await fetch(SWARM_BASE)
    if (!res.ok) throw new Error(`Failed to fetch tasks: ${res.status}`)
    const data = await res.json()
    const cards: SwarmKanbanCardData[] = Array.isArray(data.cards) ? data.cards : []
    let tasks = cards.map(mapSwarmCardToTask)
    if (params?.column) tasks = tasks.filter((t) => t.column === params.column)
    if (params?.assignee) tasks = tasks.filter((t) => t.assignee === params.assignee)
    if (!params?.include_done) tasks = tasks.filter((t) => t.column !== 'done')
    return tasks
  }

  const q = new URLSearchParams()
  if (params?.column) q.set('column', params.column)
  if (params?.assignee) q.set('assignee', params.assignee)
  if (params?.priority) q.set('priority', params.priority)
  if (params?.include_done) q.set('include_done', 'true')
  const url = q.toString() ? `${base}?${q}` : base
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Failed to fetch tasks: ${res.status}`)
  const data = await res.json()
  return data.tasks ?? []
}

async function swarmPatch(taskId: string, updates: Record<string, unknown>): Promise<ClaudeTask> {
  const res = await fetch(SWARM_BASE, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: taskId, ...updates }),
  })
  if (!res.ok) throw new Error(`Failed to update task: ${res.status}`)
  const data = await res.json()
  return mapSwarmCardToTask(data.card as SwarmKanbanCardData, 0)
}

export async function createTask(input: CreateTaskInput): Promise<ClaudeTask> {
  const { base, backend } = await resolveBackend()

  if (backend === 'swarm') {
    const res = await fetch(SWARM_BASE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: input.title,
        spec: input.description ?? '',
        status: input.column ? COLUMN_TO_SWARM_STATUS[input.column] : 'backlog',
        assignedWorker: input.assignee ?? null,
        labels: input.tags ?? [],
        createdBy: input.created_by ?? 'user',
      }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error((body as { error?: string }).error || `Failed to create task: ${res.status}`)
    }
    const data = await res.json()
    return mapSwarmCardToTask(data.card as SwarmKanbanCardData, 0)
  }

  const res = await fetch(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error((body as { detail?: string }).detail || `Failed to create task: ${res.status}`)
  }
  return (await res.json()).task
}

export async function updateTask(taskId: string, input: UpdateTaskInput): Promise<ClaudeTask> {
  const { base, backend } = await resolveBackend()

  if (backend === 'swarm') {
    const updates: Record<string, unknown> = {}
    if (input.title !== undefined) updates.title = input.title
    if (input.description !== undefined) updates.spec = input.description
    if (input.column !== undefined) updates.status = COLUMN_TO_SWARM_STATUS[input.column]
    if (input.assignee !== undefined) updates.assignedWorker = input.assignee
    if (input.tags !== undefined) updates.labels = input.tags
    return swarmPatch(taskId, updates)
  }

  const res = await fetch(`${base}/${taskId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!res.ok) throw new Error(`Failed to update task: ${res.status}`)
  return (await res.json()).task
}

export async function deleteTask(taskId: string): Promise<void> {
  const { base, backend } = await resolveBackend()

  if (backend === 'swarm') {
    // swarm-kanban has no DELETE — move to done as a soft-delete
    await swarmPatch(taskId, { status: 'done' })
    return
  }

  const res = await fetch(`${base}/${taskId}`, { method: 'DELETE' })
  if (!res.ok) throw new Error(`Failed to delete task: ${res.status}`)
}

export async function linkSession(taskId: string, sessionId: string | null): Promise<ClaudeTask> {
  const { base, backend } = await resolveBackend()

  if (backend === 'swarm') {
    // swarm cards don't have a session_id field — no-op, return current card
    const res = await fetch(SWARM_BASE)
    if (!res.ok) throw new Error(`Failed to fetch task: ${res.status}`)
    const data = await res.json()
    const card = (data.cards as SwarmKanbanCardData[]).find((c) => c.id === taskId)
    if (!card) throw new Error(`Task not found: ${taskId}`)
    return mapSwarmCardToTask(card, 0)
  }

  const res = await fetch(`${base}/${taskId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: sessionId }),
  })
  if (!res.ok) throw new Error(`Failed to link session: ${res.status}`)
  return (await res.json()).task
}

export async function launchSession(taskId: string): Promise<{ sessionId: string; briefing: string; task: ClaudeTask }> {
  const { base, backend } = await resolveBackend()

  if (backend === 'swarm') {
    throw new Error('Launch session is not supported for swarm-kanban backend')
  }

  const res = await fetch(`${base}/${taskId}?action=launch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  })
  if (!res.ok) throw new Error(`Failed to launch session: ${res.status}`)
  return res.json()
}

export async function moveTask(taskId: string, column: TaskColumn, movedBy = 'user'): Promise<ClaudeTask> {
  const { base, backend } = await resolveBackend()

  if (backend === 'swarm') {
    return swarmPatch(taskId, { status: COLUMN_TO_SWARM_STATUS[column] })
  }

  const res = await fetch(`${base}/${taskId}?action=move`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ column, moved_by: movedBy }),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error((body as { detail?: string }).detail || `Failed to move task: ${res.status}`)
  }
  return (await res.json()).task
}

// --- Display constants ---------------------------------------------------

export const COLUMN_LABELS: Record<TaskColumn, string> = {
  backlog: 'Triage',
  todo: 'Ready',
  in_progress: 'Running',
  review: 'Review',
  blocked: 'Blocked',
  done: 'Done',
  deleted: 'Deleted',
}

export const COLUMN_ORDER: Array<TaskColumn> = ['backlog', 'todo', 'in_progress', 'review', 'blocked', 'done']

export const PRIORITY_COLORS: Record<TaskPriority, string> = {
  high: '#ef4444',
  medium: '#f97316',
  low: '#6b7280',
}

export const COLUMN_COLORS: Record<TaskColumn, string> = {
  backlog: '#6b7280',
  todo: '#3b82f6',
  in_progress: '#f97316',
  review: '#a855f7',
  blocked: '#ef4444',
  done: '#22c55e',
  deleted: '#374151',
}

export function isOverdue(task: ClaudeTask): boolean {
  if (!task.due_date) return false
  // Parse YYYY-MM-DD manually to avoid UTC-vs-local offset issues.
  // new Date("2026-04-02") parses as UTC midnight, which in EST is the
  // previous evening — causing everything to appear one day early.
  const [year, month, day] = task.due_date.split('-').map(Number)
  const due = new Date(year, month - 1, day) // local midnight
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  return due < today
}
