// ACP 不可用时的回退传输层：`doubao -p` 非交互模式。
//
// ═══════════════════════════════════════════════════════════════════════
// 为什么需要这一层
// ═══════════════════════════════════════════════════════════════════════
//
// `@bytedance/doubao-cli` 2.41.1 在部分机器上（macOS arm64 已复现）
// ACP 服务端的 `session/new` 恒定失败：
//
//   → {"code":-32603,"message":"\"invalid argument\""}
//
// 换 cwd、换 clientCapabilities、换权限档、清空/删除本地会话库、
// 甚至让 CLI 自建全新存储都无效，错误一字不差；而同一份二进制用
// `doubao -p "…" -C <dir>` 完全正常。也就是说 ACP 那条链路上的
// `createChat(cwd)` 在原生层挂了，插件侧无参可调。
//
// 于是这里提供第二条链路，接口与 DoubaoAcpPool 完全一致，把
// `doubao -p --output-format stream-json` 当成传输层：
//
//   chat.mjs ── pool.prompt() ──▶ doubao -p <text> --output-format stream-json
//                                      │ system/init  → session_id
//                                      │ stream_event → text_delta（流式）
//                                      │ result       → 收尾
//
// 代价：每次请求起一个新进程（MCP 初始化开销要重付一遍），没有
// session/request_permission 反查，上下文靠 `--resume <session_id>` 续。
//
// ═══════════════════════════════════════════════════════════════════════
// 实测到的两个关键约束
// ═══════════════════════════════════════════════════════════════════════
//
// 1. 提示词走 stdin（`-p -`），不走 argv：magpie 首轮的完整上下文可以到
//    十几万字符，塞进 argv 会撞 ARG_MAX。
// 2. `--resume` 必须带会话 ID，否则 CLI 报错；且它能正确继承上下文。
// 3. stdout 里除了 JSON 事件还混着 `[cli-chat] {...}` 这类日志行，必须过滤。

import { spawn } from "node:child_process"
import readline from "node:readline"
import {
  CLI_PROGRESS_LOG_MS,
  DEFAULT_CLI_FIRST_EVENT_TIMEOUT_MS,
  DEFAULT_CLI_IDLE_TIMEOUT_MS,
  DEFAULT_CLI_MAX_CONCURRENCY,
  DEFAULT_MODEL_ID,
  DEFAULT_PROMPT_TIMEOUT_MS,
} from "./constants.mjs"
import { AcpError, DoubaoAcpPool } from "./acp.mjs"
import { spawnSpec } from "./cli.mjs"
import { cliPermissionMode } from "./pure.mjs"

const STDERR_TAIL_MAX = 4_000

/**
 * 把 `doubao -p --output-format stream-json` 当成一个 ACP 平替。
 * 对外暴露的字段（sessions / conn / binary / ensure / openSession /
 * closeSession / prompt / dispose）与 DoubaoAcpPool 一致，因此
 * chat.mjs 不需要知道自己走在哪条链路上。
 */
export class DoubaoCliPool {
  constructor({ binary, settings = {}, log } = {}) {
    this.binary = binary
    this.settings = settings
    this.log = log
    this.label = "doubao -p"
    /** key → { key, cwd, cliSessionId, closed, queue, busy, lastUsed } */
    this.sessions = new Map()
    /** chat.mjs 会读 pool.conn?.closed：回退链路没有长连接，恒为 null */
    this.conn = null
    this.children = new Set()
    this.idleTimer = null
    // 全局并发闸门：跨会话也要限流，不然多个 agent 同时打过来就是 N 倍引导开销
    this.maxConcurrency = Math.max(1, Number(settings.cliMaxConcurrency) || DEFAULT_CLI_MAX_CONCURRENCY)
    this.active = 0
    this.waiters = []
  }

