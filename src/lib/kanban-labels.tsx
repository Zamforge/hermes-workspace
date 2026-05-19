'use client'

import { cn } from '@/lib/utils'

export type TaskLabel = {
  tier1: string   // TIER1_LABELS id, e.g. 'zamforge'
  tier2?: string  // sub-scope, e.g. 'NL'
  color: string   // Tailwind bg-* class
}

export const TIER1_LABELS = [
  { id: 'smg', label: 'SMG', color: 'bg-blue-500' },
  { id: 'zamforge', label: 'Zamforge', color: 'bg-purple-500' },
  { id: 'hermes', label: 'Hermes', color: 'bg-emerald-500' },
  { id: 'eos-amsterdam', label: 'EOS Amsterdam', color: 'bg-orange-500' },
  { id: 'poliestetica', label: 'Poliestetica', color: 'bg-pink-500' },
  { id: 'ideas', label: 'Ideas', color: 'bg-amber-500' },
] as const

/** Parse one raw label string. Accepts both "label:Zamforge/NL" and bare "zamforge". */
export function parseTagLabel(raw: string): TaskLabel | null {
  const stripped = raw.startsWith('label:') ? raw.slice(6) : raw
  const slashIdx = stripped.indexOf('/')
  const tier1Raw = (slashIdx >= 0 ? stripped.slice(0, slashIdx) : stripped).trim()
  const tier2Raw = slashIdx >= 0 ? stripped.slice(slashIdx + 1).trim() : undefined
  const tier1Id = tier1Raw.toLowerCase().replace(/\s+/g, '-')
  const def = TIER1_LABELS.find((t) => t.id === tier1Id || t.label.toLowerCase() === tier1Raw.toLowerCase())
  if (!def) return null
  return { tier1: def.id, tier2: tier2Raw || undefined, color: def.color }
}

/**
 * Resolve structured labels from raw tag strings + optional inference text.
 * Priority: explicit label:* tags → bare tier1 IDs → text inference fallback.
 */
export function resolveLabels(rawLabels: string[], inferenceText = ''): TaskLabel[] {
  const tagLabels = rawLabels.filter((l) => l.startsWith('label:')).map(parseTagLabel).filter((l): l is TaskLabel => l !== null)
  if (tagLabels.length > 0) return tagLabels
  const bareLabels = rawLabels.map(parseTagLabel).filter((l): l is TaskLabel => l !== null)
  if (bareLabels.length > 0) return bareLabels
  // Text inference fallback
  const text = inferenceText.toLowerCase()
  const result: TaskLabel[] = []
  if (text.includes('smg') || text.includes('investment')) result.push({ tier1: 'smg', color: 'bg-blue-500' })
  if (text.includes('zamforge') || text.includes('scanner') || text.includes('enrichment')) result.push({ tier1: 'zamforge', color: 'bg-purple-500' })
  if (text.includes('hermes') || text.includes('workspace') || text.includes('kanban') || text.includes('gateway') || text.includes('skill')) result.push({ tier1: 'hermes', color: 'bg-emerald-500' })
  if (text.includes('eos amsterdam') || text.includes('wax') || text.includes('telos') || text.includes('libre') || text.includes('fio')) result.push({ tier1: 'eos-amsterdam', color: 'bg-orange-500' })
  if (text.includes('poliestetica') || text.includes('tatiane')) result.push({ tier1: 'poliestetica', color: 'bg-pink-500' })
  if (text.includes('idea') || text.includes('prototype') || text.includes('spike')) result.push({ tier1: 'ideas', color: 'bg-amber-500' })
  return result
}

export function LabelPills({ labels }: { labels: TaskLabel[] }) {
  if (!labels.length) return null
  return (
    <div className="mt-1.5 flex flex-wrap gap-1">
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
