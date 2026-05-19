import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { getClaudeRoot, getWorkspaceClaudeHome } from './claude-paths'
import {
  SWARM_KANBAN_FILE,
  type CreateSwarmKanbanCardInput,
  createSwarmKanbanCard,
  listSwarmKanbanCards,
  type SwarmKanbanCard,
  updateSwarmKanbanCard,
  type UpdateSwarmKanbanCardInput,
} from './swarm-kanban-store'
import { CLAUDE_DASHBOARD_URL, getCapabilities } from './gateway-capabilities'
import {
  fetchDashboardKanbanBoard,
  createDashboardKanbanTask,
  updateDashboardKanbanTask,
  type DashboardKanbanTask,
} from './kanban-dashboard-proxy'

export type KanbanBackendId = 'local' | 'claude' | 'hermes-proxy'

export type KanbanBackendMeta = {
  id: KanbanBackendId
  label: string
  detected: boolean
  writable: boolean
  details?: string | null
  path?: string | null
}

type KanbanBackend = {
  meta(): KanbanBackendMeta
  list(): SwarmKanbanCard[] | Promise<SwarmKanbanCard[]>
  create(input: CreateSwarmKanbanCardInput): SwarmKanbanCard | Promise<SwarmKanbanCard>
  update(
    cardId: string,
    updates: UpdateSwarmKanbanCardInput,
  ): SwarmKanbanCard | null | Promise<SwarmKanbanCard | null>
}

// Map upstream Hermes kanban statuses (triage/todo/ready/running/done/blocked
// and any custom user statuses) into our internal lane vocabulary. Mirrors
// mapClaudeStatus() but kept separate because the dashboard plugin sometimes
// returns slightly different status strings than direct SQL access.
function mapDashboardStatusToLane(
  status: string | null | undefined,
): SwarmKanbanCard['status'] {
  switch ((status ?? '').toLowerCase()) {
    case 'triage':
      return 'backlog'
    case 'todo':
      return 'todo'
    case 'queued':
      return 'backlog'
    case 'ready':
      return 'ready'
    case 'running':
    case 'claimed':
    case 'in_progress':
      return 'running'
    case 'review':
      return 'review'
    case 'blocked':
      return 'blocked'
    case 'done':
    case 'complete':
    case 'completed':
      return 'done'
    default:
      return 'backlog'
  }
}

function mapLaneToDashboardStatus(lane: SwarmKanbanCard['status']): string {
  switch (lane) {
    case 'backlog':
      return 'todo'
    case 'ready':
      return 'ready'
    case 'running':
      // The Hermes dashboard rejects direct writes of 'running' — only the
      // dispatcher's claim path may move a task into 'running'. Treat a
      // user dragging a card to the running lane as 'mark it ready, let
      // the dispatcher pick it up'. The card will flip to running on the
      // next dispatcher tick (default 60s).
      return 'ready'
    case 'review':
      // 'review' isn't a first-class Hermes status; map to 'ready' so the
      // task remains visible on the board until a worker is assigned.
      return 'ready'
    case 'blocked':
      return 'blocked'
    case 'done':
      return 'done'
    default:
      return 'todo'
  }
}

function dashboardTaskToCard(task: DashboardKanbanTask): SwarmKanbanCard {
  const createdAt = normalizeTimestamp(task.created_at)
  const updatedAt = normalizeTimestamp(
    task.started_at ?? task.completed_at ?? task.created_at,
  )
  return {
    id: task.id,
    title: task.title,
    spec: task.body ?? '',
    acceptanceCriteria: [],
    assignedWorker: task.assignee ?? null,
    reviewer: null,
    status: mapDashboardStatusToLane(task.status),
    missionId: null,
    reportPath: null,
    createdBy: task.created_by ?? 'hermes-kanban',
    createdAt,
    updatedAt,
    // Operational enrichment
    lastHeartbeatAt: task.last_heartbeat_at ?? null,
    workerPid: task.worker_pid ?? null,
    maxRuntimeSeconds: task.max_runtime_seconds ?? null,
    consecutiveFailures: task.consecutive_failures ?? null,
    lastFailureError: task.last_failure_error ?? null,
    latestSummary: task.latest_summary ?? task.result ?? null,
    commentCount: task.comment_count ?? null,
    linkCounts: task.link_counts
      ? { parents: task.link_counts.parents ?? 0, children: task.link_counts.children ?? 0 }
      : null,
    age: task.age
      ? {
          createdAgeSeconds: task.age.created_age_seconds ?? null,
          startedAgeSeconds: task.age.started_age_seconds ?? null,
          timeToCompleteSeconds: task.age.time_to_complete_seconds ?? null,
        }
      : null,
    diagnostics: task.diagnostics
      ? task.diagnostics.map((d) => ({
          kind: d.kind,
          severity: d.severity,
          title: d.title,
          detail: d.detail ?? null,
          count: d.count ?? null,
        }))
      : null,
    warningCount: task.warnings?.count ?? null,
    highestSeverity: task.warnings?.highest_severity ?? null,
  }
}

