#!/usr/bin/env node
// 测试用的假 doubao CLI：实现插件用到的 ACP 子集。
// 用法：MOCK_DOUBAO_LOGGED_IN=1 node tests/mock-doubao.mjs acp serve
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const argv = process.argv.slice(2)

function out(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

function modelList() {
  return {
    ok: true,
    result: {
      type: "model_list",
      models: [
        { id: "mock-flash", name: "Mock Flash", is_default: true, efforts: ["low", "medium", "high"], default_effort: "medium" },
        { id: "mock-pro", name: "Mock Pro", is_default: false, efforts: ["low", "high"], default_effort: "high" },
      ],
    },
  }
}

if (argv[0] === "--version" || argv[0] === "-v") {
  console.log("doubao 9.9.9-mock")
  process.exit(0)
}

if (argv[0] === "model" && argv[1] === "list") {
  if (process.env.MOCK_DOUBAO_LOGGED_IN === "1") {
    console.log(JSON.stringify(modelList()))
    process.exit(0)
  }
  console.error("login_required: 当前未登录，请运行 `doubao login` 登录")
  process.exit(4)
}

if (argv[0] === "auth" && argv[1] === "status") {
  if (process.env.MOCK_DOUBAO_LOGGED_IN === "1") {
    console.log("已登录：mock-user")
    process.exit(0)
  }
  console.error("login_required: 当前未登录，请运行 `doubao login` 登录")
  process.exit(4)
}

if (argv[0] === "login") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-doubao-qr-"))
  const qr = path.join(dir, "qrcode.png")
  // 1x1 PNG
  fs.writeFileSync(qr, Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5f0000000049454e44ae426082", "hex"))
  console.log(`QR_IMAGE=${qr}`)
  console.log("请使用豆包移动端扫码并在手机上确认；按 Ctrl+C 可取消")
  setInterval(() => {}, 1000)
  await new Promise(() => {})
}

if (argv[0] === "acp" && argv[1] === "serve") {
  const sessions = new Map()
  let nextSession = 1
  let buffer = ""
  let pendingPermission = new Map()
  let nextPermissionId = 9000

  const configOptions = [
    {
      id: "model", type: "select", category: "model", name: "Model", currentValue: "mock-flash",
      options: [
        { value: "mock-flash", name: "Mock Flash" },
        { value: "mock-pro", name: "Mock Pro" },
      ],
    },
    {
      id: "effort", type: "select", category: "thought_level", name: "Reasoning effort", currentValue: "medium",
      options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }],
    },
  ]

  const handle = (msg) => {
    if (msg.method === "initialize") {
      out({
        jsonrpc: "2.0", id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "doubao", version: "9.9.9-mock" },
          agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} }, promptCapabilities: {}, mcpCapabilities: {} },
          authMethods: [],
        },
      })
      return
    }
    if (msg.method === "session/new") {
      const sessionId = `mock-session-${nextSession++}`
      sessions.set(sessionId, { cwd: msg.params?.cwd || "" })
      out({
        jsonrpc: "2.0", id: msg.id,
        result: {
          sessionId,
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
          configOptions,
          models: { currentModelId: "mock-flash", availableModels: [{ modelId: "mock-flash", name: "Mock Flash" }] },
          _meta: { cwd: msg.params?.cwd || "" },
        },
      })
      return
    }
    if (msg.method === "session/set_config_option") {
      // 记住设了什么，session/prompt 的回复里带出来，测试才能断言
      const rec = sessions.get(msg.params?.sessionId)
      if (rec) {
        rec.config ??= {}
        rec.config[msg.params?.configId] = msg.params?.value
      }
      out({ jsonrpc: "2.0", id: msg.id, result: { configOptions } })
      return
    }
    if (msg.method === "session/close") {
      sessions.delete(msg.params?.sessionId)
      out({ jsonrpc: "2.0", id: msg.id, result: {} })
      return
    }
    if (msg.method === "session/prompt") {
      const sessionId = msg.params?.sessionId
      const text = (msg.params?.prompt || []).map((p) => p.text || "").join("\n")
      const respond = async () => {
        if (text.includes("permission-test")) {
          const id = ++nextPermissionId
          const responsePromise = new Promise((resolve) => pendingPermission.set(id, resolve))
          out({
            jsonrpc: "2.0", id,
            method: "session/request_permission",
            params: {
              sessionId,
              toolCall: {
                toolCallId: "tool-1",
                title: "Edit README.md",
                kind: "edit",
                locations: [{ path: path.join(sessions.get(sessionId)?.cwd || os.homedir(), "README.md") }],
              },
              options: [
                { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
                { optionId: "reject_once", kind: "reject_once", name: "Reject" },
              ],
            },
          })
          const decision = await responsePromise
          if (decision?.result?.outcome?.optionId === "allow_once") {
            out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "权限已允许。" } } } })
          } else {
            out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "权限被拒绝。" } } } })
          }
        }
        const applied = sessions.get(sessionId)?.config ?? {}
        const said = `effort=${applied.effort ?? ""} model=${applied.model ?? ""}`
        for (const piece of ["你好，", "这是 ACP 测试。", said]) {
          out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: piece } } } })
        }
        out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })
      }
      respond()
      return
    }
    if (msg.method === "session/cancel") {
      out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } })
      return
    }
    // 未知请求
    out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `mock: unsupported ${msg.method}` } })
  }

  const onLine = (line) => {
    if (!line.trim()) return
    let msg
    try { msg = JSON.parse(line) } catch { return }
    // 这是客户端对 session/request_permission 的响应
    if (msg.id !== undefined && msg.method === undefined && pendingPermission.has(msg.id)) {
      const resolve = pendingPermission.get(msg.id)
      pendingPermission.delete(msg.id)
      resolve(msg)
      return
    }
    if (msg.method) handle(msg)
  }

  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk) => {
    buffer += chunk
    let nl
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl)
      buffer = buffer.slice(nl + 1)
      onLine(line)
    }
  })
  process.stdin.on("end", () => process.exit(0))
  // keep alive
  setInterval(() => {}, 1000)
  await new Promise(() => {})
}

console.error(`mock doubao: unsupported args ${JSON.stringify(argv)}`)
process.exit(2)
