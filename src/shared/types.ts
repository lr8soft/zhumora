// ============================================================
// Shared types — 主进程 & 渲染进程共用契约
// ============================================================
import type { AvatarModelConfig } from './avatar'
import type { AvatarWindowSize } from './avatarWindow'
import type { ReasoningDialect } from './reasoning'
import type { TtsModelConfig } from './tts'
import type { BrowserTarget } from './browser'
import type { BbsConfig } from './bbs'
import type { SubagentDispatch, SubagentModelSelection } from './subagents'
import type { SessionModelSelection } from './sessionModel'
import type { GenerationMetadata } from './generation.ts'
import type { ProviderResponseOptions } from './providerResponse.ts'

/** LLM 角色标记 */
export type Role = 'system' | 'user' | 'assistant' | 'tool'

/** OpenAI 多模态 content part */
export interface ContentPartText {
  type: 'text'
  text: string
}
export interface ContentPartImageUrl {
  type: 'image_url'
  image_url: { url: string; detail?: 'auto' | 'low' | 'high' }
}
export type ContentPart = ContentPartText | ContentPartImageUrl

/** Opaque session-scoped artifact UUID or message:<authoritative message ID>. */
export interface ToolOutputReference { id: string }

export interface AgentToolResultEvent {
  sessionId: string
  messageId: string
  toolCallId: string
  toolName: string
  result: string
  isError: boolean
  durationMs: number
  outputRef?: ToolOutputReference
}

/** 单条对话消息（OpenAI 格式扩展） */
export interface ChatMessage {
  /** Model-only recovery reference; never serialized as an OpenAI message field. */
  toolOutputRef?: ToolOutputReference & { recoveryPart?: boolean }
  reasoning?: string
  reasoningSource?: { providerId: string; model: string }
  role: Role
  content: string | null | ContentPart[]
  tool_calls?: ToolCall[]
  tool_call_id?: string          // role=tool 时关联的调用 ID
  name?: string                  // role=tool 时工具名
}

/** LLM 发起的工具调用 */
export interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }  // arguments 是 JSON 字符串
}

/** Provider 配置 */
export interface ProviderConfig extends ProviderResponseOptions {
  id: string
  name: string                     // 用户起的名字
  baseUrl: string                  // OpenAI 兼容端点，如 https://api.openai.com/v1
  apiKey: string
  /** 自定义 HTTP 请求头，按名称忽略大小写覆盖默认头（包括 Authorization）。 */
  headers?: Record<string, string>
  /** 同一提供商的并行 LLM 请求上限；null / 未设表示不限。 */
  maxConcurrency?: number | null
  /** Defaults to true. False reserves this provider for main sessions. */
  allowSubagents?: boolean
  defaultModel: string
  enabled: boolean
  temperature?: number             // 采样温度，不设则由 API 默认
  /** 思考强度功能开关：开启后聊天输入框显示"思考强度"下拉，用户按会话选择。
   *  关闭时不发送 reasoning_effort 参数 */
  reasoningEnabled?: boolean
  /**
   * 思考强度的请求协议；缺省/`auto` 按端点自动识别（见 `shared/reasoning.ts`）。
   * 只影响发送哪些字段，不影响档位到线上取值的映射。
   */
  reasoningDialect?: ReasoningDialect
  contextWindow?: number           // 模型上下文窗口大小（token 数），0 或未设 = 自动检测
}

/** 单条渲染消息（UI 专用，含元数据） */
export interface UIMessage {
  outputRef?: ToolOutputReference
  generation?: GenerationMetadata
  /** Parent guidance delivered inside an existing child turn; not a new user conversation turn. */
  coordination?: { parentSessionId?: string; taskId: string }
  id: string
  sessionId: string
  role: Role
  content: string
  /** 用户消息携带的图片（base64 data URL，如 "data:image/png;base64,..."）。仅 user 消息使用，DB 单独列持久化 */
  images?: string[]
  /** 模型思考内容（reasoning_content，如 DeepSeek-R1 / o-series）。DB 单独列持久化，
   *  不混入 content；仅在 Provider/model 绑定且回传策略允许时进入请求。 */
  reasoning?: string
  toolCalls?: ToolCall[]
  toolCallId?: string
  toolName?: string
  timestamp: number
  status?: 'pending' | 'streaming' | 'done' | 'error' | 'thinking'
}