type ClaudeTaskRow = {
  id: string
  title: string
  body?: string | null
  status?: string | null
  assignee?: string | null
  created_at?: number | string | null
  updated_at?: number | string | null
  parents_json?: string | null
  children_json?: string | null
  latest_run_summary?: string | null
  latest_run_outcome?: string | null
  latest_run_status?: string | null
  // Operational enrichment
  last_heartbeat_at?: number | null
  worker_pid?: number | null
  max_runtime_seconds?: number | null
  consecutive_failures?: number | null
  started_at?: number | string | null
  completed_at?: number | string | null
  comment_count?: number | null
}

type ClaudeDetection = {
  available: boolean
  cliPath?: string | null
  dbPath: string
  workspacePath: string
  reason?: string
}

function env(name: string): string | null {
  const value = process.env[name]
  return value && value.trim() ? value.trim() : null
}

function claudeProfileRoot(): string {
  return getWorkspaceClaudeHome()
}

function claudeDbPath(): string {
  return path.join(getClaudeRoot(), 'kanban.db')
}

function claudeWorkspacePath(): string {
  return path.join(getClaudeRoot(), 'kanban')
}

function claudeCliPath(): string | null {
  try {
    const output = execFileSync('which', ['claude'], { encoding: 'utf8', timeout: 5_000 }).trim()
    return output || null
  } catch {
    return null
  }
}

function checkClaudeCli(): { ok: boolean; path?: string | null; reason?: string } {
  const cli = claudeCliPath()
  if (!cli) return { ok: false, reason: 'claude CLI not found on PATH' }
  try {
    execFileSync(cli, ['--version'], { encoding: 'utf8', timeout: 10_000, env: { ...process.env, CLAUDE_HOME: claudeProfileRoot() } })
    return { ok: true, path: cli }
  } catch (error) {
    return { ok: false, path: cli, reason: error instanceof Error ? error.message : String(error) }
  }
}

function detectClaudeKanban(): ClaudeDetection {
  const dbPath = claudeDbPath()
  const workspacePath = claudeWorkspacePath()
  const hasDb = fs.existsSync(dbPath)
  const hasWorkspace = fs.existsSync(workspacePath)

  if (!hasDb && !hasWorkspace) {
    return {
      available: false,
      cliPath: null,
      dbPath,
      workspacePath,
      reason: 'Hermes Kanban storage not found; using the local Swarm Board fallback.',
    }
  }

  const cli = checkClaudeCli()
  return {
    available: true,
    cliPath: cli.ok ? cli.path ?? null : null,
    dbPath,
    workspacePath,
    reason: cli.ok ? undefined : 'Hermes Kanban storage detected; CLI unavailable, using direct local storage access.',
  }
}

function sqliteQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function runSqlite(dbPath: string, sql: string): string {
  return execFileSync('sqlite3', [dbPath, '-json', sql], {
    encoding: 'utf8',
    timeout: 15_000,
  }).trim()
}

