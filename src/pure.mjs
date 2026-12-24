// 纯函数：消息解析、提示词拼装、模型目录、权限判断、SSE 形状。
//
// 这里不碰网络、不碰子进程，方便单元测试。

import path from "node:path"
import {
  API_BASE,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MODEL_ID,
  DEFAULT_OUTPUT_TOKENS,
  NPM,
  PROVIDER,
} from "./constants.mjs"

/** 把任意模型 id 变成 magpie 侧的 slug：保留字母数字和 . _ - : /，其余换成 - */
export function slugOfModelId(raw) {
  const s = String(raw ?? "").trim()
  if (!s) return ""
  return s
    .replace(/^[a-z0-9_-]+\//i, "") // 去掉 provider 前缀
    .replace(/\[1m\]$/i, "")
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9._:/+-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
}

/**
 * 把 CLI 给的思考强度折成 magpie 能用的档位：去空、小写、去重、保序。
 * 豆包 2.39.2 给的是 low/medium/high/xhigh/max 的子集。
 */
export function normalizeEfforts(list) {
  const out = []
  for (const item of Array.isArray(list) ? list : []) {
    const level = String(item ?? "").trim().toLowerCase()
    if (level && !out.includes(level)) out.push(level)
  }
  return out
}

/**
 * 一个 magpie 模型条目。
 *
 * `efforts` 是这个模型在豆包 CLI 里能选的思考强度。magpie 只把
 * `capabilities.reasoning` 为真、且 `variants` 有键的模型当成「可选强度」，
 * 键名就是它列出的档位（internal/plugin/host.js → provider/plugins.go
 * `if m.Reasoning { c.Efforts = m.Variants }`）。档位本身由 magpie 写成
 * `reasoning_effort` 发给插件，所以这里的 variant 值留空。
 */
export function modelEntry(id, name, {
  contextWindow = DEFAULT_CONTEXT_WINDOW,
  outputTokens = DEFAULT_OUTPUT_TOKENS,
  npm = NPM,
  efforts = [],
} = {}) {
  const levels = normalizeEfforts(efforts)
  return {
    id,
    name: name || id,
    api: { id, url: API_BASE, npm },
    status: "active",
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: contextWindow, output: outputTokens },
    // ACP 的 agent 在 CLI 内部执行自己的工具；外层 agent 不需要、也不应该
    // 把 OpenAI tools 再塞进来。所以这里声明 no-tools，避免误路由。
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      temperature: false,
      reasoning: levels.length > 0,
      toolcall: false,
      attachment: false,
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      output: { text: true },
    },
    ...(levels.length ? { variants: Object.fromEntries(levels.map((level) => [level, {}])) } : {}),
  }
}

/** 未登录时的兜底模型表：必须非空。Auto 的档位就是 CLI 给的 low/medium/high */
export function staticModels(options = {}) {
  return {
    [DEFAULT_MODEL_ID]: modelEntry(DEFAULT_MODEL_ID, "豆包 CLI（当前账号默认）", {
      efforts: ["low", "medium", "high"],
      ...options,
    }),
  }
}

/**
 * 把 `doubao model list --json` 的输出折成统一目录。
 *
 * 2.39.2 的 JSON 形状（entry-cli-router/main.js）：
 *   { ok: true, result: { type: "model_list", models: [
 *       { id, name, is_default, efforts: ["low", ...], default_effort: "medium" }
 *   ] } }
 *
 * 也接受 { models: [...] } / 数组 / 旧版的 { result: { models } }。
 */
export function parseModelList(payload) {
  let root = payload
  if (typeof root === "string") {
    try {
      root = JSON.parse(root)
    } catch {
      return []
    }
  }
  if (Array.isArray(root)) root = { models: root }
  let models = root?.result?.models ?? root?.models ?? root?.data?.models
  if (!Array.isArray(models)) return []

  const out = []
  const seen = new Set()
  for (const item of models) {
    if (!item) continue
    const rawId = item.id ?? item.modelId ?? item.value ?? item.model_id
    if (typeof rawId !== "string" || !rawId.trim()) continue
    const id = slugOfModelId(rawId)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = String(item.name ?? item.displayName ?? item.display_name ?? id).trim() || id
    out.push({
      id,
      rawId,
      name,
      isDefault: item.is_default === true || item.isDefault === true || item.default === true,
      efforts: Array.isArray(item.efforts)
        ? item.efforts.map((e) => String(e?.level ?? e)).filter(Boolean)
        : Array.isArray(item.effort_levels)
          ? item.effort_levels.map(String)
          : [],
      defaultEffort: String(item.default_effort ?? item.defaultEffort ?? "").trim(),
    })
  }
  return out
}

/** 把模型列表转成 magpie provider.models 需要的对象 */
export function modelsMap(models, options = {}) {
  const out = {}
  for (const m of models) {
    out[m.id] = modelEntry(m.id, m.name, { ...options, efforts: m.efforts ?? [] })
  }
  if (Object.keys(out).length === 0) return staticModels(options)
  return out
}