  /** 拿一个执行名额；排队期间被取消就直接放弃 */
  async #acquire(signal) {
    if (this.active < this.maxConcurrency) {
      this.active++
      return
    }
    await new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null }
      if (signal?.aborted) return reject(Object.assign(new Error("cancelled"), { code: "cancelled" }))
      waiter.onAbort = () => {
        const i = this.waiters.indexOf(waiter)
        if (i >= 0) this.waiters.splice(i, 1)
        reject(Object.assign(new Error("cancelled"), { code: "cancelled" }))
      }
      signal?.addEventListener?.("abort", waiter.onAbort, { once: true })
      this.waiters.push(waiter)
      this.log?.(`doubao -p 排队中 · 前面还有 ${this.waiters.length} 个（并发上限 ${this.maxConcurrency}）`)
    })
    this.active++
  }

  #release() {
    this.active = Math.max(0, this.active - 1)
    const next = this.waiters.shift()
    if (next) {
      next.signal?.removeEventListener?.("abort", next.onAbort)
      next.resolve()
    }
  }

  async ensure() {
    return this
  }

  async openSession(key, cwd) {
    const existing = this.sessions.get(key)
    if (existing && existing.cwd === cwd && !existing.closed) return existing
    if (existing) this.closeSession(key)
    const rec = {
      key,
      cwd,
      // 首次没有会话 ID，靠 stream-json 的 system/init 事件补上
      cliSessionId: "",
      closed: false,
      busy: false,
      queue: Promise.resolve(),
      lastUsed: Date.now(),
    }
    this.sessions.set(key, rec)
    return rec
  }

  closeSession(key) {
    const rec = this.sessions.get(key)
    if (!rec) return
    this.sessions.delete(key)
    rec.closed = true
  }

  /**
   * 在一个 conversation 里跑一轮。同一 key 串行（CLI 的会话也是一次一轮）。
   * @returns {Promise<{stopReason:string, text:string, sessionId:string}>}
   */
  async prompt(key, {
    cwd,
    model = "",
    effort = "",
    text,
    signal,
    timeoutMs = this.settings.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS,
    onText,
  } = {}) {
    const rec = await this.openSession(key, cwd)
    const prior = rec.queue || Promise.resolve()
    const task = prior
      .catch(() => {})
      .then(async () => {
        try {
          await this.#acquire(signal)
        } catch (error) {
          if (error?.code === "cancelled" || signal?.aborted) {
            return { stopReason: "cancelled", text: "", sessionId: rec.cliSessionId }
          }
          throw error
        }
        try {
          return await this.#run(rec, { text, model, effort, signal, timeoutMs, onText })
        } finally {
          this.#release()
        }
      })
    rec.queue = task
    rec.busy = true
    task.finally(() => {
      if (rec.queue === task) rec.busy = false
    }).catch(() => {})
    return task
  }

  #args(rec, { model, effort }) {
    const args = ["-p", "-", "-C", rec.cwd, "--output-format", "stream-json"]
    if (rec.cliSessionId) args.push("--resume", rec.cliSessionId)
    const wantedModel = String(model || this.settings.model || "").trim()
    if (wantedModel && wantedModel !== DEFAULT_MODEL_ID) args.push("--model", wantedModel)
    const wantedEffort = String(effort || this.settings.effort || "").trim()
    if (wantedEffort) args.push("--effort", wantedEffort)
    const mode = cliPermissionMode(this.settings.permissionMode)
    if (mode) args.push("--permission-mode", mode)
    return args
  }

  #run(rec, { text, model, effort, signal, timeoutMs, onText }) {
    return new Promise((resolve, reject) => {
      if (!this.binary?.path) {
        reject(new AcpError("没有找到 doubao CLI。先安装 @bytedance/doubao-cli，或在插件选项里设置 binPath。", {
          code: "cli_not_found",
          status: 503,
        }))
        return
      }
      if (signal?.aborted) {
        resolve({ stopReason: "cancelled", text: "", sessionId: rec.cliSessionId })
        return
      }

      const args = this.#args(rec, { model, effort })
      const spec = spawnSpec(this.binary, args)
      let child
      try {
        child = spawn(spec.file, spec.args, {
          cwd: rec.cwd,
          env: process.env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          ...spec.options,
        })
      } catch (error) {
        reject(new AcpError(`无法启动 doubao CLI：${error.message}`, { code: "spawn_failed" }))
        return
      }
      this.children.add(child)

      let settled = false
      let emittedText = 0
      // 攒一份已产出的正文：超时/看门狗中止时用它做截断返回，别让半小时的活白干
      let accumulated = ""
      let sawDelta = false
      let resultEvent = null
      let stderrTail = ""
      let killedByUs = false
      // 看门狗用：最后一次收到任何 stdout 的时间，以及最后见到的事件名
      const startedAt = Date.now()
      let lastActivityAt = startedAt
      let lastEvent = ""
      let firstLineSeen = false
      // 三个看门狗句柄先占位，cleanup 里无条件清（clearTimeout(null) 是空操作）
      let firstTimer = null
      let idleWatch = null
      let progressTimer = null
      const describeProgress = () => {
        const secs = Math.round((Date.now() - startedAt) / 1000)
        return `已 ${secs}s · 最后事件 ${lastEvent || "无"} · 已输出 ${emittedText} 字`
      }
      const emit = (chunk) => {
        if (typeof chunk !== "string" || !chunk) return
        emittedText += chunk.length
        accumulated += chunk
        onText?.(chunk)
      }
      // 超出时长预算但已经吐了正文：把已有的当结果交出去，标成截断。
      // 抛错会让上游当失败重试，同一份活从头再跑一遍，等于白烧半小时。
      const partialResult = (reason) => {
        const secs = Math.round((Date.now() - startedAt) / 1000)
        this.log?.(
          `doubao -p ${reason}，已产出 ${accumulated.length} 字，按截断内容返回（未完成）`,
        )
        finish(resolve, {
          stopReason: "timeout",
          text: accumulated,
          sessionId: rec.cliSessionId,
          truncated: true,
          elapsedMs: Date.now() - startedAt,
          note: `本次执行 ${secs}s 到达时长上限，以下内容是已完成部分`,
        })
      }

      const cleanup = () => {
        settled = true
        clearTimeout(timer)
        clearTimeout(firstTimer)
        clearInterval(idleWatch)
        clearInterval(progressTimer)
        try { rl.close() } catch {}
        try { signal?.removeEventListener?.("abort", onAbort) } catch {}
        this.children.delete(child)
        this.#armIdle()
      }
      const finish = (fn, value) => {
        if (settled) return
        cleanup()
        fn(value)
      }
      const fail = (message, code) => finish(reject, new AcpError(message, { code }))

      const timer = setTimeout(() => {
        killedByUs = true
        try { child.kill("SIGTERM") } catch {}
        if (accumulated) return partialResult(`超时（${Math.round(timeoutMs / 1000)}s）`)
        fail(
          `doubao -p 超时（${Math.round(timeoutMs / 1000)}s，${describeProgress()}）`,
          "timeout",
        )
      }, timeoutMs)
      timer.unref?.()

      // 第一行输出都没等到：多半是共享后台服务卡住，早失败比等半小时好
      const firstMs = this.settings.cliFirstEventTimeoutMs ?? DEFAULT_CLI_FIRST_EVENT_TIMEOUT_MS
      if (firstMs > 0) {
        firstTimer = setTimeout(() => {
          if (firstLineSeen || settled) return
          killedByUs = true
          try { child.kill("SIGTERM") } catch {}
          fail(
            `doubao -p 启动后 ${Math.round(firstMs / 1000)}s 没有任何输出` +
              `（进程已起但既没有 init 也没有日志行，通常是共享后台服务异常：` +
              `可先 doubao --service-stop，再杀掉残留的 doubao --type=service 进程后重试）`,
            "timeout",
          )
        }, firstMs)
        firstTimer.unref?.()
      }

      // 静默看门狗：只要有行输出就当作还在干活，长时间一个字都没有才判卡死
      const idleMs = this.settings.cliIdleTimeoutMs ?? DEFAULT_CLI_IDLE_TIMEOUT_MS
      if (idleMs > 0) {
        idleWatch = setInterval(() => {
          if (settled) return
          const quiet = Date.now() - lastActivityAt
          if (quiet < idleMs) return
          killedByUs = true
          try { child.kill("SIGTERM") } catch {}
          if (accumulated) return partialResult(`连续 ${Math.round(quiet / 1000)}s 无输出，判定卡死`)
          fail(
            `doubao -p 连续 ${Math.round(quiet / 1000)}s 没有任何输出，判定卡死（${describeProgress()}）`,
            "timeout",
          )
        }, Math.min(5000, Math.max(1000, Math.round(idleMs / 4))))
        idleWatch.unref?.()
      }

      // 长任务看不见进度很难受：每 30 秒往日志里报一次最后事件
      progressTimer = setInterval(() => {
        if (settled) return
        this.log?.(`doubao -p 进行中 · ${describeProgress()}`)
      }, CLI_PROGRESS_LOG_MS)
      progressTimer.unref?.()

      const onAbort = () => {
        killedByUs = true
        try { child.kill("SIGTERM") } catch {}
        finish(resolve, { stopReason: "cancelled", text: "", sessionId: rec.cliSessionId })
      }
      signal?.addEventListener?.("abort", onAbort, { once: true })

      child.once("error", (error) => fail(`doubao -p 启动失败：${error.message}`, "spawn_failed"))
      child.stderr?.setEncoding?.("utf8")
      child.stderr?.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_MAX)
      })

      // 提示词走 stdin：`-p -` 表示「管道输入即完整提示词」
      try {
        child.stdin?.on("error", () => {})
        child.stdin?.end(text ?? "")
      } catch {
        // 写不进去会在 close 里以退出码形式体现
      }

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
      rl.on("line", (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        // 任何一行都算"还在动"：CLI 在跑长任务时会不停打 [cli-chat] 进度事件
        lastActivityAt = Date.now()
        firstLineSeen = true
        // `[cli-chat] {…}` 是 CLI 自己的进度日志，不参与解析，只用来判断活没活
        if (trimmed.startsWith("[cli-chat]")) {
          try {
            const meta = JSON.parse(trimmed.slice("[cli-chat]".length).trim())
            if (meta?.eventName) lastEvent = String(meta.eventName)
          } catch {}
          return
        }
        // `[cli-chat] {…}` 之类的日志行也打到 stdout，只看 JSON
        if (!trimmed.startsWith("{")) return
        let event
        try { event = JSON.parse(trimmed) } catch { return }
        if (event?.type) lastEvent = String(event.type)

        if (event.session_id && !rec.cliSessionId) rec.cliSessionId = event.session_id

        if (event.type === "stream_event") {
          const delta = event.event?.delta
          if (event.event?.type === "content_block_delta" && delta?.type === "text_delta" && typeof delta.text === "string") {
            sawDelta = true
            emit(delta.text)
          }
          return
        }
        if (event.type === "assistant") {
          // 没拿到流式增量时（例如只回了很短一段）用完整消息兜底，避免重复输出
          if (sawDelta) return
          for (const part of Array.isArray(event.message?.content) ? event.message.content : []) {
            if (part?.type === "text" && typeof part.text === "string" && part.text) {
              emit(part.text)
            }
          }
          return
        }
        if (event.type === "result") {
          resultEvent = event
        }
      })

      child.once("close", (code, sig) => {
        if (settled) return
        rec.lastUsed = Date.now()
        if (killedByUs) {
          finish(resolve, { stopReason: "cancelled", text: "", sessionId: rec.cliSessionId })
          return
        }
        if (!resultEvent) {
          const tail = stderrTail.trim().slice(-600)
          const login = /login_required|请先登录|未登录/i.test(`${stderrTail}\n${tail}`)
          fail(
            `doubao -p 没有返回结果（退出码 ${code ?? sig ?? "unknown"}）${tail ? `：${tail}` : ""}`,
            login ? "login_required" : "acp_exited",
          )
          return
        }
        const resultText = typeof resultEvent.result?.content === "string"
          ? resultEvent.result.content
          : typeof resultEvent.result === "string"
            ? resultEvent.result
            : ""
        if (resultEvent.is_error) {
          const message = resultText || resultEvent.subtype || "doubao -p 返回错误"
          finish(reject, new AcpError(String(message).slice(0, 800), { code: "acp_error" }))
          return
        }
        // 完全没有增量也没有文本时，把 result 里的成品补出去
        if (!sawDelta && emittedText === 0 && resultText) onText?.(resultText)
        finish(resolve, {
          stopReason: resultEvent.subtype === "max_tokens" ? "max_tokens" : "end_turn",
          text: resultText,
          sessionId: rec.cliSessionId,
        })
      })
    })
  }

  #armIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    const ms = this.settings.idleTimeoutMs
    if (!(ms > 0)) return
    this.idleTimer = setTimeout(() => {
      if ([...this.sessions.values()].some((s) => s.busy)) return this.#armIdle()
      // 会话记录要留着：`--resume` 靠它续上下文，只回收进程
      this.idleTimer = null
    }, ms)
    this.idleTimer.unref?.()
  }

  async dispose() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    for (const child of [...this.children]) {
      try { child.kill("SIGTERM") } catch {}
    }
    this.children.clear()
    this.sessions.clear()
    // 排着队的请求别让它们永远挂着
    for (const w of this.waiters.splice(0)) {
      w.signal?.removeEventListener?.("abort", w.onAbort)
      w.reject(Object.assign(new Error("disposed"), { code: "cancelled" }))
    }
    this.active = 0
  }
}