function claudeTaskProjection(): string {
  return [
    'tasks.id,',
    'tasks.title,',
    'tasks.body,',
    'tasks.status,',
    'tasks.assignee,',
    'tasks.created_at,',
    'coalesce(tasks.last_heartbeat_at, tasks.completed_at, tasks.started_at, tasks.created_at) as updated_at,',
    "coalesce((select json_group_array(parent_id) from task_links where child_id = tasks.id), '[]') as parents_json,",
    "coalesce((select json_group_array(child_id) from task_links where parent_id = tasks.id), '[]') as children_json,",
    '(select summary from task_runs where task_id = tasks.id order by started_at desc, id desc limit 1) as latest_run_summary,',
    '(select outcome from task_runs where task_id = tasks.id order by started_at desc, id desc limit 1) as latest_run_outcome,',
    '(select status from task_runs where task_id = tasks.id order by started_at desc, id desc limit 1) as latest_run_status,',
    'tasks.last_heartbeat_at,',
    'tasks.worker_pid,',
    'tasks.max_runtime_seconds,',
    'tasks.consecutive_failures,',
    'tasks.started_at,',
    'tasks.completed_at,',
    '(select count(*) from task_comments where task_id = tasks.id) as comment_count',
  ].join(' ')
}

function readClaudeTasks(): ClaudeTaskRow[] {
  const detection = detectClaudeKanban()
  if (!detection.available) return []
  const query = [
    'select',
    claudeTaskProjection(),
    'from tasks',
    'order by tasks.created_at desc, tasks.id desc;',
  ].join(' ')
  const raw = runSqlite(detection.dbPath, query)
  const parsed = raw ? (JSON.parse(raw) as ClaudeTaskRow[]) : []
  return Array.isArray(parsed) ? parsed : []
}

function readClaudeTask(taskId: string): ClaudeTaskRow | null {
  const detection = detectClaudeKanban()
  if (!detection.available) return null
  const raw = runSqlite(
    detection.dbPath,
    `select ${claudeTaskProjection()} from tasks where id = ${sqliteQuote(taskId)} limit 1;`,
  )
  const parsed = raw ? (JSON.parse(raw) as ClaudeTaskRow[]) : []
  return Array.isArray(parsed) && parsed[0] ? parsed[0] : null
}

function normalizeTimestamp(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1_000_000_000_000 ? value : Math.round(value * 1000)
  }
  if (typeof value === 'string' && value.trim()) {
    const asNum = Number(value)
    if (Number.isFinite(asNum)) return normalizeTimestamp(asNum)
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

function parseJsonStringArray(value: string | null | undefined): string[] {
  if (!value) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
      : []
  } catch {
    return []
  }
}

function mapClaudeStatus(status: string | null | undefined): SwarmKanbanCard['status'] {
  const normalized = (status ?? '').toLowerCase()
  switch (normalized) {
    case 'queued':
    case 'triage':
      return 'backlog'
    case 'todo':
      return 'todo'
    case 'ready':
      return 'ready'
    case 'running':
    case 'claimed':
    case 'in_progress':
      return 'running'
    case 'review':
      return 'review'
    case 'blocked':
      return 'blocked'
    case 'done':
    case 'complete':
    case 'completed':
      return 'done'
    default:
      return 'backlog'
  }
}

function mapBoardStatus(status: SwarmKanbanCard['status'] | null | undefined): string {
  switch (status) {
    case 'backlog':
      return 'queued'
    case 'todo':
      return 'todo'
    case 'ready':
      return 'ready'
    case 'running':
      return 'running'
    case 'review':
      return 'review'
    case 'blocked':
      return 'blocked'
    case 'done':
      return 'done'
    default:
      return 'queued'
  }
}

function validateNativeParents(dbPath: string, parentIds: string[]): Map<string, string> {
  const uniqueParentIds = [...new Set(parentIds.map((parentId) => parentId.trim()).filter(Boolean))]
  if (uniqueParentIds.length === 0) return new Map()
  const raw = runSqlite(
    dbPath,
    `select id, status from tasks where id in (${uniqueParentIds.map(sqliteQuote).join(', ')});`,
  )
  const parsed = raw ? (JSON.parse(raw) as Array<{ id?: string; status?: string | null }>) : []
  const statuses = new Map<string, string>()
  for (const row of parsed) {
    if (typeof row.id === 'string') statuses.set(row.id, row.status ?? '')
  }
  const missing = uniqueParentIds.filter((parentId) => !statuses.has(parentId))
  if (missing.length > 0) throw new Error(`Cannot create Hermes task with missing parent(s): ${missing.join(', ')}`)
  return statuses
}

