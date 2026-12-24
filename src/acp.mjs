// ACP v1 客户端与进程池。
//
// 协议形状来自 doubao CLI 2.39.2 的 entry-cli-router/main.js：
//   initialize                      → { protocolVersion: 1, agentInfo, agentCapabilities }
//   session/new {cwd,mcpServers}    → { sessionId, models, configOptions, modes, _meta }
//   session/prompt {sessionId,prompt:[{type:"text",text}]}
//                                   → 期间通过 session/update 通知流式回包
//   session/set_config_option       → 切模型/推理强度
//   session/request_permission      → 客户端决定 allow_once / reject_once
//   fs/read_text_file / fs/write_text_file
//
// 一个 doubao acp serve 进程可以承载多个 ACP session，所以按插件实例共用
// 一个进程池：一个 magpie conversation 对应一个 ACP session。

import { spawn } from "node:child_process"
import fsp from "node:fs/promises"
import path from "node:path"
import {
  ACP_START_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_PROMPT_TIMEOUT_MS,
} from "./constants.mjs"
import { cliPermissionMode, isPathInside, permissionChoice } from "./pure.mjs"
import { LoginRequiredError, spawnSpec } from "./cli.mjs"

const MAX_LINE = 32 * 1024 * 1024

export class AcpError extends Error {
  constructor(message, { code = "acp_error", status = 502, acpError = null } = {}) {
    super(message)
    this.name = "AcpError"
    this.code = code
    this.status = status
    this.acpError = acpError
  }
}

/** 一条 ACP JSON-RPC 连接（一个 doubao acp serve 进程） */
export class AcpConnection {
  constructor(child, { label = "doubao", onNotification, onRequest, log } = {}) {
    this.child = child
    this.label = label
    this.onNotification = onNotification
    this.onRequest = onRequest
    this.log = log
    this.nextId = 1
    this.pending = new Map()
    this.buffer = ""
    this.closed = false
    this.stderrTail = ""

    child.stdin?.on?.("error", () => {})
    child.stdout?.setEncoding?.("utf8")
    child.stdout?.on?.("data", (chunk) => this.#onData(chunk))
    child.stderr?.setEncoding?.("utf8")
    child.stderr?.on?.("data", (chunk) => {
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-8_192)
    })
    child.once?.("error", (error) => this.close(new AcpError(`doubao acp 启动失败：${error.message}`, { code: "spawn_failed" })))
    child.once?.("close", (code, signal) => {
      this.close(new AcpError(`doubao acp 退出（${code ?? signal ?? "closed"}）${this.stderrTail.trim() ? `：${this.stderrTail.trim().slice(-600)}` : ""}`, { code: "acp_exited" }))
    })
  }

