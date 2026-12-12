import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import appPackage from '../../../package.json' with { type: 'json' }
import { SERVER_INSTRUCTIONS } from '../../shared/mcpServer.ts'
import type { McpTaskActivity, McpTaskStatus } from '../agent/taskProtocol.ts'
import { log } from '../llm/logger.ts'
import type { McpInboundResult, McpInboundService } from './service.ts'

const MAX_WAIT_MS = 10 * 60 * 1000
const DEFAULT_WAIT_MS = 60_000
const DEFAULT_CALLBACK_WAIT_MS = MAX_WAIT_MS
const MAX_PROGRESS_NOTIFICATIONS = 40
const MAX_PROGRESS_CHARS = 20_000
const requestId = z.string().trim().min(1).max(128)
const taskId = z.string().uuid()

export function createMcpProtocolServer(
  options: ProtocolOptions,
  conversationKey: () => string
): McpServer {
  const server = new McpServer(
    { name: 'zhumora', version: appPackage.version },
    { instructions: SERVER_INSTRUCTIONS }
  )

  registerDelegationPrompt(server)
  registerChatTool(server, options, conversationKey)
  registerWaitTool(server, options)
  registerPermissionTool(server, options, conversationKey)
  registerStatusTool(server, options, conversationKey)
  registerControlTools(server, options)
  return server
}

function registerDelegationPrompt(server: McpServer): void {
  server.registerPrompt('delegate-to-zhumora', {
    title: 'Delegate a task to the Zhumora subagent',
    description: 'Hand a bounded task to Zhumora — the desktop agent on this Windows machine — and follow it through the mandatory completion callback.',
    argsSchema: {
      task: z.string().describe('The bounded task to delegate, including expected deliverable and relevant constraints.')
    }
  }, ({ task }) => ({
    description: 'Subagent delegation workflow with event-driven completion.',
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: [
          `Delegate this task to Zhumora: ${task}`,
          SERVER_INSTRUCTIONS
        ].join('\n')
      }
    }]
  }))
}

function registerChatTool(
  server: McpServer,
  options: ProtocolOptions,
  conversationKey: () => string
): void {
  server.registerTool('zhumora_chat', {
    title: 'Delegate task to Zhumora subagent',
    description: SERVER_INSTRUCTIONS,
    inputSchema: {
      message: z.string().describe(
        'The task to delegate. State the expected deliverable, constraints, and any absolute paths or context Zhumora needs to act without asking.'
      ),
      request_id: requestId.optional().describe('Unique caller-generated ID for safe retransmission. Reuse it only for the same submission.'),
      continue_task_id: taskId.optional().describe('Latest settled task whose Zhumora session and history should be continued.'),
      new_conversation: z.boolean().optional().describe('Start an isolated conversation for an independent parallel task.'),
      wait_ms: z.number().finite().optional().describe(
        `Maximum time to wait in milliseconds (default ${DEFAULT_WAIT_MS}, max ${MAX_WAIT_MS}). 0 returns immediately.`
      )
    }
  }, async ({ message, wait_ms, request_id, continue_task_id, new_conversation }, extra) => {
    const key = conversationKey()
    const progress = createProgressReporter(extra, false)
    try {
      const result = await options.service.chat(key, message, clampWait(wait_ms, DEFAULT_WAIT_MS), progress.listener, {
        requestId: request_id, continueTaskId: continue_task_id, newConversation: new_conversation, signal: extra.signal
      })
      return toToolResult(options, result, result.status.status !== 'completed')
    } catch (error) {
      return toolError(safeError(error))
    } finally {
      await progress.drain()
    }
  })
}