function deriveNativeCreateStatus(
  requestedStatus: SwarmKanbanCard['status'] | null | undefined,
  parentStatuses: Map<string, string>,
): string {
  const requested = mapBoardStatus(requestedStatus ?? 'backlog')
  if (parentStatuses.size === 0) return requested === 'queued' ? 'todo' : requested
  const allParentsDone = [...parentStatuses.values()].every((status) => ['done', 'complete', 'completed'].includes(status.toLowerCase()))
  if (!allParentsDone && ['queued', 'todo', 'ready'].includes(requested)) return 'todo'
  if (allParentsDone && requested === 'queued') return 'ready'
  return requested
}

function claudeTaskToCard(task: ClaudeTaskRow): SwarmKanbanCard {
  const createdAt = normalizeTimestamp(task.created_at)
  const updatedAt = normalizeTimestamp(task.updated_at ?? task.created_at)
  const latestRun = task.latest_run_summary || task.latest_run_outcome || task.latest_run_status
    ? {
        summary: task.latest_run_summary ?? undefined,
        outcome: task.latest_run_outcome ?? undefined,
        status: task.latest_run_status ?? undefined,
      }
    : undefined
  const startedAtTs = task.started_at ? normalizeTimestamp(task.started_at) : null
  const completedAtTs = task.completed_at ? normalizeTimestamp(task.completed_at) : null
  const nowMs = Date.now()
  return {
    id: task.id,
    title: task.title,
    spec: task.body ?? '',
    acceptanceCriteria: [],
    assignedWorker: task.assignee ?? null,
    reviewer: null,
    status: mapClaudeStatus(task.status),
    missionId: null,
    reportPath: null,
    createdBy: 'claude-kanban',
    createdAt,
    updatedAt,
    parents: parseJsonStringArray(task.parents_json),
    children: parseJsonStringArray(task.children_json),
    latestRun,
    source: 'native-kanban',
    // Operational enrichment
    lastHeartbeatAt: task.last_heartbeat_at ?? null,
    workerPid: task.worker_pid ?? null,
    maxRuntimeSeconds: task.max_runtime_seconds ?? null,
    consecutiveFailures: task.consecutive_failures ?? null,
    latestSummary: task.latest_run_summary ?? null,
    commentCount: task.comment_count ?? null,
    age: {
      createdAgeSeconds: createdAt ? Math.round((nowMs - createdAt) / 1000) : null,
      startedAgeSeconds: startedAtTs ? Math.round((nowMs - startedAtTs) / 1000) : null,
      timeToCompleteSeconds:
        startedAtTs && completedAtTs ? Math.round((completedAtTs - startedAtTs) / 1000) : null,
    },
  }
}

const localBackend: KanbanBackend = {
  meta() {
    return {
      id: 'local',
      label: 'Local board',
      detected: true,
      writable: true,
      path: SWARM_KANBAN_FILE,
      details: 'Using local Swarm board JSON store.',
    }
  },
  list() {
    return listSwarmKanbanCards()
  },
  create(input) {
    return createSwarmKanbanCard(input)
  },
  update(cardId, updates) {
    return updateSwarmKanbanCard(cardId, updates)
  },
}

