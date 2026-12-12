import { createHash, randomUUID } from 'node:crypto'
import { AgentAbortedError } from '../../shared/types.ts'
import { MCP_SOURCE_PROMPT, type McpServerSettings } from '../../shared/mcpServer.ts'
import { BotMessageQueue } from '../bot/messageQueue.ts'
import type { BotSessionAdapter } from '../bot/sessionAdapter.ts'
import type { SessionService } from '../agent/sessionService.ts'
import type { PermissionBroker } from '../agent/permissionBroker.ts'
import {
  createMcpTaskSession, DelegatePermissionPresenter, delegateAllowsExternal,
  type McpTaskActivityListener, type McpTaskPermission, type McpTaskSession,
  type McpTaskSnapshot, type McpTaskSnapshotOptions, type McpTaskStatus
} from '../agent/taskProtocol.ts'
import type { ToolRegistry } from '../tools/registry.ts'
import { log } from '../llm/logger.ts'

const PERMISSION_TIMEOUT_MS = 5 * 60 * 1000
const MAX_MESSAGE_CHARS = 120_000
const TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1000
const MAX_RETAINED_TERMINALS = 256
const MAX_TASK_UPDATES = 256
const ACCOUNT_ID = 'inbound'

interface Conversation {
  key: string
  sessionId: string
  title: string
  latest?: TaskRecord
}

interface TaskRecord {
  task: McpTaskSession
  conversation: Conversation
  requestId?: string
  fingerprint: string
  finishedAt?: number
  cancelRequested: boolean
  updates: Map<string, { fingerprint: string; deliveryId: string; delivered: boolean }>
}

interface SubmitOptions {
  requestId?: string
  continueTaskId?: string
  newConversation?: boolean
  signal?: AbortSignal
}

export interface McpInboundResult {
  status: McpTaskStatus
  snapshot?: McpTaskSnapshot
  settled?: boolean
  cancelRequested?: boolean
  accepted?: boolean
  replayed?: boolean
  busyTaskId?: string
  delivery?: { id: string; state: 'queued' | 'delivered' | 'discarded' }
}

/** MCP task handles are process-local and independent of the HTTP transport session.
 * The current Bearer credential authorizes MCP access; unguessable handles allow a caller
 * to recover a known task on a fresh connection without enumerating other conversations.
 */
export class McpInboundService {
  private readonly queue = new BotMessageQueue()
  private readonly conversations = new Map<string, Conversation>()
  private readonly tasks = new Map<string, TaskRecord>()
  private readonly requests = new Map<string, TaskRecord>()
  private readonly terminals = new Map<string, TaskRecord>()

  private readonly agent: BotSessionAdapter
  private readonly sessions: SessionService
  private readonly permissions: PermissionBroker
  private readonly registry: ToolRegistry
  private settings: McpServerSettings
  private accepting: boolean

  constructor(agent: BotSessionAdapter, sessions: SessionService, permissions: PermissionBroker,
    registry: ToolRegistry, settings: McpServerSettings) {
    this.agent = agent
    this.sessions = sessions
    this.permissions = permissions
    this.registry = registry
    this.settings = settings
    this.accepting = settings.enabled
  }

  updateSettings(settings: McpServerSettings): void {
    this.settings = settings
    this.accepting = settings.enabled
  }

  async stop(): Promise<void> {
    this.accepting = false
    await this.queue.stop()
    // The transport queue can skip a job that had not started at shutdown.
    for (const record of this.tasks.values()) {
      if (record.finishedAt === undefined) this.finish(record, { status: 'aborted' })
    }
    this.requests.clear()
    this.terminals.clear()
    this.tasks.clear()
    this.conversations.clear()
  }

  async chat(key: string, text: string, waitMs?: number, onActivity?: McpTaskActivityListener,
    options: SubmitOptions = {}): Promise<McpInboundResult> {
    if (!this.accepting) throw new Error('Zhumora is not accepting delegated work.')
    const trimmed = typeof text === 'string' ? text.trim() : ''
    if (!trimmed) return { status: { status: 'failed', error: 'Message text is required.' }, accepted: false }
    if (trimmed.length > MAX_MESSAGE_CHARS) {
      return { status: { status: 'failed', error: `Message exceeds ${MAX_MESSAGE_CHARS} characters.` }, accepted: false }
    }
    if (options.continueTaskId && options.newConversation) throw new Error('Choose either continue_task_id or new_conversation.')
    this.prune()
    const fingerprint = digest([trimmed, options.continueTaskId ?? null, options.newConversation === true])
    const previous = options.requestId ? this.requests.get(options.requestId) : undefined
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new Error('request_id already belongs to a different submission.')
      return { ...await this.observe(previous, waitMs, onActivity, options.signal), accepted: true, replayed: true }
    }