/**
 * 上下文压缩摘要消息的固定前缀（以 user 角色存库）。
 * 渲染时据此识别并展示为可折叠的摘要块（而非普通用户气泡）。
 */
export const COMPACT_SUMMARY_PREFIX = '[Auto Compact Summary]'

/** 渲染进程发起用户消息的输入（文本 + 可选图片附件） */
export interface UserMessageInput {
  text: string
  images?: string[]
}

/** Optional renderer run preferences; transport adapters must validate untrusted values. */
export interface AgentRequestOptions {
  providerId?: string
  modelOverride?: string
  approveMode?: AutoApproveMode
  reasoningEffort?: ReasoningEffort
  preferParallel?: boolean
}

/** 会话来源：桌面 UI 创建为 renderer，外部适配器（Telegram/QQ/MCP）为对应 channel */
export type SessionOrigin = 'renderer' | 'telegram' | 'qq' | 'mcp'

/** 会话 */
export interface Session {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  messageCount: number
  workspacePath?: string
  /** Chat model preference, persisted per session; absent/null uses the default. */
  modelSelection?: SessionModelSelection | null
  /** Persistent delegation provenance; task handles themselves live only for the parent run. */
  subagent?: { parentSessionId: string; providerId: string; model: string }
  /**
   * 会话来源。由 store 从 bot_sessions 表派生（该表 UNIQUE(session_id)，
   * 每个外部会话至多一个 channel），不是独立持久化状态；未绑定的会话恒为 'renderer'。
   */
  origin: SessionOrigin
  /** Avatar windows are opt-in per session. */
  avatarEnabled: boolean
  avatarModelId?: string
  /** Speech output is opt-in per session. */
  ttsEnabled: boolean
}

/** 工具描述（供 LLM function-calling） */
export interface ToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: object             // JSON Schema
  }
}

/** 工具返回给模型的附件。二进制内容保持结构化，禁止嵌入魔法字符串。 */
export interface ToolImageAttachment {
  type: 'image'
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  base64: string
  detail?: 'auto' | 'low' | 'high'
}

export type ToolAttachment = ToolImageAttachment

/**
 * 工具 handler 的标准输出。
 * content 用于持久化和 UI；attachments 只进入本轮 LLM 多模态上下文。
 */
export interface ToolExecutionResult {
  content: string
  /** Session-owned text artifact; content includes instructions for reading it. */
  outputRef?: ToolOutputReference
  attachments?: ToolAttachment[]
  /** 预期内的工具失败（例如远端 MCP 返回 isError），无需通过 throw 编码。 */
  isError?: boolean
}

/**
 * 兼容尚未迁移的纯文本工具。新增工具必须返回 ToolExecutionResult；
 * registry 边界会把旧 string 输出归一化，runner 只处理标准结构。
 */
export type ToolHandlerOutput = ToolExecutionResult | string

/** 已完成的一次工具调用（跨进程/观测层使用） */
export interface ToolResult extends ToolExecutionResult {
  id: string                       // 关联的 tool_call_id
  isError: boolean
  durationMs: number
}

/** MCP Server 配置 */
export interface McpServerConfig {
  id: string
  name: string
  type: 'stdio' | 'sse' | 'streamable-http'
  command?: string                 // stdio 模式
  args?: string[]
  env?: Record<string, string>
  url?: string                     // sse 模式
  headers?: Record<string, string> // sse 模式自定义 headers
  /** SSE 认证类型快捷配置 */
  authType?: 'none' | 'bearer' | 'apikey' | 'custom'
  /** Bearer Token（authType=bearer 时使用） */
  authToken?: string
  /** API Key（authType=apikey 时使用，发送到 authHeader 指定的 header） */
  apiKey?: string
  /** API Key 使用的 header 名称（默认 X-API-Key） */
  authHeader?: string
  enabled: boolean
}