/** 这些 ACP 报错说明协议链路本身不可用，不是这一轮的临时抖动 */
const HARD_FAILURES = new Set(["acp_error", "acp_session"])
const SOFT_FAILURES = new Set(["acp_timeout", "acp_exited", "acp_closed", "spawn_failed"])

/** 判断一次 ACP 失败是否意味着「这条链路别用了」 */
export function shouldDegradeAcp(error, strikes = 1) {
  const code = String(error?.code ?? "")
  const message = String(error?.message ?? "")
  // 2.41.1 的 session/new 硬伤：{"code":-32603,"message":"\"invalid argument\""}
  if (/invalid argument/i.test(message) || /-32603/.test(message)) return true
  if (HARD_FAILURES.has(code)) return true
  if (SOFT_FAILURES.has(code) && strikes >= 2) return true
  return false
}

/**
 * 先走 ACP，遇到上面那些硬伤就整体切到 `doubao -p`，并发给用户一句
 * 可读的日志。切换是黏性的：CLI 侧的缺陷不会在下一轮自愈，反复试
 * ACP 只会让每次对话都多等一个 30 秒超时。
 */
export class HybridPool {
  constructor({ binary, settings = {}, log } = {}) {
    this.settings = settings
    this.log = log
    this.acp = new DoubaoAcpPool({ binary, settings, log })
    this.cli = new DoubaoCliPool({ binary, settings, log })
    this.useCli = false
    this.strikes = 0
  }