function registerWaitTool(server: McpServer, options: ProtocolOptions): void {
  server.registerTool('zhumora_wait', {
    title: 'Wait for Zhumora task completion',
    description: [
      'MANDATORY COMPLETION CALLBACK after zhumora_chat returns a nonterminal status.',
      'This is an event-driven blocking wait, not a status poll. By default it remains pending',
      'until the task completes, fails, aborts, needs permission, or reaches the bounded timeout.',
      'While pending, MCP progress notifications expose bounded live assistant/tool activity.',
      'Pass the returned cursor into any continuation so activity is not repeated.'
    ].join(' '),
    inputSchema: {
      task_id: taskId.describe('Task ID from zhumora_chat, usable after reconnecting.'),
      after_cursor: z.number().int().min(0).default(0).describe('Last cursor already consumed.'),
      wait_ms: z.number().finite().optional().describe(
        `Blocking wait in milliseconds (default and max ${DEFAULT_CALLBACK_WAIT_MS}).`
      ),
      return_on: z.enum(['terminal', 'update']).default('terminal').describe(
        'terminal waits for completion/permission; update returns on the next activity event.'
      ),
      include_reasoning: z.boolean().default(false).describe('Include bounded reasoning deltas in progress/results.'),
      max_events: z.number().int().min(1).max(80).default(24),
      max_chars: z.number().int().min(4000).max(50_000).default(12_000)
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
  }, async ({ task_id, after_cursor, wait_ms, return_on, include_reasoning, max_events, max_chars }, extra) => {
    const progress = createProgressReporter(extra, include_reasoning)
    try {
      const result = await options.service.waitForTask(
        task_id, after_cursor, clampWait(wait_ms, DEFAULT_CALLBACK_WAIT_MS),
        return_on,
        { includeReasoning: include_reasoning, maxEvents: max_events, maxChars: max_chars },
        progress.listener, extra.signal
      )
      return toToolResult(options, result, true)
    } catch (error) {
      return toolError(safeError(error))
    } finally {
      await progress.drain()
    }
  })
}

function registerPermissionTool(
  server: McpServer,
  options: ProtocolOptions,
  conversationKey: () => string
): void {
  server.registerTool('zhumora_respond', {
    description: [
      'Approve or deny a pending Zhumora permission request when the task result reports',
      'decidable_by_you=true. Review the pending tool and exact arguments under your own client approval policy.',
      'Send the decision from that policy. Requests marked non-decidable belong to a desktop-controlled connection.'
    ].join(' '),
    inputSchema: {
      task_id: taskId.optional().describe('Task ID; include it after reconnecting or when running multiple tasks.'),
      permission_id: z.string(),
      allow: z.boolean(),
      reason: z.string().optional().describe('Briefly identify the action and the authorization underlying your decision.')
    }
  }, async ({ task_id, permission_id, allow, reason }) => {
    try {
      return toToolResult(options, options.service.respond(conversationKey(), permission_id, allow, reason, task_id), false)
    } catch (error) {
      return toolError(safeError(error))
    }
  })
}

function registerStatusTool(
  server: McpServer,
  options: ProtocolOptions,
  conversationKey: () => string
): void {
  server.registerTool('zhumora_status', {
    title: 'Get an instantaneous Zhumora task snapshot',
    description: 'Inspect a known task once, including after reconnecting. Use zhumora_wait for event-driven completion.',
    inputSchema: { task_id: taskId.optional().describe('Task to inspect; when omitted, use this connection’s default conversation.') },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
  }, async ({ task_id }) => {
    try {
      return toToolResult(options, options.service.status(conversationKey(), task_id), false)
    } catch (error) {
      return toolError(safeError(error))
    }
  })
}

function registerControlTools(server: McpServer, options: ProtocolOptions): void {
  server.registerTool('zhumora_cancel', {
    description: 'Request cancellation of exactly one Zhumora task by ID. Safe to repeat. Call zhumora_wait until settled=true to confirm cleanup. Changes already made may remain.',
    inputSchema: { task_id: taskId },
    annotations: { idempotentHint: true, destructiveHint: false, openWorldHint: false }
  }, async ({ task_id }) => {
    try {
      return toToolResult(options, options.service.cancel(task_id), false)
    } catch (error) {
      return toolError(safeError(error))
    }
  })
  server.registerTool('zhumora_update', {
    description: 'Send an in-scope correction or new evidence to a running task. It is queued until the next safe model/tool boundary. Check wait for update_delivered. For a settled task use zhumora_chat with continue_task_id.',
    inputSchema: {
      task_id: taskId,
      message: z.string().trim().min(1).max(12_000),
      request_id: requestId.optional().describe('Unique caller-generated ID for safe retransmission of this update.')
    },
    annotations: { destructiveHint: false, openWorldHint: false }
  }, async ({ task_id, message, request_id }) => {
    try {
      return toToolResult(options, options.service.update(task_id, message, request_id), false)
    } catch (error) {
      return toolError(safeError(error))
    }
  })
}

interface ProtocolOptions {
  service: McpInboundService
}

function toToolResult(
  options: ProtocolOptions,
  result: McpInboundResult,
  includeActivities: boolean
) {
  const { snapshot, status } = result
  const canDecide = status.status === 'awaiting_permission'
    ? options.service.canExternalDecide(status.permission)
    : false
  const decoratedStatus = status.status === 'awaiting_permission'
    ? {
        ...status,
        decidable_by_you: canDecide,
        guidance: canDecide
          ? 'Call zhumora_respond with this task_id and the displayed permissionId if the action is authorized.'
          : 'This decision requires the human user in the Zhumora desktop UI. After asking them to decide, call zhumora_wait again.'
      }
    : status
  const payload = {
    ...(snapshot ? {
      task_id: snapshot.taskId,
      cursor: snapshot.cursor,
      ...(includeActivities ? {
        activities: snapshot.activities,
        activities_dropped: snapshot.activitiesDropped,
        has_more_activities: snapshot.hasMoreActivities
      } : {})
    } : {}),
    ...decoratedStatus,
    ...(result.accepted === undefined ? {} : { accepted: result.accepted }),
    ...(result.replayed ? { replayed: true } : {}),
    ...(result.busyTaskId ? { busy_task_id: result.busyTaskId } : {}),
    ...(result.settled === undefined ? {} : { settled: result.settled, cancel_requested: result.cancelRequested }),
    ...(result.delivery ? { delivery: { id: result.delivery.id, state: result.delivery.state } } : {}),
    next_action: result.cancelRequested && !result.settled
      ? 'Cancellation requested. Call zhumora_wait with this task_id until settled=true.'
      : nextAction(status, canDecide, result.accepted)
  }
  return {
    structuredContent: payload,
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    isError: status.status === 'failed' ? true : undefined
  }
}

function nextAction(status: McpTaskStatus, canDecide: boolean, accepted?: boolean): string {
  if (status.status === 'running') {
    return 'Call zhumora_wait once with this task_id and cursor; keep it pending for the completion callback. Do not resend or timer-poll.'
  }
  if (status.status === 'awaiting_permission') {
    return canDecide
      ? 'Call zhumora_respond for this permission_id, then call zhumora_wait again for completion.'
      : 'Ask the human to decide in the Zhumora UI, then call zhumora_wait again. Do not report completion yet.'
  }
  if (status.status === 'completed') return 'Task completed. Use the reply as the subagent deliverable.'
  if (status.status === 'failed') return 'Task failed. Report the failure; do not claim success.'
  if (status.status === 'aborted') return 'Task was aborted. Report that it did not complete.'
  if (accepted === false) return 'The submission was not accepted. Wait for the current task or use new_conversation for independent work.'
  return 'No active task. Start one with zhumora_chat only when you have a concrete delegated task.'
}

function createProgressReporter(extra: {
  _meta?: { progressToken?: string | number }
  sendNotification(notification: {
    method: 'notifications/progress'
    params: { progressToken: string | number; progress: number; message?: string }
  }): Promise<void>
}, includeReasoning: boolean): { listener: (activity: McpTaskActivity) => void; drain: () => Promise<void> } {
  const progressToken = extra._meta?.progressToken
  let sequence = 0
  let sentChars = 0
  let suppressed = false
  let pending = Promise.resolve()
  const listener = (activity: McpTaskActivity): void => {
    if (progressToken === undefined || (activity.type === 'reasoning' && !includeReasoning)) return
    const message = formatProgressActivity(activity)
    const critical = activity.type === 'permission' || activity.type === 'completed'
      || activity.type === 'failed' || activity.type === 'aborted'
    if (!critical && (sequence >= MAX_PROGRESS_NOTIFICATIONS || sentChars + message.length > MAX_PROGRESS_CHARS)) {
      if (!suppressed) {
        suppressed = true
        enqueue('Further live details are suppressed to protect the caller context; the completion callback remains active.')
      }
      return
    }
    enqueue(message)
  }
  const enqueue = (message: string): void => {
    sentChars += message.length
    pending = pending.then(() => extra.sendNotification({
      method: 'notifications/progress',
      params: { progressToken: progressToken!, progress: ++sequence, message }
    })).catch(error => log('warn', `MCP progress notification failed: ${safeError(error)}`))
  }
  return { listener, drain: () => pending }
}

function formatProgressActivity(activity: McpTaskActivity): string {
  switch (activity.type) {
    case 'assistant_output': return `Zhumora output: ${activity.text.slice(0, 800)}`
    case 'reasoning': return `Zhumora reasoning: ${activity.text.slice(0, 500)}`
    case 'tool_call': return `Zhumora is calling ${activity.toolName}.`
    case 'tool_result': return `Zhumora finished ${activity.toolName}${activity.isError ? ' with an error' : ''}: ${activity.content.slice(0, 500)}`
    case 'permission': return `Zhumora is awaiting permission for ${activity.permission.toolName}.`
    case 'retry': return `Zhumora is retrying (${activity.failedAttempt}/${activity.maxRetries}): ${activity.error}`
    case 'truncated': return `Zhumora detected truncated ${activity.kind} output (${activity.reason}).`
    case 'compaction': return `Zhumora compacted context from ${activity.beforeTokens} to ${activity.afterTokens} tokens.`
    case 'update_delivered': return `Zhumora accepted update ${activity.deliveryId} into its conversation.`
    case 'completed': return 'Zhumora task completed; final result follows.'
    case 'failed': return `Zhumora task failed: ${activity.error}`
    case 'aborted': return 'Zhumora task was aborted.'
  }
}

function clampWait(value: number | undefined, fallback: number): number {
  return Math.max(0, Math.min(value ?? fallback, MAX_WAIT_MS))
}

function toolError(error: string) {
  const payload = { status: 'failed', error }
  return { structuredContent: payload, content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }], isError: true }
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500)
}
