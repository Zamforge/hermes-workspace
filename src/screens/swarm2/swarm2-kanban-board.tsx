'use client'

import { useEffect, useMemo, useRef, useState, useCallback } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { cn } from '@/lib/utils'

// ---- Types ----

type KanbanLane = 'backlog' | 'ready' | 'running' | 'review' | 'blocked' | 'done'

type SwarmKanbanCard = {
  id: string
  title: string
  spec: string
  acceptanceCriteria: Array<string>
  assignedWorker: string | null
  reviewer: string | null
  status: KanbanLane
  missionId: string | null
  reportPath: string | null
  createdBy: string
  createdAt: number
  updatedAt: number
  parents?: string[]
  children?: string[]
  latestRun?: { summary?: string | null; outcome?: string | null; status?: string | null } | null
  source?: string
  // Operational enrichment
  lastHeartbeatAt?: number | null
  workerPid?: number | null
  maxRuntimeSeconds?: number | null
  consecutiveFailures?: number | null
  lastFailureError?: string | null
  latestSummary?: string | null
  commentCount?: number | null
  linkCounts?: { parents?: number | null; children?: number | null } | null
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
  warningCount?: number | null
  highestSeverity?: string | null
  labels?: string[]
}

type TaskDetailRun = {
  id: number
  profile: string
  status: string
  outcome?: string | null
  summary?: string | null
  metadata?: Record<string, unknown> | null
  error?: string | null
  started_at?: number | null
  ended_at?: number | null
  worker_pid?: number | null
}

type TaskDetailComment = {
  id: number
  author: string
  body: string
  created_at: number
}

type TaskDetailEvent = {
  id: number
  kind: string
  payload?: Record<string, unknown> | null
  created_at: number
  run_id?: number | null
}

type KanbanWorker = {
  id: string
  displayName?: string | null
  role?: string | null
}

type KanbanBackendMeta = {
  id: 'local' | 'claude' | 'hermes-proxy'
  label: string
  detected: boolean
  writable: boolean
  details?: string | null
  path?: string | null
}

type KanbanResponse = {
  cards?: Array<SwarmKanbanCard>
  backend?: KanbanBackendMeta
}

type Swarm2KanbanBoardProps = {
  workers: Array<KanbanWorker>
  latestMission?: { id: string; title: string; state: string } | null
  selectedWorkerId?: string | null
  onSelectWorker?: (workerId: string) => void
  onOpenRouter?: () => void
  className?: string
}

type KanbanBackendPresentation = {
  badgeLabel: string
  badgeTone: 'hermes-proxy' | 'claude' | 'local' | 'unknown'
  toastTitle: string
  toastBody: string
  title: string | undefined
  dashboardUrl?: string
}

// ---- Two-Tier Labels ----

type TaskLabel = {
  tier1: string   // TIER1_LABELS id, e.g. 'zamforge'
  tier2?: string  // sub-scope, e.g. 'NL'
  color: string   // Tailwind bg-* class
}

const TIER1_LABELS = [
  { id: 'smg', label: 'SMG', color: 'bg-blue-500' },
  { id: 'zamforge', label: 'Zamforge', color: 'bg-purple-500' },
  { id: 'hermes', label: 'Hermes', color: 'bg-emerald-500' },
  { id: 'eos-amsterdam', label: 'EOS Amsterdam', color: 'bg-orange-500' },
  { id: 'poliestetica', label: 'Poliestetica', color: 'bg-pink-500' },
  { id: 'ideas', label: 'Ideas', color: 'bg-amber-500' },
] as const

// Parse one raw label string. Accepts both the tag convention ("label:Zamforge/NL")
// and bare tier1 IDs ("zamforge") for backward compatibility.
function parseTagLabel(raw: string): TaskLabel | null {
  const stripped = raw.startsWith('label:') ? raw.slice(6) : raw
  const slashIdx = stripped.indexOf('/')
  const tier1Raw = (slashIdx >= 0 ? stripped.slice(0, slashIdx) : stripped).trim()
  const tier2Raw = slashIdx >= 0 ? stripped.slice(slashIdx + 1).trim() : undefined
  const tier1Id = tier1Raw.toLowerCase().replace(/\s+/g, '-')
  const def = TIER1_LABELS.find((t) => t.id === tier1Id || t.label.toLowerCase() === tier1Raw.toLowerCase())
  if (!def) return null
  return { tier1: def.id, tier2: tier2Raw || undefined, color: def.color }
}

// Resolve structured labels for a card.
// Priority: explicit label:* tags → bare tier1 IDs in labels[] → text inference fallback.
function resolveLabels(card: SwarmKanbanCard): TaskLabel[] {
  const rawLabels = card.labels ?? []
  // Explicit label:* tags take priority
  const tagLabels = rawLabels.filter((l) => l.startsWith('label:')).map(parseTagLabel).filter((l): l is TaskLabel => l !== null)
  if (tagLabels.length > 0) return tagLabels
  // Bare tier1 IDs (stored by prior inference round-trips)
  const bareLabels = rawLabels.map(parseTagLabel).filter((l): l is TaskLabel => l !== null)
  if (bareLabels.length > 0) return bareLabels
  // Fall back to text inference (tier1 only)
  const text = `${card.title} ${card.spec} ${card.assignedWorker ?? ''}`.toLowerCase()
  const result: TaskLabel[] = []
  if (text.includes('smg') || text.includes('investment')) result.push({ tier1: 'smg', color: 'bg-blue-500' })
  if (text.includes('zamforge') || text.includes('scanner') || text.includes('enrichment')) result.push({ tier1: 'zamforge', color: 'bg-purple-500' })
  if (text.includes('hermes') || text.includes('workspace') || text.includes('kanban') || text.includes('gateway') || text.includes('skill')) result.push({ tier1: 'hermes', color: 'bg-emerald-500' })
  if (text.includes('eos amsterdam') || text.includes('wax') || text.includes('telos') || text.includes('libre') || text.includes('fio')) result.push({ tier1: 'eos-amsterdam', color: 'bg-orange-500' })
  if (text.includes('poliestetica') || text.includes('tatiane')) result.push({ tier1: 'poliestetica', color: 'bg-pink-500' })
  if (text.includes('idea') || text.includes('prototype') || text.includes('spike')) result.push({ tier1: 'ideas', color: 'bg-amber-500' })
  return result
}