  get binary() {
    return this.acp.binary
  }

  set binary(value) {
    this.acp.binary = value
    this.cli.binary = value
  }

  get sessions() {
    return this.useCli ? this.cli.sessions : this.acp.sessions
  }

  get conn() {
    return this.useCli ? this.cli.conn : this.acp.conn
  }

  get transport() {
    return this.useCli ? "cli" : "acp"
  }

  async ensure() {
    return this.useCli ? this.cli.ensure() : this.acp.ensure()
  }

  async openSession(key, cwd) {
    return this.useCli ? this.cli.openSession(key, cwd) : this.acp.openSession(key, cwd)
  }

  async closeSession(key) {
    return this.useCli ? this.cli.closeSession(key) : this.acp.closeSession(key)
  }

  async prompt(key, options = {}) {
    if (this.useCli) return this.cli.prompt(key, options)
    try {
      const result = await this.acp.prompt(key, options)
      // 一次成功就说明链路是好的，软失败计数归零
      this.strikes = 0
      return result
    } catch (error) {
      this.strikes += 1
      if (!shouldDegradeAcp(error, this.strikes)) throw error
      this.useCli = true
      this.log?.(
        `doubao ACP 不可用（${error?.message ?? error}），已切到 doubao -p 非交互通道；ACP 恢复前都会走这条链路。`,
        "warning",
      )
      // ACP 的会话 ID 在这条链路上没有意义，清掉避免 fullContext 误判成「已有上下文」
      this.acp.sessions.clear()
      // 首轮的 prompt 里带了完整上下文，直接重发即可
      return this.cli.prompt(key, options)
    }
  }

  async dispose() {
    this.useCli = false
    this.strikes = 0
    await Promise.allSettled([
      this.acp.dispose().catch(() => {}),
      this.cli.dispose().catch(() => {}),
    ])
  }
}
