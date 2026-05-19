import { createFileRoute } from '@tanstack/react-router'
import { json } from '@tanstack/react-start'
import { getKanbanTaskDetail } from '../../server/kanban-backend'

export const Route = createFileRoute('/api/swarm-kanban-detail')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const url = new URL(request.url)
        const taskId = url.searchParams.get('id')
        if (!taskId) {
          return json({ ok: false, error: 'Missing id parameter' }, { status: 400 })
        }
        const detail = await getKanbanTaskDetail(taskId)
        if (!detail) {
          return json({ ok: false, error: 'Task not found' }, { status: 404 })
        }
        return json({ ok: true, ...detail })
      },
    },
  },
})