  request(method, params, { timeoutMs = 0, signal } = {}) {
    if (this.closed) return Promise.reject(new AcpError(`ACP 已关闭，无法请求 ${method}`, { code: "acp_closed" }))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null, signal, onAbort: null }
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new AcpError(`doubao ACP ${method} 超时（${Math.round(timeoutMs / 1000)}s）`, { code: "acp_timeout" }))
        }, timeoutMs)
        entry.timer.unref?.()
      }
      if (signal) {
        entry.onAbort = () => {
          this.pending.delete(id)
          if (entry.timer) clearTimeout(entry.timer)
          reject(new AcpError(`doubao ACP ${method} 已取消`, { code: "cancelled", status: 499 }))
        }
        if (signal.aborted) {
          entry.onAbort()
          return
        }
        signal.addEventListener?.("abort", entry.onAbort, { once: true })
      }
      this.pending.set(id, entry)
      try {
        this.#write({ jsonrpc: "2.0", id, method, params })
      } catch (error) {
        this.pending.delete(id)
        if (entry.timer) clearTimeout(entry.timer)
        signal?.removeEventListener?.("abort", entry.onAbort)
        reject(error)
      }
    })
  }

  notify(method, params) {
    if (this.closed) return
    try {
      this.#write({ jsonrpc: "2.0", method, params })
    } catch {
      // 连接断了就算了，pending 的请求会收到 close
    }
  }

  close(error) {
    if (this.closed) return
    this.closed = true
    const reason = error || new AcpError("ACP 连接已关闭", { code: "acp_closed" })
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.signal?.removeEventListener?.("abort", entry.onAbort)
      entry.reject(reason)
    }
    this.pending.clear()
  }

  #write(obj) {
    if (!this.child.stdin) throw new AcpError("ACP 的 stdin 不可写", { code: "acp_closed" })
    this.child.stdin.write(`${JSON.stringify(obj)}\n`)
  }

  #onData(chunk) {
    this.buffer += String(chunk)
    if (this.buffer.length > MAX_LINE) {
      this.close(new AcpError("ACP 单行消息超过 32 MiB，连接已断开", { code: "acp_oversize" }))
      return
    }
    let nl
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, nl).trim()
      this.buffer = this.buffer.slice(nl + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        this.log?.(`ACP 收到无法解析的行：${line.slice(0, 200)}`, "warning")
        continue
      }
      this.#dispatch(msg)
    }
  }

  #dispatch(msg) {
    if (msg.id !== undefined && msg.id !== null && msg.method === undefined) {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      if (entry.timer) clearTimeout(entry.timer)
      entry.signal?.removeEventListener?.("abort", entry.onAbort)
      if (msg.error) {
        const err = new AcpError(msg.error.message || JSON.stringify(msg.error), {
          code: msg.error.code === -32000 ? "login_required" : "acp_error",
          status: msg.error.code === -32000 ? 401 : 502,
          acpError: msg.error,
        })
        if (err.code === "login_required") {
          entry.reject(new LoginRequiredError(msg.error.message || "doubao CLI 未登录"))
        } else {
          entry.reject(err)
        }
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    if (msg.id !== undefined && msg.id !== null && typeof msg.method === "string") {
      Promise.resolve()
        .then(() => this.onRequest?.(msg.method, msg.params))
        .then(
          (result) => {
            if (!this.closed) {
              try {
                this.#write({ jsonrpc: "2.0", id: msg.id, result: result ?? {} })
              } catch {}
            }
          },
          (error) => {
            if (!this.closed) {
              try {
                this.#write({
                  jsonrpc: "2.0",
                  id: msg.id,
                  error: { code: error?.code ?? -32603, message: error?.message || String(error) },
                })
              } catch {}
            }
          },
        )
      return
    }

    if (typeof msg.method === "string") {
      try {
        this.onNotification?.(msg.method, msg.params)
      } catch (error) {
        this.log?.(`ACP 通知处理失败：${error?.message ?? error}`, "warning")
      }
    }
  }
}

let poolSeq = 0

/**
 * 一个插件实例的 ACP 进程池。
 *
 * settings:
 *   binary        findDoubaoBinary() 的结果 {path, kind}
 *   model        可选：启动参数 --model
 *   effort       可选：启动参数 --effort
 *   permissionMode  default | auto | plan | bypass_permissions（映射成 CLI 的 ask_always/ask_risky/always_allow）
 *   autoApprove   none | read | workspace | all
 *   allowDelete   boolean
 *   idleTimeoutMs
 *   promptTimeoutMs
 */
export class DoubaoAcpPool {
  constructor({ binary, settings = {}, log } = {}) {
    this.binary = binary
    this.settings = settings
    this.log = log
    this.proc = null
    this.conn = null
    this.starting = null
    this.sessions = new Map() // key -> { sessionId, cwd, configOptions, busy, lastUsed, queue }
    this.sessionByAcpId = new Map() // acp sessionId -> record
    this.idleTimer = null
    this.seq = ++poolSeq
  }

  get label() {
    return `doubao-${this.seq}`
  }

