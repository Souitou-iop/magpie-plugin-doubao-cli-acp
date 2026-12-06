import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { DoubaoAcpPlugin } from "../index.mjs"
import { checkAuth, findDoubaoBinary, listModels, waitForAuth } from "../src/cli.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const MOCK = path.join(here, "mock-doubao.mjs")

// 额度凭据默认落在 magpie 配置目录；测试用一个临时目录，绝不碰真实账号
process.env.MAGPIE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-doubao-cfg-"))

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "magpie-doubao-test-"))
}

function fakeCtx() {
  const logs = []
  return { logs, client: { app: { log: (entry) => logs.push(entry) } } }
}

async function readAll(res) {
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  return text
}

test("CLI 模块能从 mock 读取登录状态与模型", async () => {
  process.env.MOCK_DOUBAO_LOGGED_IN = "1"
  const target = findDoubaoBinary({ explicit: MOCK })
  assert.ok(target)
  const status = await checkAuth(target, { env: process.env })
  assert.equal(status.loggedIn, true)
  const models = await listModels(target, { env: process.env })
  assert.deepEqual(models.map((m) => m.id), ["mock-flash", "mock-pro"])
})

test("waitForAuth 轮询到登录后返回账号", async () => {
  process.env.MOCK_DOUBAO_LOGGED_IN = "1"
  const target = findDoubaoBinary({ explicit: MOCK })
  const status = await waitForAuth(target, { timeoutMs: 2000, intervalMs: 50 })
  assert.equal(status.loggedIn, true)
})

test("provider.models 从 CLI 模型目录生成 magpie 模型", async () => {
  process.env.MOCK_DOUBAO_LOGGED_IN = "1"
  const ctx = fakeCtx()
  const plugin = await DoubaoAcpPlugin(ctx, { binPath: MOCK })
  const models = await plugin.provider.models({ models: {} }, { auth: { access: "x" } })
  assert.ok(models["mock-flash"])
  assert.ok(models["mock-pro"])
  assert.equal(models["mock-flash"].capabilities.toolcall, false)
})

test("loader.fetch 流式走 ACP 并返回 SSE", async () => {
  process.env.MOCK_DOUBAO_LOGGED_IN = "1"
  const wd = tmpDir()
  const ctx = fakeCtx()
  const plugin = await DoubaoAcpPlugin(ctx, { binPath: MOCK, idleTimeoutMs: 200 })
  const loaded = await plugin.auth.loader(async () => ({ access: "x", uid: "mock" }))
  const res = await loaded.fetch(new Request("http://local/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-magpie-work-dir": encodeURIComponent(wd),
      "x-doubao-conversation": "conv-1",
    },
    body: JSON.stringify({
      model: "mock-flash",
      stream: true,
      messages: [{ role: "user", content: "你好" }],
    }),
  }))
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  const text = await readAll(res)
  assert.match(text, /你好/)
  assert.match(text, /这是 ACP 测试/)
  assert.match(text, /\[DONE\]/)
  await plugin.auth.loader // noop
})

test("loader.fetch 把 magpie 选的思考强度设进 ACP session", async () => {
  process.env.MOCK_DOUBAO_LOGGED_IN = "1"
  const wd = tmpDir()
  const ctx = fakeCtx()
  const plugin = await DoubaoAcpPlugin(ctx, { binPath: MOCK, idleTimeoutMs: 200 })
  const loaded = await plugin.auth.loader(async () => ({ access: "x", uid: "mock" }))
  const res = await loaded.fetch(new Request("http://local/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-magpie-work-dir": encodeURIComponent(wd),
      "x-doubao-conversation": "conv-effort",
      // magpie 的网关把用户选的档位放在这个头里
      "x-magpie-effort": "high",
    },
    body: JSON.stringify({
      model: "mock-pro",
      stream: true,
      messages: [{ role: "user", content: "你好" }],
    }),
  }))
  assert.equal(res.status, 200)
  const text = await readAll(res)
  assert.match(text, /effort=high/)
  assert.match(text, /model=mock-pro/)
})

test("loader.fetch 支持 Responses API 流式", async () => {
  process.env.MOCK_DOUBAO_LOGGED_IN = "1"
  const wd = tmpDir()
  const ctx = fakeCtx()
  const plugin = await DoubaoAcpPlugin(ctx, { binPath: MOCK, idleTimeoutMs: 200 })
  const loaded = await plugin.auth.loader(async () => ({ access: "x", uid: "mock" }))
  const res = await loaded.fetch(new Request("http://local/v1/responses", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-magpie-work-dir": encodeURIComponent(wd),
      "x-doubao-conversation": "conv-responses",
    },
    body: JSON.stringify({
      model: "mock-flash",
      stream: true,
      input: [{ role: "user", content: [{ type: "input_text", text: "你好" }] }],
    }),
  }))
  assert.equal(res.status, 200)
  const text = await readAll(res)
  assert.match(text, /response\.output_text\.delta/)
  assert.match(text, /这是 ACP 测试/)
  assert.match(text, /response\.completed/)
})