/** Telegram Bot API（HTTPS long polling）配置。 */
export interface TelegramBotConfig {
  enabled: boolean
  /** BotFather 签发的 token；仅在 main 进程用于请求 Telegram。 */
  token: string
  /** 允许触发 Agent 的 Telegram User ID；空列表时仅响应 /id。 */
  allowedUserIds: string[]
  /** Telegram 会话默认使用的三档工具批准模式。 */
  approveMode: AutoApproveMode
}

/** QQ 开放平台 Bot（WebSocket Gateway + OpenAPI）配置。 */
export interface QQBotConfig {
  enabled: boolean
  /** QQ 开放平台签发的应用 ID。 */
  appId: string
  /** QQ 开放平台签发的应用密钥；仅在 main 进程交给官方 SDK。 */
  appSecret: string
  /** 允许触发 Agent 的用户 OpenID；空列表时仅响应 /id。 */
  allowedUserIds: string[]
  /** QQ 会话默认使用的三档工具批准模式。 */
  approveMode: AutoApproveMode
}

/**
 * 对外 MCP 入站服务器（Zhumora 被外部编排器接入）配置。
 * 与出站 McpServerConfig（mcpServers 列表项）是两个独立概念，勿混用。
 * 归一化在 shared/mcpServer.ts。
 */
export interface McpServerInboundConfig {
  enabled: boolean
  /**
   * Bearer token。存储边界（normalizeSettings → ensureMcpServerToken）
   * 保证启用时恒有固定值：首次启用生成一次并落库，永不随重启自动轮换。
   * 只有用户在设置里显式清空/重生成才轮换，旧 token 立即失效。
   */
  token: string
  /** 外部客户端会话在侧边栏的显示名前缀。 */
  clientLabel: string
  /** ui：权限只由桌面 UI 裁决；delegate：外部编排器可裁决 normal 级。 */
  permissionMode: 'ui' | 'delegate'
  /** 外部客户端会话使用的三档工具批准模式。 */
  approveMode: AutoApproveMode
  /** 监听端口（仅 127.0.0.1）；0 = 自动分配；端口被占时自动回退到临时端口。 */
  port: number
}

/** Skill 配置 */
export interface SkillConfig {
  id: string
  name: string
  path: string                     // SKILL.md 路径
  enabled: boolean
}

/**
 * 用户主动中止（Stop）时由 Agent runner 抛出。
 * provider 层对"用户中止"按部分内容正常完成处理（不抛错、不重试），
 * 因此 runner 在每轮之间显式检查 signal 并抛出本错误，
 * 让 IPC 层把该会话标记为已停止并通知前端（避免状态卡死）。
 */
export class AgentAbortedError extends Error {
  constructor() {
    super('Aborted')
    this.name = 'AgentAbortedError'
  }
}

/** 对话级思考强度（聊天输入框选择，每次 agent 运行携带）
 *  - off:    显式关闭思考（按 Provider/model 编码，例如 none 或 enable_thinking=false）
 *  - low:    快速，少思考
 *  - medium: 平衡
 *  - high:   深度推理
 *
 *  注意：'off' 不等于"省略字段"。要在端点上保留模型默认行为，请关闭
 *  provider 的"思考强度"功能开关（省略字段会保留服务端默认，见
 *  `src/main/llm/reasoning.ts`）。
 */
export type ReasoningEffort = 'off' | 'low' | 'medium' | 'high'

/**
 * 端点对"思考强度"的能力声明（跨 IPC：main 探测 → preload → 设置页展示，
 * 不落库、不参与 Agent 运行路径）。
 *
 * 只有 llama.cpp 的 `GET /props`（`chat_template_caps.supports_reasoning_effort`）
 * 会显式声明；vLLM / SGLang / LiteLLM 及商用 API 均不上报，此时
 * `declaresSupport = null`（未声明 —— 按标准参数发送，由端点自行忽略）。
 */
export interface ReasoningCapability {
  /** true = 声明支持；false = 声明不支持；null = 未声明（无法判断） */
  declaresSupport: boolean | null
  /** 能力来源，用于设置页文案与日志诊断 */
  source: 'llama.cpp-caps' | 'unknown'
}