// ---- Utility helpers ----

function isLoopbackDashboardUrl(value: string | null | undefined): boolean {
  if (!value) return false
  try {
    const url = new URL(value)
    return ['127.0.0.1', 'localhost', '::1'].includes(url.hostname)
  } catch {
    return false
  }
}

export function getKanbanBackendPresentation(backend: KanbanBackendMeta | null | undefined): KanbanBackendPresentation {
  if (!backend) {
    return { badgeLabel: 'Detecting board', badgeTone: 'unknown', toastTitle: 'Detecting Swarm Board backend', toastBody: 'Checking Hermes Kanban before falling back locally.', title: undefined }
  }
  if (backend.id === 'hermes-proxy' && backend.detected) {
    const dashboardUrl = typeof backend.path === 'string' && backend.path.startsWith('http') && !isLoopbackDashboardUrl(backend.path) ? `${backend.path.replace(/\/+$/, '')}/kanban` : undefined
    return { badgeLabel: 'Synced • Hermes', badgeTone: 'hermes-proxy', toastTitle: 'Synced with Hermes Dashboard', toastBody: 'Cards and status changes round-trip through the Hermes Dashboard kanban plugin. Single source of truth, dispatcher-aware.', title: backend.details ?? backend.path ?? 'Hermes Dashboard kanban plugin detected', dashboardUrl }
  }
  if (backend.id === 'claude' && backend.detected) {
    return { badgeLabel: 'Shared board', badgeTone: 'claude', toastTitle: 'Board connected', toastBody: 'Cards and status changes are using the canonical Kanban store.', title: backend.details ?? backend.path ?? 'Canonical Kanban store detected' }
  }
  return { badgeLabel: 'Local fallback', badgeTone: 'local', toastTitle: 'Using local Swarm Board', toastBody: backend.details || 'Hermes Kanban is not available yet. Cards stay local and the board will switch automatically when Hermes storage is detected.', title: backend.details ?? backend.path ?? 'Local Swarm Board fallback' }
}

function formatDuration(seconds: number | null | undefined): string {
  if (!seconds || seconds < 0) return '—'
  if (seconds < 60) return `${Math.round(seconds)}s`
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60)
    const s = Math.round(seconds % 60)
    return s > 0 ? `${m}m ${s}s` : `${m}m`
  }
  if (seconds < 86400) {
    const h = Math.floor(seconds / 3600)
    const m = Math.round((seconds % 3600) / 60)
    return m > 0 ? `${h}h ${m}m` : `${h}h`
  }
  const d = Math.floor(seconds / 86400)
  const h = Math.round((seconds % 86400) / 3600)
  return h > 0 ? `${d}d ${h}h` : `${d}d`
}

function formatAge(ms: number): string {
  const seconds = Math.round((Date.now() - ms) / 1000)
  return formatDuration(seconds) + ' ago'
}

function heartbeatFreshness(lastHeartbeat: number | null | undefined): 'fresh' | 'stale' | 'dead' | 'none' {
  if (!lastHeartbeat) return 'none'
  const ageMs = Date.now() - (lastHeartbeat > 1e12 ? lastHeartbeat : lastHeartbeat * 1000)
  if (ageMs < 120_000) return 'fresh'    // < 2 min
  if (ageMs < 600_000) return 'stale'    // < 10 min
  return 'dead'
}

const HEARTBEAT_DOT: Record<string, string> = {
  fresh: 'bg-emerald-500 animate-pulse',
  stale: 'bg-amber-500',
  dead: 'bg-red-500',
  none: 'bg-slate-400',
}

// ---- Constants ----

const LANES: Array<{ id: KanbanLane; label: string; hint: string }> = [
  { id: 'backlog', label: 'Backlog', hint: 'Captured, not committed' },
  { id: 'ready', label: 'Ready', hint: 'Spec clear, safe to dispatch' },
  { id: 'running', label: 'Running', hint: 'Worker executing' },
  { id: 'review', label: 'Review', hint: 'Needs peer/human check' },
  { id: 'blocked', label: 'Blocked', hint: 'Needs input or dependency' },
  { id: 'done', label: 'Done', hint: 'Accepted / archived' },
]

const LANE_TONE: Record<KanbanLane, string> = {
  backlog: 'border-slate-400/40 bg-slate-500/10 text-slate-700',
  ready: 'border-blue-400/40 bg-blue-500/10 text-blue-700',
  running: 'border-emerald-400/40 bg-emerald-500/10 text-emerald-700',
  review: 'border-violet-400/40 bg-violet-500/10 text-violet-700',
  blocked: 'border-red-400/40 bg-red-500/10 text-red-700',
  done: 'border-green-400/40 bg-green-500/10 text-green-700',
}

const OUTCOME_BADGE: Record<string, { label: string; cls: string }> = {
  completed: { label: '✓ Done', cls: 'bg-emerald-500/15 text-emerald-700 border-emerald-400/30' },
  timed_out: { label: '⏱ Timeout', cls: 'bg-amber-500/15 text-amber-700 border-amber-400/30' },
  crashed: { label: '💥 Crashed', cls: 'bg-red-500/15 text-red-700 border-red-400/30' },
  blocked: { label: '🚫 Blocked', cls: 'bg-orange-500/15 text-orange-700 border-orange-400/30' },
  protocol_violation: { label: '⚠ Violation', cls: 'bg-rose-500/15 text-rose-700 border-rose-400/30' },
}

// ---- API calls ----

async function fetchKanbanCards(): Promise<{ cards: Array<SwarmKanbanCard>; backend: KanbanBackendMeta | null }> {
  const res = await fetch('/api/swarm-kanban')
  if (!res.ok) throw new Error(`Kanban request failed: ${res.status}`)
  const data = (await res.json()) as KanbanResponse
  return { cards: Array.isArray(data.cards) ? data.cards : [], backend: data.backend ?? null }
}