test("loader.fetch 非流式返回 chat.completion", async () => {
  process.env.MOCK_DOUBAO_LOGGED_IN = "1"
  const wd = tmpDir()
  const ctx = fakeCtx()
  const plugin = await DoubaoAcpPlugin(ctx, { binPath: MOCK, idleTimeoutMs: 200 })
  const loaded = await plugin.auth.loader(async () => ({ access: "x", uid: "mock" }))
  const res = await loaded.fetch(new Request("http://local/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-magpie-work-dir": encodeURIComponent(wd),
      "x-doubao-conversation": "conv-2",
    },
    body: JSON.stringify({
      model: "mock-flash",
      stream: false,
      messages: [{ role: "user", content: "你好" }],
    }),
  }))
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.object, "chat.completion")
  assert.match(json.choices[0].message.content, /这是 ACP 测试/)
})

test("auth.usage 没绑定网页 Cookie 时说明原因", async () => {
  process.env.MOCK_DOUBAO_LOGGED_IN = "1"
  const ctx = fakeCtx()
  const plugin = await DoubaoAcpPlugin(ctx, { binPath: MOCK, idleTimeoutMs: 200 })
  const usage = await plugin.auth.usage(async () => ({ access: "x", uid: "mock" }))
  assert.deepEqual(usage.windows, [])
  assert.match(usage.error, /网页 Cookie/)
})

test("auth.usage 没有登录时返回未登录", async () => {
  const ctx = fakeCtx()
  const plugin = await DoubaoAcpPlugin(ctx, { binPath: MOCK, idleTimeoutMs: 200 })
  const usage = await plugin.auth.usage(async () => undefined)
  assert.deepEqual(usage.windows, [])
  assert.match(usage.error, /未登录/)
})

test("登录向导只暴露两个入口，额度是一个下拉", async () => {
  const ctx = fakeCtx()
  const plugin = await DoubaoAcpPlugin(ctx, { binPath: MOCK, idleTimeoutMs: 200 })
  assert.deepEqual(plugin.auth.methods.map((m) => m.label), ["扫码登录豆包 CLI", "用终端里已登录的账号"])
  for (const method of plugin.auth.methods) {
    assert.equal(method.prompts.length, 1, "每个入口只问一次额度")
    const select = method.prompts[0]
    assert.equal(select.type, "select")
    assert.equal(select.key, "quota")
    assert.deepEqual(select.options.map((o) => o.value), ["browser", "paste", "none"])
  }
})

test("不绑定额度时直接完成登录", async () => {
  process.env.MOCK_DOUBAO_LOGGED_IN = "1"
  const ctx = fakeCtx()
  const plugin = await DoubaoAcpPlugin(ctx, { binPath: MOCK, idleTimeoutMs: 200 })
  const started = await plugin.auth.methods[1].authorize({ quota: "none" })
  assert.equal(started.method, "auto")
  const result = await started.callback()
  assert.equal(result.type, "success")
  assert.equal(result.metadata, undefined)
})

test("粘贴额度 Cookie 走 code 流程，空值明确报错", async () => {
  process.env.MOCK_DOUBAO_LOGGED_IN = "1"
  const ctx = fakeCtx()
  const plugin = await DoubaoAcpPlugin(ctx, { binPath: MOCK, idleTimeoutMs: 200 })
  const started = await plugin.auth.methods[1].authorize({ quota: "paste" })
  assert.equal(started.method, "code")
  assert.match(started.placeholder, /sessionid/)
  const failed = await started.callback("")
  assert.equal(failed.type, "failed")
  assert.match(failed.error, /没有收到网页 Cookie/)
})

test("session/request_permission 在 workspace 模式放行 cwd 内的 edit", async () => {
  process.env.MOCK_DOUBAO_LOGGED_IN = "1"
  const wd = tmpDir()
  const ctx = fakeCtx()
  const plugin = await DoubaoAcpPlugin(ctx, { binPath: MOCK, idleTimeoutMs: 200, autoApprove: "workspace" })
  const loaded = await plugin.auth.loader(async () => ({ access: "x", uid: "mock" }))
  const res = await loaded.fetch(new Request("http://local/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-magpie-work-dir": encodeURIComponent(wd),
      "x-doubao-conversation": "conv-3",
    },
    body: JSON.stringify({
      model: "mock-flash",
      stream: true,
      messages: [{ role: "user", content: "permission-test" }],
    }),
  }))
  const text = await readAll(res)
  assert.match(text, /权限已允许/)
})
