// 回退链路（`doubao -p`）与 ACP 自动降级的回归测试。
//
// 背景：doubao-cli 2.41.1 在部分机器的 `session/new` 恒定返回
// `-32603 "invalid argument"`，插件要能在这种情况下继续工作，
// 并且要把权限档映射成 CLI 认得的值。

import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { DoubaoCliPool, HybridPool, shouldDegradeAcp } from "../src/cli-pool.mjs"
import { createFetch } from "../src/chat.mjs"
import { cliPermissionMode } from "../src/pure.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const MOCK = path.join(here, "mock-doubao.mjs")
const BINARY = { path: MOCK, kind: "node-script" }

function tmpDir(prefix = "magpie-doubao-cli-pool-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function settings(overrides = {}) {
  return {
    permissionMode: "auto",
    model: "",
    effort: "",
    autoApprove: "workspace",
    allowDelete: false,
    idleTimeoutMs: 0,
    promptTimeoutMs: 20_000,
    // 默认关掉两级看门狗，单个用例按需开
    cliFirstEventTimeoutMs: 0,
    cliIdleTimeoutMs: 0,
    maxPromptChars: 240_000,
    ...overrides,
  }
}

function readArgv(file) {
  return fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line))
}

test("cliPermissionMode 把插件档位映射成 CLI 合法取值", () => {
  assert.equal(cliPermissionMode("default"), "ask_always")
  assert.equal(cliPermissionMode("auto"), "ask_risky")
  assert.equal(cliPermissionMode("bypass_permissions"), "always_allow")
  // 已经是 CLI 原生值时不改
  assert.equal(cliPermissionMode("always_allow"), "always_allow")
  assert.equal(cliPermissionMode(""), "")
  assert.equal(cliPermissionMode("nonsense"), "")
})

test("shouldDegradeAcp 只对链路级故障降级", () => {
  // 2.41.1 的硬伤
  assert.equal(shouldDegradeAcp({ code: "acp_error", message: '"invalid argument"' }), true)
  assert.equal(shouldDegradeAcp({ code: "acp_error", message: 'ACP -32603 "invalid argument"' }), true)
  assert.equal(shouldDegradeAcp({ code: "acp_session", message: "no sessionId" }), true)
  // 超时要连错两次才认定链路挂了，避免一次抖动就永久降级
  assert.equal(shouldDegradeAcp({ code: "acp_timeout", message: "超时" }, 1), false)
  assert.equal(shouldDegradeAcp({ code: "acp_timeout", message: "超时" }, 2), true)
  // 模型侧报错不该触发降级
  assert.equal(shouldDegradeAcp({ code: "upstream_error", message: "模型忙" }), false)
  assert.equal(shouldDegradeAcp({ code: "cancelled", message: "已取消" }), false)
})

test("DoubaoCliPool 流式返回文本，并过滤 stdout 里的日志行", async () => {
  const cwd = tmpDir()
  const pool = new DoubaoCliPool({ binary: BINARY, settings: settings(), log: () => {} })
  const chunks = []
  const result = await pool.prompt("conv", {
    cwd,
    model: "auto",
    effort: "",
    text: "你好",
    onText: (chunk) => chunks.push(chunk),
  })
  await pool.dispose()

  assert.equal(result.stopReason, "end_turn")
  assert.equal(chunks.join(""), result.text)
  assert.match(result.text, /^首次。/)
  assert.match(result.text, /mode=ask_risky/) // auto → ask_risky
  assert.match(result.text, /prompt=你好/)
})

test("DoubaoCliPool 第二轮用 --resume 续接同一会话", async () => {
  const cwd = tmpDir()
  const argvFile = path.join(cwd, "argv.log")
  process.env.MOCK_DOUBAO_ARGV_FILE = argvFile
  try {
    const pool = new DoubaoCliPool({ binary: BINARY, settings: settings(), log: () => {} })
    const first = await pool.prompt("conv", { cwd, text: "第一轮", onText: () => {} })
    const second = await pool.prompt("conv", { cwd, text: "第二轮", onText: () => {} })
    await pool.dispose()

    const calls = readArgv(argvFile)
    assert.equal(calls.length, 2)
    // 提示词走 stdin，不塞 argv
    assert.deepEqual(calls[0].slice(0, 2), ["-p", "-"])
    assert.equal(calls[0].includes("--resume"), false)
    assert.equal(calls[1].includes("--resume"), true)
    assert.equal(calls[1][calls[1].indexOf("--resume") + 1], first.sessionId)
    assert.match(second.text, /^续接。/)
    // 同一个 session 复用
    assert.equal(second.sessionId, first.sessionId)
  } finally {
    delete process.env.MOCK_DOUBAO_ARGV_FILE
  }
})