const claudeBackend: KanbanBackend = {
  meta() {
    const detection = detectClaudeKanban()
    return {
      id: 'claude',
      label: 'Hermes Kanban',
      detected: detection.available,
      writable: detection.available,
      path: fs.existsSync(detection.dbPath) ? detection.dbPath : null,
      details: detection.available
        ? detection.reason ?? `Hermes Kanban storage detected (${detection.cliPath ?? 'direct sqlite'}, ${detection.dbPath})`
        : detection.reason ?? 'Hermes Kanban not detected.',
    }
  },
  list() {
    return readClaudeTasks().map(claudeTaskToCard)
  },
  create(input) {
    const detection = detectClaudeKanban()
    if (!detection.available) throw new Error(detection.reason ?? 'Hermes Kanban not detected')
    const nowSeconds = Math.floor(Date.now() / 1000)
    const parentIds = Array.isArray(input.parents)
      ? input.parents.filter((parentId): parentId is string => typeof parentId === 'string' && parentId.trim().length > 0)
      : []
    const idempotencyKey = typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim().length > 0
      ? input.idempotencyKey.trim()
      : null
    if (idempotencyKey) {
      const existing = runSqlite(
        detection.dbPath,
        `select ${claudeTaskProjection()} from tasks where idempotency_key = ${sqliteQuote(idempotencyKey)} and status != 'archived' order by created_at desc, id desc limit 1;`,
      )
      const parsed = existing ? (JSON.parse(existing) as ClaudeTaskRow[]) : []
      if (Array.isArray(parsed) && parsed[0]) return claudeTaskToCard(parsed[0])
    }
    const parentStatuses = validateNativeParents(detection.dbPath, parentIds)
    const taskId = `t_${randomUUID().replace(/-/g, '').slice(0, 8)}`
    const status = deriveNativeCreateStatus(input.status ?? 'backlog', parentStatuses)
    const linkStatements = parentIds.map(
      (parentId) => `insert or ignore into task_links (parent_id, child_id) values (${sqliteQuote(parentId.trim())}, ${sqliteQuote(taskId)});`,
    )
    const statements = [
      'begin immediate;',
      'insert into tasks (',
      'id, title, body, assignee, status, priority, created_by, created_at, workspace_kind, workspace_path, idempotency_key',
      ') values (',
      [
        sqliteQuote(taskId),
        sqliteQuote(input.title.trim()),
        sqliteQuote((input.spec ?? '').trim()),
        input.assignedWorker?.trim() ? sqliteQuote(input.assignedWorker.trim()) : 'NULL',
        sqliteQuote(status),
        '0',
        sqliteQuote(input.createdBy?.trim() || 'swarm2-kanban'),
        String(nowSeconds),
        sqliteQuote('scratch'),
        sqliteQuote(path.join(detection.workspacePath, 'workspaces', taskId)),
        idempotencyKey ? sqliteQuote(idempotencyKey) : 'NULL',
      ].join(', '),
      ');',
      ...linkStatements,
      'commit;',
    ].join(' ')
    runSqlite(detection.dbPath, statements)
    const created = readClaudeTask(taskId)
    if (!created) throw new Error(`Created Hermes task ${taskId} but could not read it back`)
    return claudeTaskToCard(created)
  },
  update(cardId, updates) {
    const detection = detectClaudeKanban()
    if (!detection.available) return null
    const assignments: string[] = []
    if (typeof updates.title === 'string' && updates.title.trim()) assignments.push(`title = ${sqliteQuote(updates.title.trim())}`)
    if (typeof updates.spec === 'string') assignments.push(`body = ${sqliteQuote(updates.spec)}`)
    if (updates.assignedWorker !== undefined) assignments.push(`assignee = ${updates.assignedWorker?.trim() ? sqliteQuote(updates.assignedWorker.trim()) : 'NULL'}`)
    if (updates.status) {
      const status = mapBoardStatus(updates.status)
      assignments.push(`status = ${sqliteQuote(status)}`)
      if (status === 'running') assignments.push(`started_at = coalesce(started_at, ${Math.floor(Date.now() / 1000)})`)
      if (status === 'done') assignments.push(`completed_at = ${Math.floor(Date.now() / 1000)}`)
      if (status !== 'done') assignments.push('completed_at = NULL')
    }
    if (assignments.length === 0) {
      const current = readClaudeTask(cardId)
      return current ? claudeTaskToCard(current) : null
    }
    runSqlite(detection.dbPath, `update tasks set ${assignments.join(', ')} where id = ${sqliteQuote(cardId)};`)
    const updated = readClaudeTask(cardId)
    return updated ? claudeTaskToCard(updated) : null
  },
}