async function fetchTaskDetail(taskId: string): Promise<{ task: SwarmKanbanCard; comments: TaskDetailComment[]; runs: TaskDetailRun[]; events: TaskDetailEvent[] } | null> {
  const res = await fetch(`/api/swarm-kanban-detail?id=${encodeURIComponent(taskId)}`)
  if (!res.ok) return null
  const data = await res.json()
  return data.ok ? data : null
}

async function createKanbanCard(input: {
  title: string; spec: string; acceptanceCriteria: Array<string>
  assignedWorker: string | null; reviewer: string | null; status: KanbanLane; missionId: string | null
}): Promise<SwarmKanbanCard> {
  const res = await fetch('/api/swarm-kanban', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data?.ok === false) throw new Error(data?.error || `Kanban create failed: ${res.status}`)
  return data.card
}

async function updateKanbanCard(id: string, updates: Partial<SwarmKanbanCard>): Promise<SwarmKanbanCard> {
  const res = await fetch('/api/swarm-kanban', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, ...updates }) })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data?.ok === false) throw new Error(data?.error || `Kanban update failed: ${res.status}`)
  return data.card
}

function splitCriteria(value: string): Array<string> {
  return value.split('\n').map((line) => line.replace(/^[-*]\s*/, '').trim()).filter(Boolean)
}

function workerLabel(workers: Array<KanbanWorker>, workerId: string | null): string {
  if (!workerId) return 'Unassigned'
  const worker = workers.find((item) => item.id === workerId)
  return worker?.displayName || workerId
}

// ---- Time budget bar ----

