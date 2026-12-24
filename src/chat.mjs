// 把 OpenAI Responses / Chat Completions 请求翻译成一次 doubao ACP prompt，
// 并把 `session/update` 的文本增量翻译回对应协议的 SSE。
//
// 这不是逐 token 的模型反代：豆包 CLI 是一个完整的 agent，它会用自己的
// 工具在 cwd 里读文件、跑命令。插件只负责：
//   用户消息 → session/prompt → agent_message_chunk → SSE
//
// 因此外层 agent 看到的是「一个会自己动手的模型」：模型返回纯文本，但文件
// 操作已经在豆包 CLI 那边完成。

import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  DEFAULT_MODEL_ID,
} from "./constants.mjs"
import {
  buildPrompt,
  chatChunk,
  estimateInputTokens,
  estimateTokensFromText,
  lastUserText,
  normalizeMessages,
  resolveEffort,
  sseData,
} from "./pure.mjs"
import { LoginRequiredError } from "./cli.mjs"

const MAX_BODY = 8 * 1024 * 1024

function jsonError(status, message, code = "upstream_error", headers = {}) {
  return new Response(JSON.stringify({ error: { message, type: "upstream_error", code, status } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

function decodeWorkDir(headers) {
  const raw = headers.get("x-magpie-work-dir") || ""
  if (!raw) return ""
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function conversationKey(headers, body, cwd) {
  const direct = headers.get("x-doubao-conversation") ||
    headers.get("x-magpie-conversation") ||
    headers.get("x-magpie-session") ||
    ""
  if (direct) return direct.slice(0, 200)
  const messages = normalizeMessages(body)
  const seed = `${cwd}\n${body?.model ?? ""}\n${lastUserText(messages)}\n${messages.length}`
  return `anon-${crypto.createHash("sha256").update(seed).digest("hex").slice(0, 16)}`
}

function chooseCwd(requested, fallback) {
  for (const candidate of [requested, fallback]) {
    if (!candidate || typeof candidate !== "string") continue
    try {
      const st = fs.statSync(candidate)
      if (st.isDirectory()) return candidate
    } catch {
      // 下一个
    }
  }
  return os.homedir()
}

/**
 * @param {object} deps
 * @param {() => Promise<object|undefined>} deps.getAuth
 * @param {import("./acp.mjs").DoubaoAcpPool} deps.pool
 * @param {object} deps.settings
 * @param {(msg:string, level?:string)=>void} deps.log
 */
export function createFetch({ getAuth, pool, settings = {}, log } = {}) {
  return async function doubaoFetch(input, init = {}) {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input?.url || ""
    const method = String(init.method || input?.method || "POST").toUpperCase()

    if (method !== "POST") {
      return jsonError(405, "只支持 POST /responses 或 /chat/completions", "method_not_allowed")
    }
    const isResponses = /\/responses(?:$|[/?#])/i.test(url)
    if (!isResponses && !/\/chat\/completions(?:$|[/?#])/i.test(url)) {
      return jsonError(404, `不支持的端点：${url}`, "not_found")
    }

    const auth = await getAuth()
    if (!auth) {
      return jsonError(401, "豆包 CLI 未登录：请先在终端运行 `doubao login`", "sign_in_required", {
        "x-magpie-sign-in": "expired",
      })
    }

    let raw = ""
    try {
      if (typeof init.body === "string") raw = init.body
      else if (init.body != null) raw = new TextDecoder().decode(init.body)
      else if (typeof input?.text === "function") raw = await input.text()
    } catch (error) {
      return jsonError(400, `读取请求体失败：${error.message}`, "invalid_request")
    }
    if (Buffer.byteLength(raw, "utf8") > MAX_BODY) {
      return jsonError(413, "请求体超过 8 MiB", "request_too_large")
    }
    let body
    try {
      body = JSON.parse(raw)
    } catch {
      return jsonError(400, "请求体不是合法 JSON", "invalid_request")
    }

    const headers = new Headers(init.headers || input?.headers || {})
    const messages = normalizeMessages(body)
    if (!messages.length) return jsonError(400, "messages 为空", "invalid_request")

    const cwd = chooseCwd(decodeWorkDir(headers), settings.cwd)
    const conversation = conversationKey(headers, body, cwd)
    const model = String(body.model ?? "").replace(/^.*\//, "") || DEFAULT_MODEL_ID
    // 强度可能来自请求体（OpenAI/Responses 的 reasoning_effort）或 magpie
    // 的 X-Magpie-Effort 头：网关转发插件请求时把用户选的档位放在那里。
    const effort = resolveEffort({ body, headers, settings })

    // 第一次见这个 conversation（或工作目录变了、session 要重建）时带上完整
    // 上下文；之后的轮次 ACP session 自己有记忆。
    const existing = pool.sessions.get(conversation)
    const fullContext = !existing || existing.cwd !== cwd || existing.closed || pool.conn?.closed === true
    const prompt = buildPrompt(messages, {
      fullContext,
      maxChars: settings.maxPromptChars ?? 240_000,
    })
    if (!prompt.trim()) return jsonError(400, "最后一条用户消息为空", "invalid_request")

    const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`
    const created = Math.floor(Date.now() / 1000)
    const requestedModel = String(body.model ?? model)
    const stream = body.stream === true
    const promptTokens = estimateInputTokens(body)

    if (isResponses) {
      return handleResponses({
        body, messages, prompt, cwd, conversation, model, requestedModel: String(body.model ?? model),
        effort, stream, promptTokens, init, input, settings, pool, log,
      })
    }

    if (!stream) {
      try {
        let text = ""
        const result = await pool.prompt(conversation, {
          cwd,
          model,
          effort,
          text: prompt,
          signal: init.signal || input?.signal,
          onText: (chunk) => { text += chunk },
        })
        return Response.json({
          id,
          object: "chat.completion",
          created,
          model: requestedModel,
          choices: [{
            index: 0,
            message: { role: "assistant", content: text },
            finish_reason: result?.stopReason === "max_tokens" || result?.stopReason === "timeout" ? "length" : "stop",
          }],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: estimateTokensFromText(text),
            total_tokens: promptTokens + estimateTokensFromText(text),
          },
        })
      } catch (error) {
        return errorResponse(error)
      }
    }

    const encoder = new TextEncoder()
    const abort = new AbortController()
    const signal = init.signal ? AbortSignal.any([init.signal, abort.signal]) : abort.signal

    const responseStream = new ReadableStream({
      start(controller) {
        let closed = false
        const emit = (obj) => {
          if (closed) return
          try { controller.enqueue(encoder.encode(sseData(obj))) } catch { closed = true }
        }
        const finish = () => {
          if (closed) return
          try { controller.enqueue(encoder.encode("data: [DONE]\n\n")) } catch {}
          closed = true
          try { controller.close() } catch {}
        }
        const fail = (error) => {
          if (closed) return
          const payload = errorPayload(error)
          emit({ error: payload })
          finish()
        }
        const ping = setInterval(() => {
          if (closed) return
          try { controller.enqueue(encoder.encode(": keepalive\n\n")) } catch {}
        }, 5_000)
        ping.unref?.()

        emit(chatChunk({ id, created, model: requestedModel, delta: { role: "assistant", content: "" } }))

        pool.prompt(conversation, {
          cwd,
          model,
          effort,
          text: prompt,
          signal,
          onText: (chunk) => {
            emit(chatChunk({ id, created, model: requestedModel, delta: { content: chunk } }))
          },
        }).then((result) => {
          // timeout = 到了时长上限，按截断返回，让上层知道这不是完整答案
          const finishReason = result?.stopReason === "max_tokens" || result?.stopReason === "timeout" ? "length"
            : result?.stopReason === "cancelled" ? "stop"
              : "stop"
          emit(chatChunk({
            id,
            created,
            model: requestedModel,
            delta: {},
            finishReason,
          }))
          finish()
        }).catch(fail).finally(() => clearInterval(ping))

        // 客户端断开：取消 ACP turn
        signal.addEventListener?.("abort", () => {
          try { abort.abort() } catch {}
          clearInterval(ping)
          if (!closed) {
            closed = true
            try { controller.close() } catch {}
          }
        }, { once: true })
      },
      cancel() {
        abort.abort()
      },
    })

    return new Response(responseStream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      },
    })
  }
}


// ---- Responses API ---------------------------------------------------------

function responseUsage(promptTokens, text) {
  const output = estimateTokensFromText(text)
  return {
    input_tokens: promptTokens,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: promptTokens + output,
  }
}

function responseObject({ id, created, model, status, text, promptTokens, messageId }) {
  const output = status === "completed"
    ? [{
        id: messageId || `msg_${id.slice(-24)}`,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }],
      }]
    : []
  return {
    id,
    object: "response",
    created_at: created,
    status,
    model,
    output,
    error: null,
    incomplete_details: null,
    parallel_tool_calls: false,
    tool_choice: "auto",
    tools: [],
    usage: status === "completed" ? responseUsage(promptTokens, text) : null,
  }
}

function responsesEvent(type, payload) {
  return `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`
}

async function handleResponses({
  body, prompt, cwd, conversation, model, requestedModel, effort, stream, promptTokens, init, input, pool,
}) {
  const id = `resp_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`
  const created = Math.floor(Date.now() / 1000)
  const messageId = `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`

  if (!stream) {
    try {
      let text = ""
      const result = await pool.prompt(conversation, {
        cwd,
        model,
        effort,
        text: prompt,
        signal: init.signal || input?.signal,
        onText: (chunk) => { text += chunk },
      })
      return Response.json(responseObject({
        id, created, model: requestedModel,
        status: "completed",
        text,
        promptTokens,
      }))
    } catch (error) {
      return errorResponse(error)
    }
  }

  const encoder = new TextEncoder()
  const abort = new AbortController()
  const signal = init.signal ? AbortSignal.any([init.signal, abort.signal]) : abort.signal
  const streamResponse = new ReadableStream({
    start(controller) {
      let closed = false
      let text = ""
      const emit = (type, payload) => {
        if (closed) return
        try { controller.enqueue(encoder.encode(responsesEvent(type, payload))) } catch { closed = true }
      }
      const finish = () => {
        if (closed) return
        closed = true
        try { controller.close() } catch {}
      }
      const fail = (error) => {
        if (closed) return
        const payload = errorPayload(error)
        emit("response.failed", {
          type: "response.failed",
          response: {
            id,
            object: "response",
            created_at: created,
            status: "failed",
            model: requestedModel,
            output: [],
            error: { code: payload.code, message: payload.message },
            usage: null,
          },
        })
        finish()
      }
      const ping = setInterval(() => {
        if (closed) return
        try { controller.enqueue(encoder.encode(": keepalive\n\n")) } catch {}
      }, 5_000)
      ping.unref?.()

      const inProgress = responseObject({ id, created, model: requestedModel, status: "in_progress", text: "", promptTokens })
      emit("response.created", { type: "response.created", response: inProgress })
      emit("response.in_progress", { type: "response.in_progress", response: inProgress })
      emit("response.output_item.added", {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: messageId, type: "message", status: "in_progress", role: "assistant", content: [] },
      })
      emit("response.content_part.added", {
        type: "response.content_part.added",
        item_id: messageId,
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      })

      pool.prompt(conversation, {
        cwd,
        model,
        effort,
        text: prompt,
        signal,
        onText: (chunk) => {
          if (!chunk) return
          text += chunk
          emit("response.output_text.delta", {
            type: "response.output_text.delta",
            item_id: messageId,
            output_index: 0,
            content_index: 0,
            delta: chunk,
            logprobs: [],
          })
        },
      }).then(() => {
        emit("response.output_text.done", {
          type: "response.output_text.done",
          item_id: messageId,
          output_index: 0,
          content_index: 0,
          text,
          logprobs: [],
        })
        emit("response.content_part.done", {
          type: "response.content_part.done",
          item_id: messageId,
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text, annotations: [] },
        })
        emit("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            id: messageId,
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text, annotations: [] }],
          },
        })
        emit("response.completed", {
          type: "response.completed",
          response: responseObject({ id, created, model: requestedModel, status: "completed", text, promptTokens, messageId }),
        })
        finish()
      }).catch(fail).finally(() => clearInterval(ping))

      signal.addEventListener?.("abort", () => {
        try { abort.abort() } catch {}
        clearInterval(ping)
        if (!closed) {
          closed = true
          try { controller.close() } catch {}
        }
      }, { once: true })
    },
    cancel() {
      abort.abort()
    },
  })

  return new Response(streamResponse, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  })
}

function errorPayload(error) {
  if (error instanceof LoginRequiredError || error?.code === "login_required") {
    return { message: error.message || "豆包 CLI 未登录", type: "upstream_error", code: "sign_in_required" }
  }
  return {
    message: error?.message || String(error),
    type: "upstream_error",
    code: error?.code || "upstream_error",
  }
}

function errorResponse(error) {
  const payload = errorPayload(error)
  const status = error instanceof LoginRequiredError || error?.code === "login_required" ? 401 : (error?.status || 502)
  return jsonError(status, payload.message, payload.code, status === 401 ? { "x-magpie-sign-in": "expired" } : {})
}

/** 给 count_tokens 端点用 */
export function countTokensResponse(body) {
  return Response.json({ input_tokens: estimateInputTokens(body) })
}

/** chat.headers hook：把 magpie 的 session id 变成 ACP 会话键 */
export function chatHeaders(input, output) {
  if (input?.sessionID) output.headers["x-doubao-conversation"] = String(input.sessionID).slice(0, 200)
}