/**
 * 解析 `doubao auth status --verify` 的结果。
 * 2.39.2 未登录时 exit=4，stderr 是 `login_required: …`；
 * 已登录时 stdout 是人读文本，账号信息在 account 文件里。
 */
export function parseAuthStatus({ code = 0, stdout = "", stderr = "" } = {}) {
  const text = `${stdout}\n${stderr}`.trim()
  const lower = text.toLowerCase()
  const notLoggedIn = code !== 0 ||
    /login_required|not logged in|未登录|请运行\s*`?doubao login`?/i.test(text)
  if (notLoggedIn) {
    return { loggedIn: false, raw: text }
  }
  let accountId = ""
  const patterns = [
    /(?:已登录|logged in)\s*[:：]?\s*([^\s,，;；]+)/i,
    /(?:account|user|账号|用户)\s*[:：]\s*([^\s,，;；]+)/i,
    /(?:email|邮箱)\s*[:：]\s*([^\s,，;；]+)/i,
  ]
  for (const re of patterns) {
    const m = text.match(re)
    if (m) {
      accountId = m[1]
      break
    }
  }
  return { loggedIn: true, accountId, raw: text }
}

/** 从 OpenAI content 里取纯文本；图片等非文本部件用占位符表示 */
export function contentText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts = []
  for (const part of content) {
    if (!part || typeof part !== "object") continue
    if (typeof part.text === "string") {
      parts.push(part.text)
    } else if (typeof part.content === "string") {
      parts.push(part.content)
    } else if (part.type === "image_url" || part.type === "input_image") {
      parts.push("[图片：ACP 插件当前只转发文本，图片未发送]")
    } else if (part.type === "input_file" || part.type === "file") {
      parts.push("[文件：ACP 插件当前只转发文本，附件未发送]")
    }
  }
  return parts.join("\n")
}

/** 把 OpenAI / Responses 形态的消息统一成 [{role, text}] */
export function normalizeMessages(body) {
  const out = []
  if (Array.isArray(body?.messages)) {
    for (const m of body.messages) {
      if (!m || typeof m !== "object") continue
      const role = String(m.role ?? "").toLowerCase()
      if (!role) continue
      out.push({ role, text: contentText(m.content) })
    }
    return out
  }
  // Responses API: { instructions, input: [...] | "..." }
  if (typeof body?.instructions === "string" && body.instructions.trim()) {
    out.push({ role: "system", text: body.instructions })
  }
  if (typeof body?.input === "string") {
    out.push({ role: "user", text: body.input })
  } else if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      if (!item || typeof item !== "object") continue
      // Responses 的 input item：{role, content:[{type:"input_text",text}]}
      const role = String(item.role ?? "user").toLowerCase()
      out.push({ role, text: contentText(item.content ?? item.text ?? "") })
    }
  }
  return out
}

/** 最后一条 user 消息；没有就返回最后一条有文本的消息 */
export function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user" && messages[i].text?.trim()) return messages[i].text
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.text?.trim()) return messages[i].text
  }
  return ""
}

const ROLE_LABEL = {
  system: "系统说明",
  developer: "开发者说明",
  user: "用户",
  assistant: "助手",
  tool: "工具结果",
}

function truncate(text, maxChars) {
  const s = String(text ?? "")
  if (!maxChars || s.length <= maxChars) return s
  const head = Math.max(0, maxChars - 200)
  return `${s.slice(0, head)}\n\n[...已截断，共 ${s.length} 字符...]`
}

/**
 * 拼成发给 ACP `session/prompt` 的文本。
 *
 * - fullContext=true：把此前的消息作为「对话背景」带上，最后一条 user 单独作为
 *   当前请求。用于新 ACP session（进程重启、magpie 重启后的第一条）。
 * - fullContext=false：只发最后一条 user（ACP session 自己有上下文）。
 */
export function buildPrompt(messages, { fullContext = false, maxChars = 240_000 } = {}) {
  const last = lastUserText(messages)
  if (!fullContext) return truncate(last, maxChars)

  const lastUserIndex = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "user" && messages[i].text?.trim()) return i
    }
    return -1
  })()

  const history = []
  const system = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (!m?.text?.trim()) continue
    if (i === lastUserIndex) continue
    if (m.role === "system" || m.role === "developer") {
      system.push(m.text.trim())
    } else {
      history.push(`${ROLE_LABEL[m.role] ?? m.role}：\n${m.text.trim()}`)
    }
  }

  const blocks = []
  if (system.length) {
    blocks.push(`【上层客户端的系统说明（供理解任务背景）】\n${system.join("\n\n")}`)
  }
  if (history.length) {
    blocks.push(`【此前对话】\n${history.join("\n\n")}`)
  }
  blocks.push(`【当前请求】\n${last}`)
  return truncate(blocks.join("\n\n"), maxChars)
}

/** 粗略 token 估算：英文按 4 字符/ token，中文按 1 字符/ token，取保守值 */
export function estimateTokensFromText(text) {
  const s = String(text ?? "")
  if (!s) return 0
  let ascii = 0
  let nonAscii = 0
  for (const ch of s) {
    if (ch.codePointAt(0) < 128) ascii++
    else nonAscii++
  }
  return Math.ceil(ascii / 4 + nonAscii)
}