function TimeBudgetBar({ card }: { card: SwarmKanbanCard }) {
  const max = card.maxRuntimeSeconds
  const elapsed = card.age?.startedAgeSeconds
  if (!max || !elapsed) return null
  const pct = Math.min(100, Math.round((elapsed / max) * 100))
  const tone = pct > 90 ? 'bg-red-500' : pct > 70 ? 'bg-amber-500' : 'bg-emerald-500'
  return (
    <div className="mt-2">
      <div className="flex items-center justify-between text-[9px] text-[var(--theme-muted)]">
        <span>{formatDuration(elapsed)} elapsed</span>
        <span>{pct}% of {formatDuration(max)}</span>
      </div>
      <div className="mt-0.5 h-1 w-full rounded-full bg-[var(--theme-border)]">
        <div className={cn('h-1 rounded-full transition-all', tone)} style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

// ---- Running card enrichment ----

function RunningCardMeta({ card }: { card: SwarmKanbanCard }) {
  const freshness = heartbeatFreshness(card.lastHeartbeatAt)
  return (
    <div className="mt-2 space-y-1">
      <div className="flex items-center gap-2 text-[10px] text-[var(--theme-muted)]">
        <span className={cn('inline-block h-1.5 w-1.5 rounded-full', HEARTBEAT_DOT[freshness])} title={`Heartbeat: ${freshness}`} />
        {card.age?.startedAgeSeconds ? <span className="font-medium">Running {formatDuration(card.age.startedAgeSeconds)}</span> : null}
        {card.workerPid ? <span>• PID {card.workerPid}</span> : null}
      </div>
      <TimeBudgetBar card={card} />
      {card.latestSummary ? <p className="mt-1 line-clamp-2 text-[10px] italic text-[var(--theme-muted-2)]">{card.latestSummary}</p> : null}
    </div>
  )
}

// ---- Blocked card enrichment ----

function BlockedCardMeta({ card }: { card: SwarmKanbanCard }) {
  const failures = card.consecutiveFailures ?? 0
  return (
    <div className="mt-2 space-y-1">
      {card.latestSummary ? (
        <div className="rounded-lg border border-red-400/20 bg-red-500/5 px-2 py-1.5 text-[10px] text-red-700">
          <span className="font-semibold">Block reason: </span>{card.latestSummary}
        </div>
      ) : null}
      {failures > 0 ? (
        <div className="flex items-center gap-1.5 text-[10px] text-red-600">
          <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500/15 px-1 text-[9px] font-bold">{failures}</span>
          <span>consecutive failure{failures > 1 ? 's' : ''}</span>
          {card.lastFailureError ? <span className="truncate text-[9px] text-red-500/70" title={card.lastFailureError}>— {card.lastFailureError}</span> : null}
        </div>
      ) : null}
      {card.diagnostics?.map((d, i) => (
        <div key={i} className={cn('rounded-lg border px-2 py-1 text-[10px]', d.severity === 'error' ? 'border-red-400/20 bg-red-500/5 text-red-600' : 'border-amber-400/20 bg-amber-500/5 text-amber-700')}>
          {d.title}
        </div>
      ))}
    </div>
  )
}

// ---- Done card enrichment ----

function DoneCardMeta({ card }: { card: SwarmKanbanCard }) {
  const outcome = card.latestRun?.outcome ?? 'completed'
  const badge = OUTCOME_BADGE[outcome] ?? OUTCOME_BADGE.completed
  const duration = card.age?.timeToCompleteSeconds
  return (
    <div className="mt-2 space-y-1">
      <div className="flex items-center gap-2">
        <span className={cn('inline-block rounded-full border px-1.5 py-0.5 text-[9px] font-semibold', badge.cls)}>{badge.label}</span>
        {duration ? <span className="text-[9px] text-[var(--theme-muted)]">Completed in {formatDuration(duration)}</span> : null}
      </div>
      {card.latestSummary ? <p className="mt-1 line-clamp-2 text-[10px] text-[var(--theme-muted-2)]">{card.latestSummary}</p> : null}
    </div>
  )
}

// ---- Label pills ----

function LabelPills({ labels }: { labels: TaskLabel[] }) {
  if (!labels.length) return null
  return (
    <div className="mt-2 flex flex-wrap gap-1">
      {labels.map((label, i) => {
        const def = TIER1_LABELS.find((t) => t.id === label.tier1)
        return (
          <span key={i} className={cn('inline-flex items-center rounded-full px-1.5 py-0.5 text-[9px] font-medium text-white', label.color)}>
            {def?.label ?? label.tier1}
            {label.tier2 ? <span className="ml-0.5 opacity-75">/ {label.tier2}</span> : null}
          </span>
        )
      })}
    </div>
  )
}

// ---- Card detail drawer ----

function TaskDetailDrawer({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const [activeTab, setActiveTab] = useState<'comments' | 'runs' | 'events'>('comments')
  const detailQuery = useQuery({
    queryKey: ['swarm2', 'kanban-detail', taskId],
    queryFn: () => fetchTaskDetail(taskId),
    staleTime: 5_000,
  })

  const detail = detailQuery.data

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/30 backdrop-blur-sm" onClick={onClose}>
      <div className="h-full w-full max-w-2xl overflow-y-auto border-l border-[var(--theme-border)] bg-[var(--theme-card)] p-5 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-start justify-between">
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[var(--theme-muted)]">{taskId}</div>
            <h3 className="mt-1 text-lg font-semibold text-[var(--theme-text)]">{detail?.task?.title ?? 'Loading…'}</h3>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg border border-[var(--theme-border)] bg-[var(--theme-card2)] px-3 py-1.5 text-sm text-[var(--theme-muted)] hover:text-[var(--theme-text)]">Close</button>
        </div>

        {/* Spec / body */}
        {detail?.task?.spec || detail?.task?.body ? (
          <div className="mb-4 whitespace-pre-wrap rounded-xl border border-[var(--theme-border)] bg-[var(--theme-bg)] p-3 text-xs leading-relaxed text-[var(--theme-text)]">
            {(detail.task as SwarmKanbanCard).spec ?? (detail.task as { body?: string }).body}
          </div>
        ) : null}

        {/* Tab bar */}
        <div className="mb-3 flex gap-1 border-b border-[var(--theme-border)]">
          {(['comments', 'runs', 'events'] as const).map((tab) => (
            <button key={tab} type="button" onClick={() => setActiveTab(tab)}
              className={cn('rounded-t-lg px-3 py-1.5 text-xs font-semibold', activeTab === tab ? 'border-b-2 border-[var(--theme-accent)] text-[var(--theme-text)]' : 'text-[var(--theme-muted)] hover:text-[var(--theme-text)]')}>
              {tab.charAt(0).toUpperCase() + tab.slice(1)}
              {tab === 'comments' && detail?.comments ? <span className="ml-1 opacity-60">({detail.comments.length})</span> : null}
              {tab === 'runs' && detail?.runs ? <span className="ml-1 opacity-60">({detail.runs.length})</span> : null}
            </button>
          ))}
        </div>

        {detailQuery.isPending ? (
          <div className="py-8 text-center text-sm text-[var(--theme-muted)]">Loading task details…</div>
        ) : detailQuery.isError ? (
          <div className="rounded-xl border border-red-400/40 bg-red-500/10 p-3 text-sm text-red-700">Failed to load details</div>
        ) : (
          <>
            {/* Comments tab */}
            {activeTab === 'comments' && (
              <div className="space-y-2">
                {!detail?.comments?.length ? (
                  <div className="py-4 text-center text-xs text-[var(--theme-muted)]">No comments</div>
                ) : detail.comments.slice(0, 50).map((c: TaskDetailComment) => (
                  <div key={c.id} className="rounded-xl border border-[var(--theme-border)] bg-[var(--theme-bg)] p-3">
                    <div className="flex items-center justify-between text-[10px] text-[var(--theme-muted)]">
                      <span className="font-semibold">{c.author}</span>
                      <span>{new Date(c.created_at * 1000).toLocaleString()}</span>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-[var(--theme-text)]">{c.body}</p>
                  </div>
                ))}
              </div>
            )}

            {/* Runs tab */}
            {activeTab === 'runs' && (
              <div className="space-y-2">
                {!detail?.runs?.length ? (
                  <div className="py-4 text-center text-xs text-[var(--theme-muted)]">No runs</div>
                ) : detail.runs.map((r: TaskDetailRun) => {
                  const outcomeBadge = r.outcome ? OUTCOME_BADGE[r.outcome] ?? null : null
                  return (
                    <div key={r.id} className="rounded-xl border border-[var(--theme-border)] bg-[var(--theme-bg)] p-3">
                      <div className="flex items-center gap-2 text-[10px]">
                        <span className="font-semibold text-[var(--theme-text)]">Run #{r.id}</span>
                        <span className="text-[var(--theme-muted)]">{r.profile}</span>
                        {r.worker_pid ? <span className="text-[var(--theme-muted)]">PID {r.worker_pid}</span> : null}
                        {outcomeBadge ? <span className={cn('rounded-full border px-1.5 py-0.5 text-[9px] font-semibold', outcomeBadge.cls)}>{outcomeBadge.label}</span> : null}
                        {r.status === 'running' ? <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-700">Running</span> : null}
                      </div>
                      <div className="mt-1 flex gap-3 text-[9px] text-[var(--theme-muted)]">
                        {r.started_at ? <span>Started: {new Date(r.started_at * 1000).toLocaleString()}</span> : null}
                        {r.ended_at ? <span>Ended: {new Date(r.ended_at * 1000).toLocaleString()}</span> : null}
                      </div>
                      {r.summary ? <p className="mt-2 text-[10px] leading-relaxed text-[var(--theme-text)]">{r.summary}</p> : null}
                      {r.error ? <p className="mt-1 text-[10px] text-red-600">{r.error}</p> : null}
                      {r.metadata ? (
                        <details className="mt-2">
                          <summary className="cursor-pointer text-[9px] font-semibold text-[var(--theme-muted)]">Metadata</summary>
                          <pre className="mt-1 max-h-40 overflow-auto rounded-lg bg-[var(--theme-card2)] p-2 text-[9px] text-[var(--theme-text)]">{JSON.stringify(r.metadata, null, 2)}</pre>
                        </details>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            )}

            {/* Events tab */}
            {activeTab === 'events' && (
              <div className="space-y-1">
                {!detail?.events?.length ? (
                  <div className="py-4 text-center text-xs text-[var(--theme-muted)]">No events</div>
                ) : detail.events.slice(0, 50).map((e: TaskDetailEvent) => (
                  <div key={e.id} className="flex items-start gap-2 rounded-lg px-2 py-1 text-[10px] hover:bg-[var(--theme-bg)]">
                    <span className="mt-0.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--theme-muted)]" />
                    <div>
                      <span className="font-semibold text-[var(--theme-text)]">{e.kind}</span>
                      {e.run_id ? <span className="ml-1 text-[var(--theme-muted)]">run #{e.run_id}</span> : null}
                      <span className="ml-2 text-[var(--theme-muted)]">{new Date(e.created_at * 1000).toLocaleString()}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

// ---- Main board component ----

export function Swarm2KanbanBoard({
  workers,
  latestMission,
  selectedWorkerId,
  onSelectWorker,
  onOpenRouter,
  className,
}: Swarm2KanbanBoardProps) {
  const queryClient = useQueryClient()
  const [composerOpen, setComposerOpen] = useState(false)
  const [draftTitle, setDraftTitle] = useState('')
  const [draftSpec, setDraftSpec] = useState('')
  const [draftCriteria, setDraftCriteria] = useState('')
  const [draftWorker, setDraftWorker] = useState(selectedWorkerId ?? '')
  const [draftReviewer, setDraftReviewer] = useState('')
  const [draftStatus, setDraftStatus] = useState<KanbanLane>('backlog')
  const [linkLatestMission, setLinkLatestMission] = useState(Boolean(latestMission))
  const [backendToast, setBackendToast] = useState<KanbanBackendPresentation | null>(null)
  const lastToastedBackendKey = useRef<string | null>(null)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [filterTier1, setFilterTier1] = useState<string | null>(null)
  const [filterTier2, setFilterTier2] = useState<string | null>(null)
  const [showDoneCards, setShowDoneCards] = useState(false)

  const query = useQuery({
    queryKey: ['swarm2', 'kanban'],
    queryFn: fetchKanbanCards,
    refetchInterval: 5_000,
    staleTime: 2_000,
  })

  const backend = query.data?.backend ?? null
  const backendPresentation = useMemo(() => getKanbanBackendPresentation(backend), [backend])

  useEffect(() => {
    if (!backend) return
    const backendKey = `${backend.id}:${backend.detected ? 'detected' : 'fallback'}:${backend.path ?? ''}`
    if (lastToastedBackendKey.current === backendKey) return
    lastToastedBackendKey.current = backendKey
    const storageKey = 'swarm2-kanban-backend-toast'
    if (typeof window !== 'undefined') {
      const lastSessionToast = window.sessionStorage.getItem(storageKey)
      if (lastSessionToast === backendKey) return
      window.sessionStorage.setItem(storageKey, backendKey)
    }
    const nextToast = getKanbanBackendPresentation(backend)
    setBackendToast(nextToast)
    const timeout = window.setTimeout(() => setBackendToast(null), 4_500)
    return () => window.clearTimeout(timeout)
  }, [backend])

  const createMutation = useMutation({
    mutationFn: () => createKanbanCard({
      title: draftTitle.trim(), spec: draftSpec.trim(), acceptanceCriteria: splitCriteria(draftCriteria),
      assignedWorker: draftWorker || null, reviewer: draftReviewer || null, status: draftStatus, missionId: linkLatestMission ? latestMission?.id ?? null : null,
    }),
    onSuccess: async () => {
      setDraftTitle(''); setDraftSpec(''); setDraftCriteria('')
      setDraftWorker(selectedWorkerId ?? ''); setDraftReviewer(''); setDraftStatus('backlog'); setComposerOpen(false)
      await queryClient.invalidateQueries({ queryKey: ['swarm2', 'kanban'] })
    },
  })

  const updateMutation = useMutation({
    mutationFn: ({ id, updates }: { id: string; updates: Partial<SwarmKanbanCard> }) => updateKanbanCard(id, updates),
    onSuccess: async () => { await queryClient.invalidateQueries({ queryKey: ['swarm2', 'kanban'] }) },
  })

  const allCards = useMemo(() => query.data?.cards ?? [], [query.data])

  const filteredCards = useMemo(() => {
    if (!filterTier1) return allCards
    return allCards.filter((c) => {
      const labels = resolveLabels(c)
      return labels.some((l) => l.tier1 === filterTier1 && (!filterTier2 || l.tier2 === filterTier2))
    })
  }, [allCards, filterTier1, filterTier2])

  const cardsByLane = useMemo(() => {
    const map = new Map<KanbanLane, Array<SwarmKanbanCard>>()
    for (const lane of LANES) map.set(lane.id, [])
    for (const card of filteredCards) {
      if (card.status === 'done' && !showDoneCards) continue
      const bucket = map.get(card.status as KanbanLane) ?? map.get('backlog')!
      bucket.push(card)
    }
    return map
  }, [filteredCards, showDoneCards])

  const total = filteredCards.length
  const reviewCount = cardsByLane.get('review')?.length ?? 0
  const blockedCount = cardsByLane.get('blocked')?.length ?? 0
  const runningCount = cardsByLane.get('running')?.length ?? 0
  const doneTotal = allCards.filter((c) => c.status === 'done').length

  // Label distribution for filter bar (count unique tier1 per card)
  const labelCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const card of allCards) {
      const seen = new Set<string>()
      for (const l of resolveLabels(card)) {
        if (!seen.has(l.tier1)) { seen.add(l.tier1); counts.set(l.tier1, (counts.get(l.tier1) ?? 0) + 1) }
      }
    }
    return counts
  }, [allCards])

  // Tier2 sub-scope counts for when a Tier1 is selected
  const tier2Counts = useMemo(() => {
    if (!filterTier1) return new Map<string, number>()
    const counts = new Map<string, number>()
    for (const card of allCards) {
      for (const l of resolveLabels(card)) {
        if (l.tier1 === filterTier1 && l.tier2) {
          counts.set(l.tier2, (counts.get(l.tier2) ?? 0) + 1)
        }
      }
    }
    return counts
  }, [allCards, filterTier1])

  return (
    <section className={cn('rounded-3xl border border-[var(--theme-border)] bg-[var(--theme-card)] p-4 shadow-[0_24px_80px_var(--theme-shadow)]', className)}>
      {/* Header */}
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[var(--theme-muted)]">Operational kanban</div>
          <h2 className="mt-1 text-lg font-semibold text-[var(--theme-text)]">Swarm Board</h2>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-[var(--theme-muted-2)]">
            Live operational board with heartbeat monitoring, run history, and two-tier label filtering.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--theme-muted)]">
          <span className="rounded-full border border-[var(--theme-border)] bg-[var(--theme-bg)] px-2 py-1">{total} cards</span>
          {runningCount > 0 ? <span className="rounded-full border border-emerald-400/40 bg-emerald-500/10 px-2 py-1 text-emerald-700">{runningCount} running</span> : null}
          {backendPresentation.dashboardUrl ? (
            <a href={backendPresentation.dashboardUrl} target="_blank" rel="noopener noreferrer"
              className={cn('inline-flex items-center gap-1.5 rounded-full border px-2 py-1 font-medium transition-colors', 'border-emerald-400/40 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20')}
              title={`${backendPresentation.title ?? ''}\nOpen in Hermes Dashboard ↗`} aria-live="polite">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
              {backendPresentation.badgeLabel}
              <span className="opacity-60" aria-hidden="true">↗</span>
            </a>
          ) : (
            <span className={cn('inline-flex items-center gap-1.5 rounded-full border px-2 py-1 font-medium',
              backendPresentation.badgeTone === 'hermes-proxy' ? 'border-emerald-400/40 bg-emerald-500/10 text-emerald-700'
                : backendPresentation.badgeTone === 'claude' ? 'border-violet-400/40 bg-violet-500/10 text-violet-700'
                  : backendPresentation.badgeTone === 'local' ? 'border-amber-400/40 bg-amber-500/10 text-amber-700'
                    : 'border-[var(--theme-border)] bg-[var(--theme-bg)] text-[var(--theme-muted)]')}
              title={backendPresentation.title} aria-live="polite">
              <span className={cn('h-1.5 w-1.5 rounded-full',
                backendPresentation.badgeTone === 'hermes-proxy' ? 'bg-emerald-500'
                  : backendPresentation.badgeTone === 'claude' ? 'bg-violet-500'
                    : backendPresentation.badgeTone === 'local' ? 'bg-amber-500' : 'bg-[var(--theme-muted)]')} />
              {backendPresentation.badgeLabel}
            </span>
          )}
          <span className="rounded-full border border-[var(--theme-border)] bg-[var(--theme-bg)] px-2 py-1">{reviewCount} review</span>
          <span className="rounded-full border border-[var(--theme-border)] bg-[var(--theme-bg)] px-2 py-1">{blockedCount} blocked</span>
          <button type="button" onClick={() => { setDraftWorker(selectedWorkerId ?? ''); setLinkLatestMission(Boolean(latestMission)); setComposerOpen((open) => !open) }}
            className="rounded-full bg-[var(--theme-accent)] px-3 py-1.5 font-semibold text-primary-950 hover:bg-[var(--theme-accent-strong)]">
            New card
          </button>
        </div>
      </div>

      {/* Filter bar — Tier 1 + Tier 2 labels */}
      <div className="mb-4 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => { setFilterTier1(null); setFilterTier2(null) }}
            className={cn('rounded-full border px-2.5 py-1 text-[10px] font-semibold transition-colors',
              filterTier1 === null ? 'border-[var(--theme-accent)] bg-[var(--theme-accent-soft)] text-[var(--theme-accent-strong)]' : 'border-[var(--theme-border)] text-[var(--theme-muted)] hover:bg-[var(--theme-card2)]')}>
            All
          </button>
          {TIER1_LABELS.map((tier) => {
            const count = labelCounts.get(tier.id) ?? 0
            return (
              <button key={tier.id} type="button" onClick={() => { setFilterTier1(filterTier1 === tier.id ? null : tier.id); setFilterTier2(null) }}
                className={cn('inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-semibold transition-colors',
                  filterTier1 === tier.id ? 'border-[var(--theme-accent)] bg-[var(--theme-accent-soft)] text-[var(--theme-accent-strong)]' : 'border-[var(--theme-border)] text-[var(--theme-muted)] hover:bg-[var(--theme-card2)]')}>
                <span className={cn('h-2 w-2 rounded-full', tier.color)} />
                {tier.label}
                {count > 0 ? <span className="opacity-50">{count}</span> : null}
              </button>
            )
          })}
          <div className="ml-auto flex items-center gap-2">
            <label className="flex items-center gap-1.5 text-[10px] text-[var(--theme-muted)]">
              <input type="checkbox" checked={showDoneCards} onChange={(e) => setShowDoneCards(e.target.checked)} className="rounded" />
              Show done ({doneTotal})
            </label>
          </div>
        </div>
        {/* Tier 2 drill-down — shown only when a Tier 1 is active and has sub-scopes */}
        {filterTier1 && tier2Counts.size > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 pl-1">
            <span className="text-[9px] text-[var(--theme-muted)]">Scope:</span>
            {[...tier2Counts.entries()].map(([t2, count]) => (
              <button key={t2} type="button" onClick={() => setFilterTier2(filterTier2 === t2 ? null : t2)}
                className={cn('rounded-full border px-2 py-0.5 text-[9px] font-semibold transition-colors',
                  filterTier2 === t2 ? 'border-[var(--theme-accent)] bg-[var(--theme-accent-soft)] text-[var(--theme-accent-strong)]' : 'border-[var(--theme-border)] text-[var(--theme-muted)] hover:bg-[var(--theme-card2)]')}>
                {t2} <span className="opacity-50">{count}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {/* Backend toast */}
      {backendToast ? (
        <div className="fixed right-4 top-4 z-50 max-w-sm rounded-2xl border border-[var(--theme-border)] bg-[var(--theme-card)] px-4 py-3 text-sm text-[var(--theme-text)] shadow-[0_18px_60px_var(--theme-shadow)]" role="status" aria-live="polite">
          <div className="flex items-start gap-3">
            <span className={cn('mt-1 h-2 w-2 shrink-0 rounded-full',
              backendToast.badgeTone === 'claude' ? 'bg-violet-500' : backendToast.badgeTone === 'local' ? 'bg-amber-500' : 'bg-[var(--theme-muted)]')} />
            <div>
              <div className="font-semibold">{backendToast.toastTitle}</div>
              <div className="mt-1 text-xs leading-relaxed text-[var(--theme-muted-2)]">{backendToast.toastBody}</div>
            </div>
            <button type="button" onClick={() => setBackendToast(null)} className="ml-1 rounded-full px-1.5 text-[var(--theme-muted)] hover:bg-[var(--theme-card2)] hover:text-[var(--theme-text)]" aria-label="Dismiss backend notice">×</button>
          </div>
        </div>
      ) : null}

      {/* Composer modal */}
      {composerOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 px-4 py-6 backdrop-blur-sm">
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-3xl border border-[var(--theme-border2)] bg-[var(--theme-card)] p-5 shadow-[0_30px_100px_var(--theme-shadow)]">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <div className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[var(--theme-muted)]">Manual planning</div>
                <h3 className="mt-1 text-lg font-semibold text-[var(--theme-text)]">New board card</h3>
                <p className="mt-1 text-xs text-[var(--theme-muted-2)]">Spec work before routing it to an agent. Dispatch stays explicit through Router.</p>
              </div>
              <button type="button" onClick={() => setComposerOpen(false)} className="rounded-lg border border-[var(--theme-border)] bg-[var(--theme-card2)] px-3 py-1.5 text-sm text-[var(--theme-muted)] hover:text-[var(--theme-text)]">Close</button>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              <label className="block text-xs md:col-span-2">
                <span className="mb-1 block font-semibold text-[var(--theme-muted)]">Title</span>
                <input value={draftTitle} onChange={(event) => setDraftTitle(event.target.value)} placeholder="e.g. Review board UX safety" className="w-full rounded-xl border border-[var(--theme-border)] bg-[var(--theme-bg)] px-3 py-2 text-sm text-[var(--theme-text)] outline-none" />
              </label>
              <label className="block text-xs md:col-span-2">
                <span className="mb-1 block font-semibold text-[var(--theme-muted)]">Spec</span>
                <textarea value={draftSpec} onChange={(event) => setDraftSpec(event.target.value)} rows={4} placeholder="Short task spec / context" className="w-full resize-none rounded-xl border border-[var(--theme-border)] bg-[var(--theme-bg)] px-3 py-2 text-sm text-[var(--theme-text)] outline-none" />
              </label>
              <label className="block text-xs md:col-span-2">
                <span className="mb-1 block font-semibold text-[var(--theme-muted)]">Acceptance criteria</span>
                <textarea value={draftCriteria} onChange={(event) => setDraftCriteria(event.target.value)} rows={3} placeholder="One per line" className="w-full resize-none rounded-xl border border-[var(--theme-border)] bg-[var(--theme-bg)] px-3 py-2 text-sm text-[var(--theme-text)] outline-none" />
              </label>
              <label className="block text-xs">
                <span className="mb-1 block font-semibold text-[var(--theme-muted)]">Assigned worker</span>
                <select value={draftWorker} onChange={(event) => setDraftWorker(event.target.value)} className="w-full rounded-xl border border-[var(--theme-border)] bg-[var(--theme-bg)] px-3 py-2 text-sm text-[var(--theme-text)] outline-none">
                  <option value="">Unassigned</option>
                  {workers.map((worker) => <option key={worker.id} value={worker.id}>{worker.displayName || worker.id}</option>)}
                </select>
              </label>
              <label className="block text-xs">
                <span className="mb-1 block font-semibold text-[var(--theme-muted)]">Reviewer</span>
                <select value={draftReviewer} onChange={(event) => setDraftReviewer(event.target.value)} className="w-full rounded-xl border border-[var(--theme-border)] bg-[var(--theme-bg)] px-3 py-2 text-sm text-[var(--theme-text)] outline-none">
                  <option value="">Unassigned</option>
                  {workers.map((worker) => <option key={worker.id} value={worker.id}>{worker.displayName || worker.id}</option>)}
                </select>
              </label>
              <label className="block text-xs">
                <span className="mb-1 block font-semibold text-[var(--theme-muted)]">Status</span>
                <select value={draftStatus} onChange={(event) => setDraftStatus(event.target.value as KanbanLane)} className="w-full rounded-xl border border-[var(--theme-border)] bg-[var(--theme-bg)] px-3 py-2 text-sm text-[var(--theme-text)] outline-none">
                  {LANES.map((lane) => <option key={lane.id} value={lane.id}>{lane.label}</option>)}
                </select>
              </label>
              <label className="flex items-center gap-2 self-end rounded-xl border border-[var(--theme-border)] bg-[var(--theme-bg)] px-3 py-2 text-xs text-[var(--theme-muted)]">
                <input type="checkbox" checked={linkLatestMission} disabled={!latestMission} onChange={(event) => setLinkLatestMission(event.target.checked)} />
                Link latest mission{latestMission ? `: ${latestMission.title}` : ''}
              </label>
              {createMutation.error ? <div className="rounded-xl border border-red-400/40 bg-red-500/10 px-3 py-2 text-xs text-red-700 md:col-span-2">{createMutation.error.message}</div> : null}
              <div className="flex justify-end gap-2 md:col-span-2">
                <button type="button" onClick={() => setComposerOpen(false)} className="rounded-xl border border-[var(--theme-border)] px-3 py-2 text-xs font-semibold text-[var(--theme-muted)] hover:bg-[var(--theme-card2)]">Cancel</button>
                <button type="button" disabled={!draftTitle.trim() || createMutation.isPending} onClick={() => void createMutation.mutateAsync()} className="rounded-xl bg-[var(--theme-accent)] px-3 py-2 text-xs font-semibold text-primary-950 disabled:opacity-50">{createMutation.isPending ? 'Saving…' : 'Create card'}</button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* Error / loading */}
      {query.isError ? (
        <div className="rounded-2xl border border-red-400/40 bg-red-500/10 px-4 py-3 text-sm text-red-700">Kanban failed to load: {query.error.message}</div>
      ) : query.isPending ? (
        <div className="mb-3 rounded-2xl border border-dashed border-[var(--theme-border)] bg-[var(--theme-bg)] px-4 py-3 text-sm text-[var(--theme-muted)]">
          Loading board cards and backend source…
        </div>
      ) : null}

      {/* Lane columns */}
      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3 2xl:grid-cols-6">
        {LANES.map((lane) => {
          if (lane.id === 'done' && !showDoneCards) return null
          const laneCards = cardsByLane.get(lane.id) ?? []
          return (
            <div key={lane.id} className="min-h-64 rounded-2xl border border-[var(--theme-border)] bg-[var(--theme-bg)] p-2">
              <div className="mb-2 flex items-center justify-between gap-2 px-1">
                <div>
                  <div className="flex items-center gap-2">
                    <span className={cn('rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.16em]', LANE_TONE[lane.id])}>{lane.label}</span>
                    <span className="text-[10px] text-[var(--theme-muted)]">{laneCards.length}</span>
                  </div>
                  <div className="mt-1 text-[10px] text-[var(--theme-muted)]">{lane.hint}</div>
                </div>
              </div>
              <div className="space-y-2">
                {query.isPending ? (
                  <div className="rounded-xl border border-dashed border-[var(--theme-border)] p-3 text-xs text-[var(--theme-muted)]">Waiting for source…</div>
                ) : laneCards.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-[var(--theme-border)] p-3 text-xs text-[var(--theme-muted)]">Empty</div>
                ) : laneCards.map((card) => (
                  <article key={card.id} className="cursor-pointer rounded-xl border border-[var(--theme-border)] bg-[var(--theme-card)] p-3 text-left shadow-sm transition-shadow hover:shadow-md" onClick={() => setSelectedTaskId(card.id)}>
                    <div className="text-sm font-semibold leading-snug text-[var(--theme-text)]">{card.title}</div>

                    {/* Inline labels */}
                    <LabelPills labels={resolveLabels(card)} />

                    {/* Status-specific enrichment */}
                    {card.status === 'running' ? <RunningCardMeta card={card} /> : null}
                    {card.status === 'blocked' ? <BlockedCardMeta card={card} /> : null}
                    {card.status === 'done' ? <DoneCardMeta card={card} /> : null}

                    {/* Spec (for non-enriched states) */}
                    {card.status !== 'running' && card.status !== 'blocked' && card.status !== 'done' && card.spec ? (
                      <p className="mt-2 line-clamp-3 text-xs leading-relaxed text-[var(--theme-muted-2)]">{card.spec}</p>
                    ) : null}

                    {/* Acceptance criteria */}
                    {card.acceptanceCriteria.length ? (
                      <ul className="mt-2 space-y-1 text-[11px] text-[var(--theme-muted)]">
                        {card.acceptanceCriteria.slice(0, 3).map((item, index) => <li key={`${card.id}-ac-${index}`}>✓ {item}</li>)}
                        {card.acceptanceCriteria.length > 3 ? <li>+{card.acceptanceCriteria.length - 3} more</li> : null}
                      </ul>
                    ) : null}

                    {/* Card footer: metadata */}
                    <div className="mt-3 flex items-center justify-between text-[10px] text-[var(--theme-muted)]">
                      <div className="space-y-0.5">
                        <div>Owner: <span className="font-semibold text-[var(--theme-text)]">{workerLabel(workers, card.assignedWorker)}</span></div>
                        {card.commentCount ? <div>{card.commentCount} comment{card.commentCount > 1 ? 's' : ''}</div> : null}
                      </div>
                      <div className="text-right text-[9px]">
                        {card.id}
                      </div>
                    </div>

                    {/* Action buttons */}
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {card.assignedWorker ? (
                        <button type="button" onClick={(e) => { e.stopPropagation(); onSelectWorker?.(card.assignedWorker!) }}
                          className="rounded-full border border-[var(--theme-border)] px-2 py-1 text-[10px] font-semibold text-[var(--theme-muted)] hover:bg-[var(--theme-card2)] hover:text-[var(--theme-text)]">
                          Open worker
                        </button>
                      ) : null}
                      {card.status !== 'running' ? (
                        <button type="button" onClick={(e) => { e.stopPropagation(); updateMutation.mutate({ id: card.id, updates: { status: 'running' } }) }}
                          className="rounded-full border border-[var(--theme-border)] px-2 py-1 text-[10px] font-semibold text-[var(--theme-muted)] hover:bg-[var(--theme-card2)] hover:text-[var(--theme-text)]">
                          Run
                        </button>
                      ) : null}
                      {card.status !== 'review' ? (
                        <button type="button" onClick={(e) => { e.stopPropagation(); updateMutation.mutate({ id: card.id, updates: { status: 'review' } }) }}
                          className="rounded-full border border-[var(--theme-border)] px-2 py-1 text-[10px] font-semibold text-[var(--theme-muted)] hover:bg-[var(--theme-card2)] hover:text-[var(--theme-text)]">
                          Review
                        </button>
                      ) : null}
                      {card.status !== 'done' ? (
                        <button type="button" onClick={(e) => { e.stopPropagation(); updateMutation.mutate({ id: card.id, updates: { status: 'done' } }) }}
                          className="rounded-full border border-[var(--theme-border)] px-2 py-1 text-[10px] font-semibold text-[var(--theme-muted)] hover:bg-[var(--theme-card2)] hover:text-[var(--theme-text)]">
                          Done
                        </button>
                      ) : null}
                      {onOpenRouter ? (
                        <button type="button" onClick={(e) => { e.stopPropagation(); onOpenRouter() }}
                          className="rounded-full border border-[var(--theme-accent)] bg-[var(--theme-accent-soft)] px-2 py-1 text-[10px] font-semibold text-[var(--theme-accent-strong)]">
                          Router
                        </button>
                      ) : null}
                    </div>
                  </article>
                ))}
              </div>
            </div>
          )
        })}
      </div>

      {/* Detail drawer */}
      {selectedTaskId ? (
        <TaskDetailDrawer taskId={selectedTaskId} onClose={() => setSelectedTaskId(null)} />
      ) : null}
    </section>
  )
}