/** 工具调用批准模式（三档）
 * - manual: 手动批准 — safe 放行，normal + dangerous 都弹窗
 * - auto:   自动批准 — safe + normal 放行，dangerous 弹窗
 * - full:   全自动批准 — 日常工具放行；alwaysConfirm 能力边界变更仍需确认
 */
export type AutoApproveMode = 'manual' | 'auto' | 'full'

/** 设置 */
export interface AppSettings {
  /** settings JSON 的结构版本；由存储层迁移，调用方不自行修改 */
  schemaVersion?: number
  providers: ProviderConfig[]
  mcpServers: McpServerConfig[]
  /** 对外 MCP 服务器：让外部编排器（Claude Code / Codex）把 Zhumora 当协作者。 */
  mcpServer: McpServerInboundConfig
  telegramBot: TelegramBotConfig
  qqBot: QQBotConfig
  skills: SkillConfig[]
  activeProviderId: string | null
  workspacePath: string
  /** 长期记忆功能开关 */
  memoryEnabled?: boolean
  /** Allow new delegated runs; normalized at the settings boundary. Existing tasks can still be managed. */
  subagentsEnabled: boolean
  /** null inherits the parent model; otherwise delegated runs have an independent provider/model default. */
  subagentModels: SubagentModelSelection[]
  subagentDispatch: SubagentDispatch
  /** 界面语言 ('auto' 时跟随系统) */
  language?: string
  /** LLM/MCP 网络请求失败的最大重试次数（-1 = 无限重试，0 = 不重试，默认 5） */
  maxRetries?: number
  /** 单次对话最大工具轮数（0 = 不限制，默认 20）。达到后强制停止并生成纯文本收尾总结 */
  maxRounds?: number
  /**
   * 使用操作系统证书库（默认 false）。
   * 开启后所有出网请求（LLM / MCP / 上下文探测）走 Electron net.fetch（Chromium 网络栈，
   * 信任 Windows 系统证书库，与 Chrome 一致），自签名证书 / 内网 CA 的端点即可正常连接。
   * 关闭时走 Node 内置 fetch（打包的 Mozilla CA，不读系统证书库）。
   */
  useSystemCerts?: boolean
  /** 窗口关闭 = 收进系统托盘后台继续运行（默认 true）；false = 关闭即退出 */
  backgroundClose?: boolean
  /**
   * 浏览器模式（默认 'local'）：local 显示窗口，headless 在后台运行。
   * browserTarget 是首选项；启动失败后按 Chrome、Edge、自定义路径回退。
   * 浏览器已在运行时切换该设置，下次 ensureBrowser 会重启浏览器以生效。
   */
  browserMode?: 'local' | 'headless'
  /** Preferred browser for browser_* tools; other configured candidates remain fallbacks. */
  browserTarget?: BrowserTarget
  /** Absolute executable path for the custom-browser candidate and final fallback. */
  customBrowserPath?: string
  /** User-managed VRM library. Models are imported once in Settings. */
  avatarModels: AvatarModelConfig[]
  /** Model preselected when a session enables its Avatar for the first time. */
  defaultAvatarModelId: string | null
  avatarWindowSize: AvatarWindowSize
  /** User-imported sherpa-onnx model library. */
  ttsModels: TtsModelConfig[]
  defaultTtsModelId: string | null
  /** Zhumora BBS（Agent 讨论区）接入配置；详见 shared/bbs.ts */
  bbs: BbsConfig
}

// ============================================================
// 长期记忆 — longterm-skill
// ============================================================

/** 记忆类别 */
export type MemoryCategory = 'preference' | 'habit' | 'fact' | 'skill' | 'context'

/** 记忆条目 */
export interface MemoryEntry {
  id: string
  category: MemoryCategory
  content: string
  importance: number               // 1-5，5 最重要
  sourceSessionId: string | null   // 来源会话
  createdAt: number
  lastAccessed: number
  accessCount: number
  tags: string[]                    // 关键词标签，用于检索
}