// 豆包 CLI 只认 low/medium/high/xhigh/max；别的客户端词折过来
const EFFORT_ALIASES = {
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
  none: "",
  off: "",
}

/**
 * 一次请求的思考强度，按优先级取：
 * 1. 请求体 `reasoning_effort` / `reasoning.effort`（OpenAI、Responses）
 * 2. magpie 的 `X-Magpie-Effort` 头（网关转发插件请求时带上）
 * 3. 插件选项里设的默认值
 * 认不出的词返回空串，交给 ACP 保持当前档位。
 */
export function resolveEffort({ body, headers, settings } = {}) {
  const fromBody = body?.reasoning_effort ?? body?.reasoning?.effort ?? ""
  const header = typeof headers?.get === "function" ? headers.get("x-magpie-effort") : ""
  const raw = String(fromBody || header || settings?.effort || "").trim().toLowerCase()
  if (!raw) return ""
  return Object.hasOwn(EFFORT_ALIASES, raw) ? EFFORT_ALIASES[raw] : ""
}

/** 估算一个 Chat Completions 请求的 prompt tokens */
export function estimateInputTokens(body) {
  const messages = normalizeMessages(body)
  const text = messages.map((m) => `${m.role}: ${m.text}`).join("\n")
  return Math.max(1, estimateTokensFromText(text))
}

/** 判断 child 是否在 parent 内部（含相等） */
export function isPathInside(parent, child) {
  if (!parent || !child) return false
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

/**
 * ACP `session/request_permission` 的客户端决策。
 *
 * 豆包 CLI 把工具按 kind 分类：read / search / fetch / think / edit / delete /
 * move / execute / other。插件没有 GUI 权限弹窗，所以按下面的策略自动决定：
 *
 *   autoApprove = "none"       → 只允许纯读取（read/search/fetch/think）
 *   autoApprove = "read"       → 同上
 *   autoApprove = "workspace"  → 读取全放；edit/move 仅限 cwd 内；execute 放行；
 *                                delete 默认拒绝（可开 allowDelete）
 *   autoApprove = "all"        → 全部 allow_once
 *
 * 返回选中的 optionId，或 null（调用方回 cancelled）。
 */
export function permissionChoice(params, {
  cwd = "",
  autoApprove = "workspace",
  allowDelete = false,
} = {}) {
  const tool = params?.toolCall ?? {}
  const kind = String(tool.kind ?? "other").toLowerCase()
  const options = Array.isArray(params?.options) ? params.options : []
  const allow = options.find((o) => o?.kind === "allow_once") ||
    options.find((o) => o?.kind === "allow_same_type") ||
    options.find((o) => o?.kind === "allow_always")
  const reject = options.find((o) => o?.kind === "reject_once") ||
    options.find((o) => o?.kind === "reject_always") ||
    options.find((o) => o?.kind === "reject")

  const locations = Array.isArray(tool.locations)
    ? tool.locations.map((l) => (typeof l === "string" ? l : l?.path)).filter(Boolean)
    : []
  const inside = locations.length === 0 || locations.every((p) => isPathInside(cwd, p))

  let ok = false
  if (autoApprove === "all") ok = true
  else if (kind === "read" || kind === "search" || kind === "fetch" || kind === "think") ok = true
  else if (autoApprove === "workspace") {
    if (kind === "edit" || kind === "move" || kind === "overwrite") ok = inside
    else if (kind === "execute") ok = true
    else if (kind === "delete") ok = allowDelete && inside
    else ok = inside
  }
  if (!ok) return reject?.optionId ?? null
  return allow?.optionId ?? null
}

/** 给 SSE 用：JSON 一行 + 两个换行 */
export function sseData(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`
}

/** 生成一个 Chat Completions chunk */
export function chatChunk({ id, created, model, delta = {}, finishReason = null }) {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
}

// ---- CLI 参数映射 -----------------------------------------------------------
//
// 插件选项里沿用 magpie/Codex 那套档位命名（default / auto / plan /
// bypass_permissions），但 `doubao` 只认 ask_always / ask_risky /
// always_allow。早先的代码把插件值原样塞给 `--permission-mode`，
// 于是默认的 `auto` 每次都被当作非法值（CLI 静默忽略，实际落回它自己的
// 默认档），既有配置等于没生效。
const CLI_PERMISSION_MODES = {
  default: "ask_always",
  auto: "ask_risky",
  plan: "ask_always",
  bypass_permissions: "always_allow",
  // 已经写成 CLI 原生值的配置原样放行（老配置/手写配置）
  ask_always: "ask_always",
  ask_risky: "ask_risky",
  always_allow: "always_allow",
}

/** 插件档位 → `doubao --permission-mode` 的合法取值；无法识别时返回空串 */
export function cliPermissionMode(mode) {
  const key = String(mode ?? "").trim()
  if (!key) return ""
  return CLI_PERMISSION_MODES[key] ?? ""
}
