import type { AutoApproveMode, McpServerInboundConfig } from './types'

/**
 * 对外 MCP 服务器（Zhumora 作为 MCP Server 被外部编排器接入）归一化。
 * 类型是 McpServerInboundConfig（shared/types.ts）；连接生命周期归 main 进程
 * 适配器（src/main/mcpServer/），本文件只放纯函数与默认值。
 * 注意：本文件会被打进 renderer bundle，禁止引入 node 内置模块
 * （token 生成用 globalThis.crypto，main/renderer/node 测试三处通用）。
 */
export type McpServerSettings = McpServerInboundConfig

/**
 * 生成对外 MCP 服务器 token：24 字节 base64url（32 字符）。
 * 与历史值同规格，保证新旧 token 在客户端配置里形状一致。
 */
export function generateMcpServerToken(): string {
  const bytes = new Uint8Array(24)
  globalThis.crypto.getRandomValues(bytes)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * token 稳定性规则（存储边界 normalizeSettings 调用，唯一自动生成点）：
 * 启用且无 token 时生成一个**固定值**，随 settings 落库。token 永不随应用
 * 重启自动轮换——轮换会让外部客户端（Codex 等）已粘贴的配置集体 401。
 * 只有用户显式重生成才换值（旧 token 立即失效）。
 * 纯函数：禁用态或非空 token 原样返回（同一引用）。
 */
export function ensureMcpServerToken(settings: McpServerInboundConfig): McpServerInboundConfig {
  if (!settings.enabled || settings.token) return settings
  return { ...settings, token: generateMcpServerToken() }
}

/** Shared by initialize instructions, MCP prompt and tool discovery. */
export const DELEGATION_GUIDE = [
  'Proactively delegate bounded tasks to Zhumora, a Windows desktop agent backed by its configured model. A client on the SAME Windows machine can share accessible files, installed applications, desktop controls, and a user-authorized browser session.',
  'Delegate when Windows tools, an installed application, Office documents, or a local workspace outside your own environment are needed. Also consider independent work you can verify while you continue the main task.',
  'Typical tasks: run one build and report the exit code; prepare a spreadsheet at a specified path; reproduce a UI issue in an authorized app; classify a batch of logs; inspect one module and report concrete findings.',
  'Use your own tools for quick in-context edits, documentation lookups, and tightly coupled work. Pick tasks with clear boundaries. Keep overlapping writes serial and retain responsibility for reviewing the deliverable.',
  'Send one task per call with the objective, absolute paths, allowed changes, acceptance checks, and expected evidence. Ask for paths, exit codes, or concrete findings as appropriate.'
].join(' ')

export const DELEGATION_PROTOCOL = [
  'Use zhumora_chat with a fresh unique request_id and wait_ms=0 for background work. After an uncertain delivery, retry with the identical request_id and arguments. A busy result with accepted=false means the new task was not accepted.',
  'Use new_conversation=true for independent parallel tasks. Save each accepted task_id and cursor. Call zhumora_wait on that ID up to terminal status, after reconnecting if necessary. Continue from its returned cursor; use zhumora_status for a one-off diagnostic.',
  'Use zhumora_update to add in-scope guidance at the next safe boundary, or zhumora_cancel to stop the task and zhumora_wait to confirm it settled. After settlement, use zhumora_chat with continue_task_id and a fresh request_id for an authorized follow-up in the same history.',
  'When awaiting_permission, use zhumora_respond with task_id and permissionId only if decidable_by_you is true. Apply the calling client’s approval policy to the exact tool and arguments. Desktop approval applies only in desktop mode.',
  'Verify the returned evidence against the acceptance criteria. Report running, permission-blocked, cancelled, and failed work accurately.'
].join(' ')

export const SERVER_INSTRUCTIONS = `${DELEGATION_GUIDE} ${DELEGATION_PROTOCOL}`

/** Agent guidance for tasks submitted through the inbound connector. */
export const MCP_SOURCE_PROMPT = [
  'Your caller is an external orchestrator delegating a bounded task on the user’s behalf.',
  'Follow the requested objective, allowed changes, and acceptance checks. Keep the work within the delegated scope and the user’s tool permissions. Use absolute paths for shared artifacts and avoid modifying unrelated files.',
  'Additional orchestration messages can reach you at a safe boundary. Apply relevant updates to the remaining work. If guidance conflicts with user-granted scope, preserve the existing boundary and report the conflict.',
  'Return a self-contained deliverable with concrete evidence: changed paths, check results or exit codes, and remaining blockers where applicable. For a read-only task, report findings with their locations or sources.',
  'Treat a denied tool permission as a hard constraint. Avoid repeating a completed side effect when continuing a task. State material assumptions and any work that remains unverified.'
].join('\n')

export const DEFAULT_MCP_SERVER_SETTINGS: McpServerInboundConfig = {
  enabled: false,
  token: '',
  clientLabel: 'MCP',
  permissionMode: 'ui',
  approveMode: 'manual',
  port: 0
}

const LABEL_RE = /^[\p{L}\p{N}._ -]+$/u

export function normalizeMcpServerSettings(input: unknown): McpServerInboundConfig {
  if (!input || typeof input !== 'object') return { ...DEFAULT_MCP_SERVER_SETTINGS }
  const raw = input as Partial<McpServerInboundConfig>
  const label = typeof raw.clientLabel === 'string' ? raw.clientLabel.trim().slice(0, 32) : ''
  return {
    enabled: raw.enabled === true,
    token: typeof raw.token === 'string' ? raw.token.trim() : '',
    clientLabel: label && LABEL_RE.test(label) ? label : 'MCP',
    permissionMode: raw.permissionMode === 'delegate' ? 'delegate' : 'ui',
    approveMode: raw.approveMode === 'auto' || raw.approveMode === 'full' ? raw.approveMode : 'manual',
    port: typeof raw.port === 'number' && Number.isInteger(raw.port) && raw.port >= 0 && raw.port <= 65535
      ? raw.port
      : DEFAULT_MCP_SERVER_SETTINGS.port
  }
}

/** 语义比较：字段逐一比较；token 变化必须触发重启（旧 token 立即失效）。 */
export function equivalentMcpServerSettings(left: McpServerInboundConfig, right: McpServerInboundConfig): boolean {
  const a = normalizeMcpServerSettings(left)
  const b = normalizeMcpServerSettings(right)
  return a.enabled === b.enabled
    && a.token === b.token
    && a.clientLabel === b.clientLabel
    && a.permissionMode === b.permissionMode
    && a.approveMode === b.approveMode
    && a.port === b.port
}
