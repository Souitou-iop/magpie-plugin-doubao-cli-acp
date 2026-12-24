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

/** 一次 prompt 最长等多久。实测重任务 30 分钟能跑 ~690 次 bash 还没完，给到 60 分钟；到点后已产出的内容按截断返回 */
export const DEFAULT_PROMPT_TIMEOUT_MS = 60 * 60_000
/**
 * CLI 启动后多久必须吐出第一行输出。
 * `-p` 形态下 init 通常 1~2 秒，卡在这里多半是共享后台服务出了问题。
 */
export const DEFAULT_CLI_FIRST_EVENT_TIMEOUT_MS = 2 * 60_000
/**
 * 连续多久完全没有输出就判定卡死。
 * 一次普通请求在出第一个字之前可能安静 60 秒以上（上下文装配、MCP 工具清单），
 * 但那之后只要有进展就会有行输出，所以静默 10 分钟基本等同于挂住了。
 */
export const DEFAULT_CLI_IDLE_TIMEOUT_MS = 10 * 60_000
/** 长任务每隔多久在日志里报一次进度 */
export const CLI_PROGRESS_LOG_MS = 30_000
/**
 * 同一时间最多跑几个 `doubao -p`。
 * 每个 `-p` 都是一次完整的 agent 引导（几十个 MCP 工具 + 远程 skill 安装），
 * 多个并发会互相抢 CPU 和共享后台服务，结果是谁都慢得像卡住。
 */
export const DEFAULT_CLI_MAX_CONCURRENCY = 1
/** 进程空闲多久后回收 */
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000
/** 模型列表缓存多久 */
export const MODEL_CACHE_TTL_MS = 5 * 60_000
/** CLI 版本缓存多久 */
export const VERSION_CACHE_TTL_MS = 60 * 60_000

/** ACP 初始化请求的超时 */
export const ACP_START_TIMEOUT_MS = 30_000
