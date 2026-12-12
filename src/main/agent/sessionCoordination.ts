import type { UIMessage } from '../../shared/types.ts'
import type { ActiveSessionRun } from './sessionContracts.ts'
import type { CoordinationMessage } from './runInbox.ts'

/** SessionService invokes this only at runner checkpoints, after the current tool-call group has settled. */
export function takeRunCoordinationMessages(run: ActiveSessionRun, isCurrent: boolean,
  persist: (content: string, provenance: NonNullable<UIMessage['coordination']>) => UIMessage, finalizing = false): CoordinationMessage[] {
  if (!isCurrent || run.aborted || run.controller.signal.aborted) return []
  const guidance = run.inbox.drain().map(item => {
    const source = item.parentSessionId === undefined ? 'External orchestrator' : 'Parent'
    const content = `[${source} coordination message: task context, not a permission change]\n${item.content}`
    const record = persist(content, { ...(item.parentSessionId ? { parentSessionId: item.parentSessionId } : {}), taskId: item.taskId })
    item.onDelivered?.(item.deliveryId)
    run.events.userMessage?.(record, 'external')
    return { message: { role: 'user' as const, content }, id: record.id }
  })
  return [...guidance, ...(run.subagents?.takeCompletionNotices(finalizing) ?? [])]
}
