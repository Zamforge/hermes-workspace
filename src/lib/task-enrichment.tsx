'use client'

import { cn } from '@/lib/utils'

export function formatDuration(seconds: number | null | undefined): string {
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

export function heartbeatFreshness(lastHeartbeat: number | null | undefined): 'fresh' | 'stale' | 'dead' | 'none' {
  if (!lastHeartbeat) return 'none'
  const ageMs = Date.now() - (lastHeartbeat > 1e12 ? lastHeartbeat : lastHeartbeat * 1000)
  if (ageMs < 120_000) return 'fresh'
  if (ageMs < 600_000) return 'stale'
  return 'dead'
}

export const HEARTBEAT_DOT: Record<string, string> = {
  fresh: 'bg-emerald-500 animate-pulse',
  stale: 'bg-amber-500',
  dead: 'bg-red-500',
  none: 'bg-slate-400',
}

export const OUTCOME_BADGE: Record<string, { label: string; cls: string }> = {
  completed: { label: '✓ Done', cls: 'bg-emerald-500/15 text-emerald-700 border-emerald-400/30' },
  timed_out: { label: '⏱ Timeout', cls: 'bg-amber-500/15 text-amber-700 border-amber-400/30' },
  crashed: { label: '💥 Crashed', cls: 'bg-red-500/15 text-red-700 border-red-400/30' },
  blocked: { label: '🚫 Blocked', cls: 'bg-orange-500/15 text-orange-700 border-orange-400/30' },
  protocol_violation: { label: '⚠ Violation', cls: 'bg-rose-500/15 text-rose-700 border-rose-400/30' },
}

export function TimeBudgetBar({
  startedAgeSeconds,
  maxRuntimeSeconds,
}: {
  startedAgeSeconds?: number | null
  maxRuntimeSeconds?: number | null
}) {
  if (!maxRuntimeSeconds || !startedAgeSeconds) return null
  const pct = Math.min(100, Math.round((startedAgeSeconds / maxRuntimeSeconds) * 100))
  const tone = pct > 90 ? 'bg-red-500' : pct > 70 ? 'bg-amber-500' : 'bg-emerald-500'
  return (
    <div className="mt-1.5">
      <div className="flex items-center justify-between text-[9px] text-[var(--theme-muted)]">
        <span>{formatDuration(startedAgeSeconds)} elapsed</span>
        <span>{pct}% of {formatDuration(maxRuntimeSeconds)}</span>
      </div>
      <div className="mt-0.5 h-1 w-full rounded-full bg-[var(--theme-border)]">
        <div className={cn('h-1 rounded-full transition-all', tone)} style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

export function RunningCardMeta({
  lastHeartbeatAt,
  workerPid,
  startedAgeSeconds,
  maxRuntimeSeconds,
  latestSummary,
}: {
  lastHeartbeatAt?: number | null
  workerPid?: number | null
  startedAgeSeconds?: number | null
  maxRuntimeSeconds?: number | null
  latestSummary?: string | null
}) {
  const freshness = heartbeatFreshness(lastHeartbeatAt)
  return (
    <div className="mt-2 space-y-1">
      <div className="flex items-center gap-2 text-[10px] text-[var(--theme-muted)]">
        <span className={cn('inline-block h-1.5 w-1.5 rounded-full', HEARTBEAT_DOT[freshness])} title={`Heartbeat: ${freshness}`} />
        {startedAgeSeconds ? <span className="font-medium">Running {formatDuration(startedAgeSeconds)}</span> : null}
        {workerPid ? <span>• PID {workerPid}</span> : null}
      </div>
      <TimeBudgetBar startedAgeSeconds={startedAgeSeconds} maxRuntimeSeconds={maxRuntimeSeconds} />
      {latestSummary ? <p className="mt-1 line-clamp-2 text-[10px] italic text-[var(--theme-muted-2)]">{latestSummary}</p> : null}
    </div>
  )
}

export function BlockedCardMeta({
  latestSummary,
  consecutiveFailures,
  lastFailureError,
  diagnostics,
}: {
  latestSummary?: string | null
  consecutiveFailures?: number | null
  lastFailureError?: string | null
  diagnostics?: Array<{ kind: string; severity: string; title: string; detail?: string | null; count?: number | null }> | null
}) {
  const failures = consecutiveFailures ?? 0
  return (
    <div className="mt-2 space-y-1">
      {latestSummary ? (
        <div className="rounded-lg border border-red-400/20 bg-red-500/5 px-2 py-1.5 text-[10px] text-red-700">
          <span className="font-semibold">Block reason: </span>{latestSummary}
        </div>
      ) : null}
      {failures > 0 ? (
        <div className="flex items-center gap-1.5 text-[10px] text-red-600">
          <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500/15 px-1 text-[9px] font-bold">{failures}</span>
          <span>consecutive failure{failures > 1 ? 's' : ''}</span>
          {lastFailureError ? <span className="truncate text-[9px] text-red-500/70" title={lastFailureError}>— {lastFailureError}</span> : null}
        </div>
      ) : null}
      {diagnostics?.map((d, i) => (
        <div key={i} className={cn('rounded-lg border px-2 py-1 text-[10px]', d.severity === 'error' ? 'border-red-400/20 bg-red-500/5 text-red-600' : 'border-amber-400/20 bg-amber-500/5 text-amber-700')}>
          {d.title}
        </div>
      ))}
    </div>
  )
}

export function DoneCardMeta({
  outcome,
  durationSeconds,
  latestSummary,
}: {
  outcome?: string | null
  durationSeconds?: number | null
  latestSummary?: string | null
}) {
  const badge = OUTCOME_BADGE[outcome ?? 'completed'] ?? OUTCOME_BADGE.completed
  return (
    <div className="mt-2 space-y-1">
      <div className="flex items-center gap-2">
        <span className={cn('inline-block rounded-full border px-1.5 py-0.5 text-[9px] font-semibold', badge.cls)}>{badge.label}</span>
        {durationSeconds ? <span className="text-[9px] text-[var(--theme-muted)]">Completed in {formatDuration(durationSeconds)}</span> : null}
      </div>
      {latestSummary ? <p className="mt-1 line-clamp-2 text-[10px] text-[var(--theme-muted-2)]">{latestSummary}</p> : null}
    </div>
  )
}