// Hermes Dashboard kanban plugin backend (HTTP proxy).
//
// Used when the upstream Hermes Agent dashboard exposes the kanban plugin
// (caps.kanban === true). Goes through HTTP rather than direct SQLite so
// remote workspaces (Docker, VPS, separate machines) can use the same
// kanban DB the agent is using. See kanban-dashboard-proxy.ts.
const dashboardProxyBackend: KanbanBackend = {
  meta() {
    const caps = getCapabilities()
    return {
      id: 'hermes-proxy',
      label: 'Hermes Dashboard kanban',
      detected: caps.kanban,
      writable: caps.kanban,
      path: caps.dashboard.url || CLAUDE_DASHBOARD_URL,
      details: caps.kanban
        ? `Synced with the Hermes Dashboard kanban plugin at ${caps.dashboard.url}/kanban (single SQLite source of truth, dispatcher-aware).`
        : 'Hermes Dashboard kanban plugin not detected.',
    }
  },
  async list() {
    const board = await fetchDashboardKanbanBoard()
    const cards: SwarmKanbanCard[] = []
    for (const column of board.columns) {
      for (const task of column.tasks) {
        cards.push(dashboardTaskToCard(task))
      }
    }
    return cards.sort(
      (a, b) => b.updatedAt - a.updatedAt || a.title.localeCompare(b.title),
    )
  },
  async create(input) {
    const task = await createDashboardKanbanTask({
      title: input.title.trim(),
      body: (input.spec ?? '').trim() || undefined,
      assignee: input.assignedWorker?.trim() || undefined,
      status: mapLaneToDashboardStatus(input.status ?? 'backlog'),
      created_by: input.createdBy?.trim() || 'hermes-workspace',
    })
    return dashboardTaskToCard(task)
  },
  async update(cardId, updates) {
    const patch: Parameters<typeof updateDashboardKanbanTask>[1] = {}
    if (typeof updates.title === 'string' && updates.title.trim())
      patch.title = updates.title.trim()
    if (typeof updates.spec === 'string') patch.body = updates.spec
    if (updates.assignedWorker !== undefined)
      patch.assignee = updates.assignedWorker?.trim() || null
    if (updates.status) patch.status = mapLaneToDashboardStatus(updates.status)
    if (Object.keys(patch).length === 0) {
      // No-op patches: just refetch.
      const board = await fetchDashboardKanbanBoard()
      for (const column of board.columns) {
        for (const task of column.tasks) {
          if (task.id === cardId) return dashboardTaskToCard(task)
        }
      }
      return null
    }
    try {
      const updated = await updateDashboardKanbanTask(cardId, patch)
      return dashboardTaskToCard(updated)
    } catch (err) {
      if (err instanceof Error && err.message.includes('→ 404')) return null
      throw err
    }
  },
}

/**
 * Resolve which backend to use.
 *
 * Precedence (highest first):
 *   1. CLAUDE_KANBAN_BACKEND env var (local | claude | hermes-proxy | auto)
 *   2. caps.kanban (Hermes Dashboard plugin available) → hermes-proxy
 *   3. legacy claudeBackend (direct sqlite to ~/.hermes/kanban.db) when DB exists
 *   4. localBackend (file-backed swarm2-kanban.json) as last resort
 *
 * The 'auto' default deliberately prefers hermes-proxy over the legacy direct
 * SQLite path so dispatchers + transactional helpers stay in charge of writes.
 * Set CLAUDE_KANBAN_BACKEND=claude to force the direct-SQLite path during
 * troubleshooting.
 */
export function resolveKanbanBackend(): KanbanBackend {
  const preference = (env('CLAUDE_KANBAN_BACKEND') ?? 'auto').toLowerCase()
  if (preference === 'local') return localBackend
  if (preference === 'hermes-proxy' || preference === 'proxy') {
    return getCapabilities().kanban ? dashboardProxyBackend : localBackend
  }
  if (preference === 'claude') {
    const claudeMeta = claudeBackend.meta()
    return claudeMeta.detected ? claudeBackend : localBackend
  }
  // auto
  if (getCapabilities().kanban) return dashboardProxyBackend
  const claudeMeta = claudeBackend.meta()
  if (claudeMeta.detected) return claudeBackend
  return localBackend
}

export function getKanbanBackendMeta(): KanbanBackendMeta {
  return resolveKanbanBackend().meta()
}

export async function listKanbanCards(): Promise<SwarmKanbanCard[]> {
  return Promise.resolve(resolveKanbanBackend().list())
}