test("DoubaoCliPool 把 is_error 的 result 转成 acp_error", async () => {
  const cwd = tmpDir()
  process.env.MOCK_DOUBAO_CLI_ERROR = "1"
  try {
    const pool = new DoubaoCliPool({ binary: BINARY, settings: settings(), log: () => {} })
    await assert.rejects(
      () => pool.prompt("conv", { cwd, text: "出错", onText: () => {} }),
      (error) => error.code === "acp_error" && /模型侧报错/.test(error.message),
    )
    await pool.dispose()
  } finally {
    delete process.env.MOCK_DOUBAO_CLI_ERROR
  }
})

test("HybridPool 在 ACP session/new 报 invalid argument 时切到 CLI 通道", async () => {
  const cwd = tmpDir()
  process.env.MOCK_DOUBAO_ACP_BROKEN = "1"
  try {
    const logs = []
    const pool = new HybridPool({
      binary: BINARY,
      settings: settings(),
      log: (message) => logs.push(message),
    })
    assert.equal(pool.transport, "acp")
    const chunks = []
    const result = await pool.prompt("conv", { cwd, text: "还能用吗", onText: (c) => chunks.push(c) })
    assert.equal(pool.transport, "cli")
    assert.equal(result.stopReason, "end_turn")
    assert.match(chunks.join(""), /首次。/)
    // 连上 ACP 会先记一条「已连接」，降级是随后那条
    const degradeLogs = logs.filter((line) => /doubao ACP 不可用/.test(line))
    assert.equal(degradeLogs.length, 1)
    assert.equal(logs.at(-1), degradeLogs[0])

    // 之后的请求直接走 CLI，不再反复踩 ACP
    const again = []
    await pool.prompt("conv", { cwd, text: "第二轮", onText: (c) => again.push(c) })
    assert.match(again.join(""), /^续接。/)
    // 降级之后不再重复刷同样的告警
    assert.equal(logs.filter((line) => /doubao ACP 不可用/.test(line)).length, 1)
    await pool.dispose()
    // dispose 后回到初始状态，下一轮重新尝试 ACP
    assert.equal(pool.transport, "acp")
  } finally {
    delete process.env.MOCK_DOUBAO_ACP_BROKEN
  }
})