  async ensure() {
    if (this.conn && !this.conn.closed) return this.conn
    if (this.conn?.closed) {
      this.conn = null
      this.proc = null
      this.sessions.clear()
      this.sessionByAcpId.clear()
    }
    if (this.starting) return this.starting
    this.starting = this.#start().finally(() => { this.starting = null })
    return this.starting
  }

  async #start() {
    // 旧进程的 ACP session 不能带到新连接上
    this.sessions.clear()
    this.sessionByAcpId.clear()
    if (!this.binary?.path) {
      throw new AcpError("没有找到 doubao CLI。先安装 @bytedance/doubao-cli，或在插件选项里设置 binPath。", { code: "cli_not_found", status: 503 })
    }
    const args = ["acp", "serve"]
    if (this.settings.model) args.push("--model", String(this.settings.model))
    if (this.settings.effort) args.push("--effort", String(this.settings.effort))
    // 插件档位（default/auto/plan/bypass_permissions）不等于 CLI 的取值，
    // 原样透传会被静默忽略；这里统一映射成 ask_always/ask_risky/always_allow
    const permissionMode = cliPermissionMode(this.settings.permissionMode)
    if (permissionMode) args.push("--permission-mode", permissionMode)
    const spec = spawnSpec(this.binary, args)
    const child = spawn(spec.file, spec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
      windowsHide: true,
      ...spec.options,
    })
    const conn = new AcpConnection(child, {
      label: this.label,
      log: this.log,
      onNotification: (method, params) => this.#onNotification(method, params),
      onRequest: (method, params) => this.#onRequest(method, params),
    })
    this.proc = child
    this.conn = conn

    try {
      const init = await conn.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: false,
          auth: { terminal: false },
        },
        clientInfo: { name: "magpie", version: "0.1.0" },
      }, { timeoutMs: ACP_START_TIMEOUT_MS })
      if (init?.protocolVersion !== 1) {
        throw new AcpError(`doubao ACP 协议版本不匹配：${init?.protocolVersion}`, { code: "acp_version" })
      }
      this.log?.(`doubao ACP 已连接（${init?.agentInfo?.name ?? "doubao"} ${init?.agentInfo?.version ?? ""}）`)
      return conn
    } catch (error) {
      conn.close(error)
      try { child.kill("SIGTERM") } catch {}
      this.proc = null
      this.conn = null
      throw error
    }
  }

  #onNotification(method, params) {
    if (method !== "session/update") return
    const rec = this.sessionByAcpId.get(params?.sessionId)
    if (!rec) return
    rec.lastUsed = Date.now()
    rec.onUpdate?.(params.update, params)
  }

  async #onRequest(method, params) {
    if (method === "session/request_permission") {
      const rec = this.sessionByAcpId.get(params?.sessionId)
      const cwd = rec?.cwd || ""
      const optionId = permissionChoice(params, {
        cwd,
        autoApprove: this.settings.autoApprove ?? "workspace",
        allowDelete: this.settings.allowDelete === true,
      })
      if (optionId) {
        this.log?.(`ACP 权限放行：${params?.toolCall?.title ?? params?.toolCall?.kind ?? "tool"}`)
        return { outcome: { outcome: "selected", optionId } }
      }
      this.log?.(`ACP 权限拒绝：${params?.toolCall?.title ?? params?.toolCall?.kind ?? "tool"}`, "warning")
      return { outcome: { outcome: "cancelled" } }
    }

    if (method === "fs/read_text_file") {
      const rec = this.sessionByAcpId.get(params?.sessionId)
      const cwd = rec?.cwd || ""
      const file = path.resolve(String(params?.path || ""))
      if (!cwd || !isPathInside(cwd, file)) throw Object.assign(new Error("路径在会话工作目录之外"), { code: -32602 })
      const stat = await fsp.stat(file)
      if (!stat.isFile()) throw Object.assign(new Error("不是普通文件"), { code: -32602 })
      if (stat.size > 1024 * 1024) throw Object.assign(new Error("文件超过 1 MiB"), { code: -32602 })
      return { content: await fsp.readFile(file, "utf8") }
    }

    if (method === "fs/write_text_file") {
      const rec = this.sessionByAcpId.get(params?.sessionId)
      const cwd = rec?.cwd || ""
      const file = path.resolve(String(params?.path || ""))
      if (!cwd || !isPathInside(cwd, file)) throw Object.assign(new Error("路径在会话工作目录之外"), { code: -32602 })
      await fsp.mkdir(path.dirname(file), { recursive: true })
      await fsp.writeFile(file, String(params?.content ?? ""), "utf8")
      return {}
    }

    // terminal/* 没有在 clientCapabilities 里声明；真收到就明确拒绝
    const error = new Error(`未实现的 ACP 客户端方法：${method}`)
    error.code = -32601
    throw error
  }

  async openSession(key, cwd) {
    const conn = await this.ensure()
    const existing = this.sessions.get(key)
    if (existing && existing.cwd === cwd && !existing.closed) return existing
    if (existing) await this.closeSession(key)
    const result = await conn.request("session/new", { cwd, mcpServers: [] }, {
      timeoutMs: ACP_START_TIMEOUT_MS,
    }).catch(async (error) => {
      // doubao ACP 在登录状态变化后要求重启连接；把旧进程收掉，下一次请求会
      // 用新的登录态重新 initialize。
      if (error?.code === "login_required" || error instanceof LoginRequiredError) {
        await this.dispose().catch(() => {})
      }
      throw error
    })
    if (!result?.sessionId) throw new AcpError("doubao ACP session/new 没有返回 sessionId", { code: "acp_session" })
    const rec = {
      key,
      sessionId: result.sessionId,
      cwd,
      configOptions: Array.isArray(result.configOptions) ? result.configOptions : [],
      models: result.models ?? null,
      busy: false,
      queue: Promise.resolve(),
      lastUsed: Date.now(),
      onUpdate: null,
      closed: false,
    }
    this.sessions.set(key, rec)
    this.sessionByAcpId.set(rec.sessionId, rec)
    this.log?.(`ACP session 已建立：${result.sessionId.slice(0, 8)}…（${cwd}）`)
    return rec
  }

  async closeSession(key) {
    const rec = this.sessions.get(key)
    if (!rec) return
    this.sessions.delete(key)
    this.sessionByAcpId.delete(rec.sessionId)
    rec.closed = true
    if (this.conn && !this.conn.closed) {
      await this.conn.request("session/close", { sessionId: rec.sessionId }, { timeoutMs: 2_000 }).catch(() => {})
    }
  }

  /** 切模型/推理强度；失败只记日志，不阻断对话 */
  async #configure(rec, model, effort) {
    if (!this.conn || this.conn.closed) return
    const opts = rec.configOptions
    const modelOpt = opts.find((o) => o?.id === "model" || o?.category === "model")
    if (model && model !== "auto" && modelOpt) {
      const values = flattenSelectValues(modelOpt.options)
      if (values.includes(model) && model !== modelOpt.currentValue) {
        try {
          const res = await this.conn.request("session/set_config_option", {
            sessionId: rec.sessionId,
            configId: modelOpt.id,
            value: model,
          }, { timeoutMs: 15_000 })
          if (Array.isArray(res?.configOptions)) rec.configOptions = res.configOptions
        } catch (error) {
          this.log?.(`切换豆包模型失败（${model}）：${error?.message ?? error}`, "warning")
        }
      }
    }
    if (effort) {
      const effortOpt = rec.configOptions.find((o) => o?.id === "effort" || o?.category === "thought_level")
      if (effortOpt) {
        const values = flattenSelectValues(effortOpt.options)
        if (values.includes(effort) && effort !== effortOpt.currentValue) {
          try {
            const res = await this.conn.request("session/set_config_option", {
              sessionId: rec.sessionId,
              configId: effortOpt.id,
              value: effort,
            }, { timeoutMs: 15_000 })
            if (Array.isArray(res?.configOptions)) rec.configOptions = res.configOptions
          } catch (error) {
            this.log?.(`切换豆包推理强度失败（${effort}）：${error?.message ?? error}`, "warning")
          }
        }
      }
    }
  }

  /**
   * 在一个 conversation 的 ACP session 里跑一轮 prompt。
   * 同一 session 的请求串行（ACP 的 session 一次只能有一个 turn）。
   */
  async prompt(key, {
    cwd,
    model = "",
    effort = "",
    text,
    signal,
    timeoutMs = this.settings.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS,
    onText,
    onUpdate,
  }) {
    const rec = await this.openSession(key, cwd)
    // 同一会话的请求串行：ACP 的 session 一次只能有一个 turn。第一个请求也
    // 经过同一条链，避免 busy 标志在多个排队请求之间失真。
    const prior = rec.queue || Promise.resolve()
    const task = prior.catch(() => {}).then(() => this.#runPrompt(rec, { text, model, effort, signal, timeoutMs, onText, onUpdate }))
    rec.queue = task
    rec.busy = true
    task.finally(() => {
      if (rec.queue === task) rec.busy = false
    }).catch(() => {})
    return task
  }

  async #runPrompt(rec, { text, model, effort, signal, timeoutMs, onText, onUpdate }) {
    const conn = await this.ensure()
    rec.lastUsed = Date.now()
    rec.onUpdate = (update) => {
      if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
        onText?.(update.content.text)
      }
      onUpdate?.(update)
    }
    try {
      await this.#configure(rec, model, effort)
      const result = await conn.request("session/prompt", {
        sessionId: rec.sessionId,
        prompt: [{ type: "text", text }],
      }, { timeoutMs, signal })
      rec.lastUsed = Date.now()
      return result
    } catch (error) {
      if (error instanceof LoginRequiredError) throw error
      if (error?.code === "login_required") throw new LoginRequiredError(error.message)
      if (error?.code === "cancelled" || signal?.aborted) {
        try { conn.notify("session/cancel", { sessionId: rec.sessionId }) } catch {}
      }
      throw error
    } finally {
      rec.onUpdate = null
      this.#armIdle()
    }
  }

  #armIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    const ms = this.settings.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    if (!(ms > 0)) return
    this.idleTimer = setTimeout(() => {
      if ([...this.sessions.values()].some((s) => s.busy)) return this.#armIdle()
      this.dispose().catch(() => {})
    }, ms)
    this.idleTimer.unref?.()
  }

  async dispose() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    for (const key of [...this.sessions.keys()]) {
      await this.closeSession(key).catch(() => {})
    }
    this.conn?.close()
    if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null) {
      try { this.proc.kill("SIGTERM") } catch {}
      const timer = setTimeout(() => {
        try { this.proc?.kill("SIGKILL") } catch {}
      }, 1_500)
      timer.unref?.()
    }
    this.conn = null
    this.proc = null
  }
}

function flattenSelectValues(options) {
  const out = []
  const walk = (list) => {
    for (const o of Array.isArray(list) ? list : []) {
      if (Array.isArray(o?.options)) walk(o.options)
      else if (typeof o?.value === "string") out.push(o.value)
    }
  }
  walk(options)
  return out
}

/** 进程退出时尽量带走子进程（magpie 自己也会做 host 进程树清理） */
const livePools = new Set()
export function registerPool(pool) {
  livePools.add(pool)
  return pool
}
export function disposeAllPools() {
  for (const pool of livePools) pool.dispose().catch(() => {})
  livePools.clear()
}
process.once?.("exit", () => {
  for (const pool of livePools) {
    try { pool.proc?.kill("SIGKILL") } catch {}
  }
})