export async function createKanbanCard(
  input: CreateSwarmKanbanCardInput,
): Promise<SwarmKanbanCard> {
  return Promise.resolve(resolveKanbanBackend().create(input))
}

export async function updateKanbanCard(
  cardId: string,
  updates: UpdateSwarmKanbanCardInput,
): Promise<SwarmKanbanCard | null> {
  return Promise.resolve(resolveKanbanBackend().update(cardId, updates))
}

// ---- Task detail (comments, runs, events) ----

import {
  fetchDashboardKanbanTaskDetail,
  type DashboardKanbanTaskDetail,
  type DashboardKanbanComment,
  type DashboardKanbanRun,
  type DashboardKanbanEvent,
} from './kanban-dashboard-proxy'

export type { DashboardKanbanComment, DashboardKanbanRun, DashboardKanbanEvent, DashboardKanbanTaskDetail }

export async function getKanbanTaskDetail(taskId: string): Promise<DashboardKanbanTaskDetail | null> {
  // Try dashboard proxy first (HTTP — works remote)
  const caps = getCapabilities()
  if (caps.kanban) {
    return fetchDashboardKanbanTaskDetail(taskId)
  }
  // Fallback: direct SQLite
  const detection = detectClaudeKanban()
  if (!detection.available) return null
  const taskRow = readClaudeTask(taskId)
  if (!taskRow) return null
  const task = claudeTaskToCard(taskRow)
  // Fetch comments
  let comments: DashboardKanbanComment[] = []
  try {
    const rawComments = runSqlite(
      detection.dbPath,
      `select id, task_id, author, body, created_at from task_comments where task_id = ${sqliteQuote(taskId)} order by created_at desc limit 100;`,
    )
    comments = rawComments ? (JSON.parse(rawComments) as DashboardKanbanComment[]) : []
  } catch { /* table may not exist */ }
  // Fetch runs
  let runs: DashboardKanbanRun[] = []
  try {
    const rawRuns = runSqlite(
      detection.dbPath,
      `select id, task_id, profile, step_key, status, worker_pid, max_runtime_seconds, last_heartbeat_at, started_at, ended_at, outcome, summary, metadata, error from task_runs where task_id = ${sqliteQuote(taskId)} order by started_at desc limit 50;`,
    )
    const parsed = rawRuns ? (JSON.parse(rawRuns) as Array<Record<string, unknown>>) : []
    runs = parsed.map((r) => ({
      ...r,
      metadata: typeof r.metadata === 'string' ? JSON.parse(r.metadata as string) : r.metadata ?? null,
    })) as DashboardKanbanRun[]
  } catch { /* table may not exist */ }
  // Fetch events
  let events: DashboardKanbanEvent[] = []
  try {
    const rawEvents = runSqlite(
      detection.dbPath,
      `select id, task_id, kind, payload, created_at, run_id from task_events where task_id = ${sqliteQuote(taskId)} order by created_at desc limit 100;`,
    )
    const parsed = rawEvents ? (JSON.parse(rawEvents) as Array<Record<string, unknown>>) : []
    events = parsed.map((e) => ({
      ...e,
      payload: typeof e.payload === 'string' ? JSON.parse(e.payload as string) : e.payload ?? null,
    })) as DashboardKanbanEvent[]
  } catch { /* table may not exist */ }
  // Build a DashboardKanbanTask from the card for the response shape
  const dashTask = {
    id: task.id,
    title: task.title,
    body: task.spec,
    assignee: task.assignedWorker,
    status: taskRow.status ?? 'todo',
    created_by: task.createdBy,
    created_at: taskRow.created_at ? Number(taskRow.created_at) : null,
    started_at: taskRow.started_at ? Number(taskRow.started_at) : null,
    completed_at: taskRow.completed_at ? Number(taskRow.completed_at) : null,
    last_heartbeat_at: taskRow.last_heartbeat_at,
    worker_pid: taskRow.worker_pid,
    max_runtime_seconds: taskRow.max_runtime_seconds,
    consecutive_failures: taskRow.consecutive_failures,
    comment_count: comments.length,
    latest_summary: taskRow.latest_run_summary,
  }
  return { task: dashTask, comments, runs, events }
}
