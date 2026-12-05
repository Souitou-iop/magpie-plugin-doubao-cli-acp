// 豆包 CLI（ACP）· 常量与默认值
//
// 这个插件不是 HTTP 反代：它在本机启动 `doubao acp serve`，用 ACP v1
// （JSON-RPC over stdio）把豆包 CLI 的 agent 接成 magpie 的模型供应商。
//
// 端点、参数和返回结构来自：
//   · doubao CLI 2.39.2 的 `doubao acp --help` / `doubao --help`
//   · app/current/resources/js_app/entry-cli-router/main.js 的 ACP 实现
//   · magpie 的插件宿主协议（internal/plugin/host.js）

export const PROVIDER = "doubao-cli"
export const PROVIDER_NAME = "豆包 CLI（ACP）"

/** magpie 用它决定请求形状 */
export const NPM_RESPONSES = "@ai-sdk/openai"
export const NPM_CHAT = "@ai-sdk/openai-compatible"
/** 默认走 OpenAI Responses；agent 客户端（Codex）原生用这套 */
export const NPM = NPM_RESPONSES

/**
 * 给 magpie 看的占位地址，请求都由插件的 fetch 接管。
 *
 * 必须是 http(s)：magpie 的网关会校验 provider 的协议，自定义 scheme
 * （早先用的 `doubao-cli://local`）在部分路径上会被拒成
 * `protocol must be http:, https: or s3:`。`.invalid` 是保留 TLD，
 * 永远不会被真的解析或连上。
 */
export const API_BASE = "https://doubao-cli.invalid/v1"

/** 未登录时也要有模型，否则卡片显示 0 models */
export const DEFAULT_MODEL_ID = "auto"

export const DEFAULT_CONTEXT_WINDOW = 200_000
export const DEFAULT_OUTPUT_TOKENS = 64_000

/** 一次 prompt 最长等多久（豆包 CLI 的 agent 可能执行很久） */
export const DEFAULT_PROMPT_TIMEOUT_MS = 30 * 60_000
/** 进程空闲多久后回收 */
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000
/** 模型列表缓存多久 */
export const MODEL_CACHE_TTL_MS = 5 * 60_000
/** CLI 版本缓存多久 */
export const VERSION_CACHE_TTL_MS = 60 * 60_000

/** ACP 初始化请求的超时 */
export const ACP_START_TIMEOUT_MS = 30_000