test("降级后整条 Responses 链路仍能出文本", async () => {
  const cwd = tmpDir()
  process.env.MOCK_DOUBAO_ACP_BROKEN = "1"
  try {
    const pool = new HybridPool({ binary: BINARY, settings: settings({ cwd }), log: () => {} })
    const fetch = createFetch({
      getAuth: async () => ({ type: "success", accountId: "mock" }),
      pool,
      settings: settings({ cwd }),
      log: () => {},
    })
    const res = await fetch("https://doubao-cli.invalid/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "x-magpie-work-dir": encodeURIComponent(cwd) },
      body: JSON.stringify({
        model: "auto",
        stream: false,
        input: [{ role: "user", content: [{ type: "input_text", text: "你好" }] }],
      }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.object, "response")
    assert.equal(body.status, "completed")
    assert.match(body.output[0].content[0].text, /首次。/)
    await pool.dispose()
  } finally {
    delete process.env.MOCK_DOUBAO_ACP_BROKEN
  }
})

test("DoubaoCliPool 等不到第一行输出就快速失败，不等满总超时", async () => {
  const cwd = tmpDir()
  process.env.MOCK_DOUBAO_CLI_SILENT_MS = "8000"
  try {
    const pool = new DoubaoCliPool({
      binary: BINARY,
      settings: settings({ cliFirstEventTimeoutMs: 400 }),
      log: () => {},
    })
    const t0 = Date.now()
    await assert.rejects(
      () => pool.prompt("conv", { cwd, text: "你好", onText: () => {} }),
      (error) => {
        assert.equal(error.code, "timeout")
        assert.match(error.message, /启动后 0s 没有任何输出|没有任何输出/)
        assert.match(error.message, /service-stop/) // 提示怎么排查共享后台服务
        return true
      },
    )
    assert.ok(Date.now() - t0 < 5000, "应该远早于 20s 的总超时失败")
    await pool.dispose()
  } finally {
    delete process.env.MOCK_DOUBAO_CLI_SILENT_MS
  }
})

test("DoubaoCliPool 中途长时间静默判定卡死，报出最后事件", async () => {
  const cwd = tmpDir()
  process.env.MOCK_DOUBAO_CLI_STALL = "1"
  try {
    const pool = new DoubaoCliPool({
      binary: BINARY,
      settings: settings({ cliIdleTimeoutMs: 600 }),
      log: () => {},
    })
    await assert.rejects(
      () => pool.prompt("conv", { cwd, text: "你好", onText: () => {} }),
      (error) => {
        assert.equal(error.code, "timeout")
        assert.match(error.message, /判定卡死/)
        assert.match(error.message, /最后事件/)
        return true
      },
    )
    await pool.dispose()
  } finally {
    delete process.env.MOCK_DOUBAO_CLI_STALL
  }
})

test("DoubaoCliPool 长任务跑到时长上限时，把已产出内容截断返回而不是抛错", async () => {
  const cwd = tmpDir()
  process.env.MOCK_DOUBAO_CLI_TEXT_THEN_HANG = "1"
  try {
    const pool = new DoubaoCliPool({
      binary: BINARY,
      settings: settings({ promptTimeoutMs: 800, cliIdleTimeoutMs: 60_000 }),
      log: () => {},
    })
    let streamed = ""
    const result = await pool.prompt("conv", {
      cwd,
      text: "你好",
      onText: (chunk) => { streamed += chunk },
    })
    // 关键：不抛 timeout 错，而是当成「不完整的结果」交出去
    assert.equal(result.stopReason, "timeout")
    assert.equal(result.truncated, true)
    assert.equal(result.text, "已经干了一半的活，剩下的没跑完。")
    assert.equal(streamed, result.text, "流出去的增量要和最终文本一致")
    await pool.dispose()
  } finally {
    delete process.env.MOCK_DOUBAO_CLI_TEXT_THEN_HANG
  }
})

test("DoubaoCliPool 长任务里持续有 cli-chat 输出时不会误判卡死", async () => {
  const cwd = tmpDir()
  // mock 正常吐字，只是把首行阈值和静默阈值压到极短；
  // 只要还有输出就应该正常结束，不能被看门狗打断
  const pool = new DoubaoCliPool({
    binary: BINARY,
    settings: settings({ cliFirstEventTimeoutMs: 3000, cliIdleTimeoutMs: 1500 }),
    log: () => {},
  })
  const result = await pool.prompt("conv", { cwd, text: "你好", onText: () => {} })
  await pool.dispose()
  assert.equal(result.stopReason, "end_turn")
  assert.match(result.text, /首次。/)
})

test("DoubaoCliPool 跨会话也限流：第二个会话要等第一个跑完", async () => {
  const argvFile = path.join(tmpDir(), "argv.log")
  process.env.MOCK_DOUBAO_ARGV_FILE = argvFile
  process.env.MOCK_DOUBAO_CLI_SLOW_MS = "1200" // 让每个 -p 跑得够久，确保重叠
  try {
    const logs = []
    const pool = new DoubaoCliPool({
      binary: BINARY,
      settings: settings({ cliMaxConcurrency: 1 }),
      log: (line) => logs.push(line),
    })
    const t0 = Date.now()
    const [a, b] = await Promise.all([
      pool.prompt("conv-a", { cwd: tmpDir(), text: "A", onText: () => {} }),
      pool.prompt("conv-b", { cwd: tmpDir(), text: "B", onText: () => {} }),
    ])
    await pool.dispose()
    assert.equal(a.stopReason, "end_turn")
    assert.equal(b.stopReason, "end_turn")
    // 两个 1.2s 的任务串行至少 2.4s；并发则约 1.2s
    assert.ok(Date.now() - t0 >= 2300, `应当串行执行，实际 ${Date.now() - t0}ms`)
    assert.ok(logs.some((l) => /排队中/.test(l)), "第二个请求应当记录排队")
  } finally {
    delete process.env.MOCK_DOUBAO_CLI_SLOW_MS
    delete process.env.MOCK_DOUBAO_ARGV_FILE
  }
})

test("DoubaoCliPool 排队中被取消的请求不会真的启动 CLI", async () => {
  process.env.MOCK_DOUBAO_CLI_SLOW_MS = "1500"
  try {
    const pool = new DoubaoCliPool({
      binary: BINARY,
      settings: settings({ cliMaxConcurrency: 1 }),
      log: () => {},
    })
    const ac = new AbortController()
    const first = pool.prompt("conv-1", { cwd: tmpDir(), text: "1", onText: () => {} })
    // 等第一个真正开始跑，再把第二个塞进队列并立刻取消
    await new Promise((r) => setTimeout(r, 200))
    const second = pool.prompt("conv-2", { cwd: tmpDir(), text: "2", onText: () => {}, signal: ac.signal })
    await new Promise((r) => setTimeout(r, 100))
    ac.abort()
    const r2 = await second
    const childrenAfter = pool.children.size
    await first
    await pool.dispose()
    assert.equal(r2.stopReason, "cancelled")
    assert.equal(childrenAfter, 1, "取消的请求不应再多起一个 CLI 进程")
  } finally {
    delete process.env.MOCK_DOUBAO_CLI_SLOW_MS
  }
})

test("DoubaoCliPool 并发上限放宽到 2 时两个会话可以并行", async () => {
  process.env.MOCK_DOUBAO_CLI_SLOW_MS = "1200"
  try {
    const pool = new DoubaoCliPool({
      binary: BINARY,
      settings: settings({ cliMaxConcurrency: 2 }),
      log: () => {},
    })
    const t0 = Date.now()
    await Promise.all([
      pool.prompt("conv-x", { cwd: tmpDir(), text: "X", onText: () => {} }),
      pool.prompt("conv-y", { cwd: tmpDir(), text: "Y", onText: () => {} }),
    ])
    await pool.dispose()
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 2200, `应当并行执行，实际 ${elapsed}ms`)
  } finally {
    delete process.env.MOCK_DOUBAO_CLI_SLOW_MS
  }
})
