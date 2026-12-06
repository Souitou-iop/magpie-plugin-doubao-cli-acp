import test from "node:test"
import assert from "node:assert/strict"
import {
  buildPrompt,
  contentText,
  estimateInputTokens,
  isPathInside,
  modelsMap,
  normalizeMessages,
  parseAuthStatus,
  parseModelList,
  permissionChoice,
  resolveEffort,
  staticModels,
} from "../src/pure.mjs"

test("parseModelList 读 2.39.2 的 JSON 形状", () => {
  const models = parseModelList({
    ok: true,
    result: {
      type: "model_list",
      models: [
        { id: "doubao-seed-1.6", name: "Doubao Seed 1.6", is_default: true, efforts: ["low", "high"], default_effort: "low" },
        { id: "doubao-pro", name: "Doubao Pro", is_default: false, efforts: [] },
      ],
    },
  })
  assert.deepEqual(models.map((m) => m.id), ["doubao-seed-1.6", "doubao-pro"])
  assert.equal(models[0].isDefault, true)
  assert.deepEqual(models[0].efforts, ["low", "high"])
  assert.equal(models[0].defaultEffort, "low")
})

test("parseModelList 去重并兼容数组与 text 兜底", () => {
  const models = parseModelList([
    { modelId: "a", name: "A" },
    { modelId: "a", name: "A2" },
    { modelId: "b", name: "B" },
  ])
  assert.equal(models.length, 2)
  assert.equal(models[0].id, "a")
  assert.equal(models[1].id, "b")
})

test("parseAuthStatus 识别未登录和已登录", () => {
  assert.equal(parseAuthStatus({ code: 4, stderr: "login_required: 当前未登录" }).loggedIn, false)
  const ok = parseAuthStatus({ code: 0, stdout: "已登录：mock-user" })
  assert.equal(ok.loggedIn, true)
  assert.equal(ok.accountId, "mock-user")
})

test("contentText 支持字符串和 parts", () => {
  assert.equal(contentText("hello"), "hello")
  assert.equal(contentText([{ type: "text", text: "a" }, { type: "input_text", text: "b" }]), "a\nb")
  assert.match(contentText([{ type: "image_url", image_url: { url: "x" } }]), /图片/)
})

test("normalizeMessages 支持 Chat 与 Responses 两种输入", () => {
  const chat = normalizeMessages({
    messages: [
      { role: "system", content: "s" },
      { role: "user", content: [{ type: "text", text: "u" }] },
    ],
  })
  assert.deepEqual(chat, [{ role: "system", text: "s" }, { role: "user", text: "u" }])

  const responses = normalizeMessages({ instructions: "inst", input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }] })
  assert.deepEqual(responses, [{ role: "system", text: "inst" }, { role: "user", text: "hi" }])
})

test("buildPrompt 首轮带上下文、后续只带最后 user", () => {
  const messages = [
    { role: "system", text: "你是助手" },
    { role: "user", text: "第一轮" },
    { role: "assistant", text: "第一轮回答" },
    { role: "user", text: "第二轮" },
  ]
  const first = buildPrompt(messages, { fullContext: true })
  assert.match(first, /系统说明/)
  assert.match(first, /第一轮/)
  assert.match(first, /当前请求/)
  assert.match(first, /第二轮/)
  const later = buildPrompt(messages, { fullContext: false })
  assert.equal(later, "第二轮")
})

test("modelsMap 为空时回退 staticModels", () => {
  const fallback = staticModels()
  assert.ok(Object.keys(fallback).length > 0)
  assert.ok(modelsMap([]).auto)
})

test("permissionChoice：workspace 只放行 cwd 内的 edit", () => {
  const params = (kind, p) => ({
    toolCall: { kind, locations: p ? [{ path: p }] : [] },
    options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }],
  })
  const cwd = "/tmp/project"
  assert.equal(permissionChoice(params("read", "/etc/passwd"), { cwd }), "allow_once")
  assert.equal(permissionChoice(params("edit", "/tmp/project/a.txt"), { cwd }), "allow_once")
  assert.equal(permissionChoice(params("edit", "/tmp/other/a.txt"), { cwd }), "reject_once")
  assert.equal(permissionChoice(params("delete", "/tmp/project/a.txt"), { cwd }), "reject_once")
  assert.equal(permissionChoice(params("delete", "/tmp/project/a.txt"), { cwd, allowDelete: true }), "allow_once")
  assert.equal(permissionChoice(params("edit", "/tmp/project/a.txt"), { cwd, autoApprove: "all" }), "allow_once")
})

test("isPathInside 处理前缀和父目录", () => {
  assert.equal(isPathInside("/tmp/project", "/tmp/project/a"), true)
  assert.equal(isPathInside("/tmp/project", "/tmp/project"), true)
  assert.equal(isPathInside("/tmp/project", "/tmp/project2/a"), false)
  assert.equal(isPathInside("/tmp/project", "/tmp/project/../x"), false)
})

test("estimateInputTokens 非零", () => {
  const n = estimateInputTokens({ messages: [{ role: "user", content: "hello world" }] })
  assert.ok(n > 0)
})

test("modelsMap 把 CLI 的 efforts 变成 magpie 的可选强度", () => {
  const models = modelsMap(parseModelList({
    ok: true,
    result: {
      models: [
        { id: "auto", name: "Auto", is_default: true, efforts: ["low", "medium", "high"] },
        { id: "plain", name: "Plain", efforts: [] },
      ],
    },
  }))
  // magpie 只认 variants 的键名，值由它自己写成 reasoning_effort
  assert.deepEqual(Object.keys(models.auto.variants), ["low", "medium", "high"])
  assert.equal(models.auto.capabilities.reasoning, true)
  // 没有档位的模型不装作有
  assert.equal(models.plain.variants, undefined)
  assert.equal(models.plain.capabilities.reasoning, false)
  // 兜底模型也有档位，登录前就能选
  assert.deepEqual(Object.keys(staticModels().auto.variants), ["low", "medium", "high"])
})

test("resolveEffort 取请求体、magpie 头和默认值", () => {
  const headers = (v) => new Headers(v ? { "x-magpie-effort": v } : {})
  assert.equal(resolveEffort({ body: { reasoning_effort: "high" }, headers: headers("low") }), "high")
  assert.equal(resolveEffort({ body: { reasoning: { effort: "max" } }, headers: headers() }), "max")
  assert.equal(resolveEffort({ body: {}, headers: headers("xhigh") }), "xhigh")
  assert.equal(resolveEffort({ body: {}, headers: headers(), settings: { effort: "medium" } }), "medium")
  assert.equal(resolveEffort({ body: { reasoning_effort: "minimal" } }), "low")
  assert.equal(resolveEffort({ body: { reasoning_effort: "none" } }), "")
  assert.equal(resolveEffort({ body: { reasoning_effort: "ultra" } }), "")
  assert.equal(resolveEffort({}), "")
})
