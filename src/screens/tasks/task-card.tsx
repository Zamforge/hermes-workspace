import { cn } from '@/lib/utils'
import type { ClaudeTask } from '@/lib/tasks-api'
import { PRIORITY_COLORS, isOverdue } from '@/lib/tasks-api'
import { resolveLabels, LabelPills } from '@/lib/kanban-labels'
import { RunningCardMeta, BlockedCardMeta, DoneCardMeta } from '@/lib/task-enrichment'

type Props = {
  task: ClaudeTask
  assigneeLabels?: Record<string, string>
  onClick: () => void
  onDragStart: (e: React.DragEvent) => void
  isDragging?: boolean
}

export function formatTaskAssigneeLabel(
  assignee: string | null,
  assigneeLabels: Record<string, string>,
): string {
  const resolvedLabel = assignee ? (assigneeLabels[assignee] ?? assignee) : 'Unassigned'
  return `Assignee: ${resolvedLabel}`
}

export function TaskCard({ task, assigneeLabels = {}, onClick, onDragStart, isDragging }: Props) {
  const overdue = isOverdue(task)
  const priorityColor = PRIORITY_COLORS[task.priority]
  const assigneeLabel = formatTaskAssigneeLabel(task.assignee, assigneeLabels)

  // Split tags: label:* tags → LabelPills; the rest → chips
  const labelTags = task.tags.filter((t) => t.startsWith('label:'))
  const plainTags = task.tags.filter((t) => !t.startsWith('label:'))
  const visibleTags = plainTags.slice(0, 2)
  const extraTagCount = plainTags.length - 2
  const resolvedLabels = resolveLabels(labelTags, `${task.title} ${task.description}`)

  const isRunning = task.column === 'in_progress'
  const isBlocked = task.column === 'blocked'
  const isDone = task.column === 'done'
  const hasEnrichment = isRunning || isBlocked || isDone

  return (
    <div
      draggable
      onDragStart={onDragStart}
      onClick={onClick}
      className={cn(
        'relative rounded-lg border p-3 cursor-pointer transition-all select-none',
        'bg-[var(--theme-card)] border-[var(--theme-border)]',
        'hover:border-[var(--theme-accent)]',
        isDragging ? 'opacity-40 rotate-1 shadow-2xl' : 'hover:shadow-[0_4px_16px_rgba(0,0,0,0.35)]',
      )}
      style={{ borderLeftWidth: 3, borderLeftColor: priorityColor }}
    >
      {/* Priority dot in top-right */}
      <span
        className="absolute top-2.5 right-2.5 w-2 h-2 rounded-full shrink-0"
        style={{ background: priorityColor }}
        title={`Priority: ${task.priority}`}
      />

      <p className="text-sm font-medium text-[var(--theme-text)] leading-snug mb-1 line-clamp-2 pr-4">
        {task.title}
      </p>

      {/* Two-tier label pills (from label:* tags) */}
      {resolvedLabels.length > 0 ? <LabelPills labels={resolvedLabels} /> : null}

      {/* Status-specific enrichment */}
      {isRunning ? (
        <RunningCardMeta
          lastHeartbeatAt={task.last_heartbeat_at}
          workerPid={task.worker_pid}
          startedAgeSeconds={task.age?.started_age_seconds}
          maxRuntimeSeconds={task.max_runtime_seconds}
          latestSummary={task.latest_summary}
        />
      ) : isBlocked ? (
        <BlockedCardMeta
          latestSummary={task.latest_summary}
          consecutiveFailures={task.consecutive_failures}
          lastFailureError={task.last_failure_error}
          diagnostics={task.diagnostics}
        />
      ) : isDone ? (
        <DoneCardMeta
          outcome={task.latest_run_outcome}
          durationSeconds={task.age?.time_to_complete_seconds}
          latestSummary={task.latest_summary ?? task.result}
        />
      ) : null}

      {/* Description (only when no enrichment meta occupies the space) */}
      {!hasEnrichment && task.description && (
        <p className="text-xs text-[var(--theme-muted)] line-clamp-2 mb-2 mt-1">
          {task.description}
        </p>
      )}

      <div className="flex items-center justify-between gap-2 mt-2 flex-wrap">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-[var(--theme-hover)] text-[var(--theme-muted)]">
            {assigneeLabel}
          </span>
          {visibleTags.map((tag) => (
            <span
              key={tag}
              className="text-[10px] px-1.5 py-0.5 rounded-md bg-[var(--theme-hover)] text-[var(--theme-muted)]"
            >
              {tag}
            </span>
          ))}
          {extraTagCount > 0 && (
            <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-[var(--theme-hover)] text-[var(--theme-muted)]">
              +{extraTagCount} more
            </span>
          )}
        </div>

        {task.due_date && (
          <div className="flex items-center gap-1 text-[10px] tabular-nums">
            {overdue && (
              <>
                <span className="w-1.5 h-1.5 rounded-full bg-red-400 shrink-0" />
                <span className="text-red-400 font-semibold">Overdue</span>
                <span className="text-[var(--theme-muted)] mx-0.5">·</span>
              </>
            )}
            <span className={overdue ? 'text-red-400 font-semibold' : 'text-[var(--theme-muted)]'}>
              {(() => {
                const [y, m, d] = task.due_date!.split('-').map(Number)
                return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
              })()}
            </span>
          </div>
        )}
      </div>
    </div>
  )
}