    const conversation = this.submissionConversation(key, options)
    const activeTask = conversation.latest?.finishedAt === undefined ? conversation.latest : undefined
    if (activeTask || this.sessions.isRunning(conversation.sessionId)) {
      return { status: { status: 'busy' }, accepted: false, busyTaskId: activeTask?.task.taskId }
    }

    const task = createMcpTaskSession(randomUUID())
    const record: TaskRecord = {
      task, conversation, fingerprint, requestId: options.requestId, cancelRequested: false, updates: new Map()
    }
    conversation.latest = record
    this.tasks.set(task.taskId, record)
    if (record.requestId) this.requests.set(record.requestId, record)
    void this.queue.enqueue(conversation.key, signal => this.runTask(record, trimmed, signal))
      .catch(error => this.finish(record, error instanceof AgentAbortedError
        ? { status: 'aborted' } : { status: 'failed', error: safeError(error) }))
    return { ...await this.observe(record, waitMs, onActivity, options.signal), accepted: true }
  }

  status(key: string, taskId?: string): McpInboundResult {
    this.prune()
    const record = taskId ? this.requireTask(taskId) : this.conversations.get(key)?.latest
    return record ? this.result(record) : { status: { status: 'busy' } }
  }

  async waitForTask(
    taskId: string, afterCursor: number, waitMs: number, returnOn: 'terminal' | 'update',
    snapshotOptions?: McpTaskSnapshotOptions, onActivity?: McpTaskActivityListener, signal?: AbortSignal
  ): Promise<McpInboundResult> {
    const record = this.requireTask(taskId)
    const task = record.task
    const unsubscribe = onActivity ? task.subscribe(onActivity) : undefined
    try {
      if (returnOn === 'update') {
        await task.waitForUpdate(afterCursor, waitMs, snapshotOptions?.includeReasoning, signal)
      } else {
        await task.wait(waitMs, signal)
      }
      return this.result(record, afterCursor, snapshotOptions)
    } finally {
      unsubscribe?.()
    }
  }

  cancel(taskId: string): McpInboundResult {
    const record = this.requireTask(taskId)
    if (record.finishedAt === undefined && !record.cancelRequested) {
      record.cancelRequested = true
      this.queue.abortConversation(record.conversation.key)
    }
    return this.result(record)
  }

  update(taskId: string, message: string, requestId?: string): McpInboundResult {
    const record = this.requireTask(taskId)
    const text = message.trim()
    const fingerprint = digest([text])
    const previous = requestId ? record.updates.get(requestId) : undefined
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new Error('request_id already belongs to a different update.')
      return { ...this.result(record), replayed: true, delivery: deliveryResult(record, previous) }
    }
    if (record.finishedAt !== undefined || record.cancelRequested) {
      throw new Error('This task is no longer accepting updates.')
    }
    if (record.updates.size >= MAX_TASK_UPDATES) throw new Error('This task has reached the update limit.')
    const delivery = { fingerprint, deliveryId: '', delivered: false }
    delivery.deliveryId = this.sessions.sendExternalTaskUpdate(record.conversation.sessionId, taskId, text, id => {
      delivery.delivered = true
      record.task.markUpdateDelivered(id)
    })
    record.updates.set(requestId ?? randomUUID(), delivery)
    return { ...this.result(record), delivery: deliveryResult(record, delivery) }
  }

  respond(key: string, permissionId: string, allow: boolean, reason?: string, taskId?: string): McpInboundResult {
    const record = taskId ? this.requireTask(taskId) : this.conversations.get(key)?.latest
    if (!record) return this.status(key)
    const permission = record.task.getPermission(permissionId)
    if (!permission || record.cancelRequested) return this.result(record)
    if (!this.canExternalDecide(permission)) {
      log('warn', `MCP permission ${permissionId}: ${permission.toolName} (${permission.level}) requires the desktop user`)
      return this.result(record)
    }
    if (reason) log('info', `MCP permission ${permissionId} ${allow ? 'approved' : 'denied'} by orchestrator: ${reason.slice(0, 200)}`)
    this.permissions.respond(permissionId, allow, 'external')
    return this.result(record)
  }

  canExternalDecide(permission: McpTaskPermission): boolean {
    return this.settings.permissionMode === 'delegate'
      && delegateAllowsExternal(permission.level, this.registry.alwaysConfirm(permission.toolName))
  }

  private submissionConversation(key: string, options: SubmitOptions): Conversation {
    if (options.continueTaskId) {
      const prior = this.requireTask(options.continueTaskId)
      if (prior.conversation.latest !== prior) throw new Error('Continue from the latest task in this conversation.')
      if (prior.finishedAt === undefined) throw new Error('Wait for this task to settle before continuing.')
      if (!this.sessions.getSession(prior.conversation.sessionId)) throw new Error('The Zhumora conversation has been deleted.')
      return prior.conversation
    }
    return this.conversation(options.newConversation ? randomUUID() : key)
  }

  private conversation(key: string): Conversation {
    const previous = this.conversations.get(key)
    if (previous && this.sessions.getSession(previous.sessionId)) return previous
    const session = this.sessions.resolveExternalSession('mcp', ACCOUNT_ID, key, `${this.settings.clientLabel} · ${key}`)
    const conversation = { key, sessionId: session.id, title: session.title }
    this.conversations.set(key, conversation)
    return conversation
  }

  private async runTask(record: TaskRecord, text: string, signal: AbortSignal): Promise<void> {
    const { conversation, task } = record
    let final: McpTaskStatus
    let reply: string | undefined
    try {
      if (record.cancelRequested || signal.aborted) throw new AgentAbortedError()
      await this.agent.handle({
        channel: 'mcp',
        accountId: ACCOUNT_ID,
        conversationId: conversation.key,
        conversationTitle: conversation.title,
        senderId: ACCOUNT_ID,
        senderName: this.settings.clientLabel,
        text,
        externalTaskId: task.taskId,
        externalApprovalOnly: this.settings.permissionMode === 'delegate',
        sourcePrompt: MCP_SOURCE_PROMPT,
        approveMode: this.settings.approveMode,
        signal,
        events: {
          ...task.sink,
          complete: (_sessionId, _messageId, content) => { reply = content },
          error: undefined,
          aborted: undefined
        },
        permissionPresenters: [new DelegatePermissionPresenter(task)],
        permissionTimeoutMs: PERMISSION_TIMEOUT_MS
      })
      final = reply?.trim() ? { status: 'completed', reply } : { status: 'failed', error: 'The agent returned no final deliverable.' }
    } catch (error) {
      final = error instanceof AgentAbortedError || signal.aborted
        ? { status: 'aborted' }
        : { status: 'failed', error: safeError(error) }
      if (final.status === 'failed') log('error', `MCP task failed (${task.taskId}): ${final.error}`)
    }
    this.finish(record, final)
  }

  private finish(record: TaskRecord, final: McpTaskStatus): void {
    if (record.finishedAt !== undefined) return
    record.finishedAt = Date.now()
    this.terminals.set(record.task.taskId, record)
    record.task.settle(final)
    this.prune()
  }

  private requireTask(taskId: string): TaskRecord {
    this.prune()
    const record = this.tasks.get(taskId)
    if (!record) throw new Error('Unknown or expired Zhumora task_id.')
    return record
  }

  private prune(): void {
    const cutoff = Date.now() - TERMINAL_RETENTION_MS
    for (const [id, record] of this.terminals) {
      if (this.terminals.size <= MAX_RETAINED_TERMINALS && record.finishedAt! >= cutoff) break
      this.terminals.delete(id)
      this.tasks.delete(id)
      if (record.requestId) this.requests.delete(record.requestId)
      const conversation = record.conversation
      if (conversation.latest === record && this.conversations.get(conversation.key) === conversation) {
        this.conversations.delete(conversation.key)
      }
    }
  }

  private async observe(record: TaskRecord, waitMs?: number, onActivity?: McpTaskActivityListener,
    signal?: AbortSignal): Promise<McpInboundResult> {
    const unsubscribe = onActivity ? record.task.subscribe(onActivity) : undefined
    try {
      await record.task.wait(waitMs, signal)
      return this.result(record)
    } finally {
      unsubscribe?.()
    }
  }

  private result(record: TaskRecord, afterCursor = 0, options?: McpTaskSnapshotOptions): McpInboundResult {
    const snapshot = record.task.snapshot(afterCursor, options)
    return { status: snapshot.status, snapshot, settled: record.finishedAt !== undefined, cancelRequested: record.cancelRequested }
  }
}

function deliveryResult(record: TaskRecord, delivery: { deliveryId: string; delivered: boolean }): NonNullable<McpInboundResult['delivery']> {
  const state = delivery.delivered ? 'delivered' : record.finishedAt === undefined ? 'queued' : 'discarded'
  return { id: delivery.deliveryId, state }
}

function digest(value: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500)
}
