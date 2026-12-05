#!/usr/bin/env node
// 只读探针：检查本机 doubao CLI、登录、模型列表和 ACP initialize。
// 不发送 prompt，不会改文件。
//
// 用法：npm run probe

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { checkAuth, cliVersion, findDoubaoBinary, listModels } from "../src/cli.mjs"
import { DoubaoAcpPool } from "../src/acp.mjs"

const binary = findDoubaoBinary()
console.log("binary:", binary?.path ?? "(not found)")
if (!binary) {
  console.error("没有找到 doubao CLI。先 npm install -g @bytedance/doubao-cli --allow-scripts=@bytedance/doubao-cli")
  process.exit(1)
}

try {
  console.log("version:", await cliVersion(binary))
} catch (error) {
  console.log("version: ERR", error.message)
}

let auth
try {
  auth = await checkAuth(binary)
  console.log("auth:", auth.loggedIn ? `logged in (${auth.accountId || auth.userId || "account"})` : "not logged in")
} catch (error) {
  console.log("auth: ERR", error.message)
}

try {
  const models = await listModels(binary)
  console.log(`models: ${models.length}`)
  for (const m of models) console.log(`  - ${m.id}  ${m.name}${m.isDefault ? "  (default)" : ""}`)
} catch (error) {
  console.log("models:", error.code || "ERR", error.message.split("\n")[0])
}

const wd = fs.mkdtempSync(path.join(os.tmpdir(), "doubao-probe-"))
const pool = new DoubaoAcpPool({ binary, settings: { idleTimeoutMs: 1000 }, log: (m) => console.log("[acp]", m) })
try {
  const conn = await pool.ensure()
  console.log("acp initialize: ok, closed =", conn.closed)
  if (auth?.loggedIn) {
    const rec = await pool.openSession("probe", wd)
    console.log("acp session/new: ok, session =", rec.sessionId)
  } else {
    console.log("acp session/new: skipped (not logged in)")
  }
} catch (error) {
  console.log("acp:", error.code || "ERR", error.message.split("\n")[0])
} finally {
  await pool.dispose().catch(() => {})
  fs.rmSync(wd, { recursive: true, force: true })
}
