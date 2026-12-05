// 本机 doubao CLI 的发现、执行与登录状态读取。
//
// 路径逻辑对齐官方 npm 包 `@bytedance/doubao-cli` 的 scripts/runtime.cjs：
//   macOS   ~/Library/Application Support/doubao_cli/app/current/doubao
//   Linux   $XDG_DATA_HOME/doubao_cli/app/current/doubao
//           或 ~/.local/share/doubao_cli/app/current/doubao
//   Windows %LOCALAPPDATA%\doubao_cli\app\current\doubao.exe

import { spawn } from "node:child_process"
import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { parseAuthStatus, parseModelList } from "./pure.mjs"

const IS_WIN = process.platform === "win32"
const EXE = IS_WIN ? "doubao.exe" : "doubao"

export class CliError extends Error {
  constructor(message, { code = "cli_error", status = 0, stdout = "", stderr = "" } = {}) {
    super(message)
    this.name = "CliError"
    this.code = code
    this.status = status
    this.stdout = stdout
    this.stderr = stderr
  }
}

export class LoginRequiredError extends CliError {
  constructor(message = "doubao CLI 未登录，请先在终端运行 `doubao login`") {
    super(message, { code: "login_required", status: 401 })
    this.name = "LoginRequiredError"
    this.signIn = "expired"
  }
}

/** 官方安装器的 app 目录 */
export function doubaoAppRoot(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
    return path.win32.join(base, "doubao_cli", "app")
  }
  if (platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "doubao_cli", "app")
  }
  const base = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)
    ? env.XDG_DATA_HOME
    : path.join(os.homedir(), ".local", "share")
  return path.join(base, "doubao_cli", "app")
}

/** 官方 runtime 的二进制路径 */
export function doubaoRuntimeBinary(env = process.env, platform = process.platform) {
  return path.join(doubaoAppRoot(env, platform), "current", platform === "win32" ? "doubao.exe" : "doubao")
}

/** npm 全局安装的启动脚本（旧版本/其他平台可能只有这个） */
export function doubaoNpmLauncherCandidates(env = process.env, platform = process.platform) {
  const names = platform === "win32" ? ["doubao.cmd", "doubao.exe", "doubao"] : ["doubao"]
  const out = []
  const pathValue = env.PATH || env.Path || ""
  const sep = platform === "win32" ? ";" : ":"
  for (const dir of pathValue.split(sep)) {
    if (!dir) continue
    for (const name of names) out.push(path.join(dir.replace(/^"|"$/g, ""), name))
  }
  return out
}

function executable(file) {
  try {
    const st = fs.statSync(file)
    if (!st.isFile()) return false
    if (!IS_WIN) fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * 找 doubao 可执行文件。
 * 优先级：显式设置 > 官方 runtime 二进制 > PATH 里的 doubao > npm 全局包脚本。
 */
export function findDoubaoBinary({ explicit = "", env = process.env, platform = process.platform } = {}) {
  const candidates = []
  if (explicit) candidates.push(path.resolve(explicit))
  if (env.DOUBAO_CLI_PATH) candidates.push(path.resolve(env.DOUBAO_CLI_PATH))
  candidates.push(doubaoRuntimeBinary(env, platform))

  // npm 包入口（scripts/run.cjs）—— 通过 node 执行
  const npmRoots = platform === "win32"
    ? [path.join(env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "npm", "node_modules", "@bytedance", "doubao-cli", "scripts", "run.cjs")]
    : [
        path.join(os.homedir(), ".npm-global", "lib", "node_modules", "@bytedance", "doubao-cli", "scripts", "run.cjs"),
      ]
  candidates.push(...npmRoots)
  candidates.push(...doubaoNpmLauncherCandidates(env, platform))

  for (const candidate of candidates) {
    if (!candidate) continue
    if (candidate.endsWith(".cjs") || candidate.endsWith(".js") || candidate.endsWith(".mjs")) {
      if (fs.existsSync(candidate)) return { path: candidate, kind: "node-script" }
    } else if (executable(candidate)) {
      return { path: candidate, kind: candidate.endsWith(".cmd") || candidate.endsWith(".bat") ? "cmd" : "native" }
    }
  }
  return null
}

/** 把 binary 描述变成 spawn 参数 */
export function spawnSpec(target, args) {
  if (!target) throw new CliError("没有 doubao CLI 可执行文件")
  if (target.kind === "node-script") {
    return { file: process.execPath, args: [target.path, ...args], options: {} }
  }
  if (target.kind === "cmd") {
    return { file: target.path, args, options: { shell: true } }
  }
  return { file: target.path, args, options: {} }
}

/** 执行一次 doubao 命令，收集 stdout/stderr。非零退出不抛，由调用方判断。 */
export function runDoubao(target, args, {
  cwd,
  env = process.env,
  timeoutMs = 60_000,
  signal,
  maxBytes = 2 * 1024 * 1024,
} = {}) {
  return new Promise((resolve, reject) => {
    const spec = spawnSpec(target, args)
    let child
    try {
      child = spawn(spec.file, spec.args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        ...spec.options,
      })
    } catch (error) {
      reject(new CliError(`无法启动 doubao CLI：${error.message}`, { code: "spawn_failed" }))
      return
    }
    let stdout = ""
    let stderr = ""
    let settled = false
    let timer = null
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener?.("abort", onAbort)
      fn(value)
    }
    const onAbort = () => {
      try { child.kill("SIGTERM") } catch {}
      finish(reject, new CliError("doubao CLI 已取消", { code: "cancelled", status: 499 }))
    }
    if (signal?.aborted) {
      try { child.kill("SIGTERM") } catch {}
      finish(reject, new CliError("doubao CLI 已取消", { code: "cancelled", status: 499 }))
      return
    }
    signal?.addEventListener?.("abort", onAbort, { once: true })
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill("SIGTERM") } catch {}
        finish(reject, new CliError(`doubao CLI 超时（${Math.round(timeoutMs / 1000)}s）`, { code: "timeout" }))
      }, timeoutMs)
      timer.unref?.()
    }
    child.stdout?.setEncoding?.("utf8")
    child.stderr?.setEncoding?.("utf8")
    child.stdout?.on?.("data", (chunk) => {
      if (stdout.length < maxBytes) stdout += String(chunk)
    })
    child.stderr?.on?.("data", (chunk) => {
      if (stderr.length < maxBytes) stderr += String(chunk)
    })
    child.once("error", (error) => finish(reject, new CliError(`doubao CLI 启动失败：${error.message}`, { code: "spawn_failed" })))
    child.once("close", (code, sig) => finish(resolve, { code: code ?? (sig ? 1 : 0), signal: sig, stdout, stderr }))
  })
}

function accountFile(env = process.env, platform = process.platform) {
  const parent = platform === "win32"
    ? path.join(env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "doubao_cli")
    : platform === "darwin"
      ? path.join(os.homedir(), "Library", "Application Support", "doubao_cli")
      : path.join(env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(os.homedir(), ".local", "share"), "doubao_cli")
  return path.join(parent, "doubao-cli-pc-login", "account")
}

function readAccountUserId(env = process.env, platform = process.platform) {
  try {
    const raw = fs.readFileSync(accountFile(env, platform), "utf8")
    const data = JSON.parse(raw)
    return typeof data?.user_id === "string" ? data.user_id.trim() : ""
  } catch {
    return ""
  }
}

/** `doubao auth status --verify` */
export async function checkAuth(target, options = {}) {
  const result = await runDoubao(target, ["auth", "status", "--verify"], {
    timeoutMs: 20_000,
    ...options,
  })
  const parsed = parseAuthStatus(result)
  if (!parsed.loggedIn) return { ...parsed, userId: "" }
  const userId = readAccountUserId(options.env, options.platform)
  return { ...parsed, userId, accountId: parsed.accountId || userId || "doubao-cli" }
}


/**
 * 轮询登录状态，供 `method: "auto"` 的扫码回调使用：不要求用户再输入
 * 任何东西，扫码确认后 magpie 会自动完成登录。
 */
export async function waitForAuth(target, {
  signal,
  timeoutMs = 5 * 60_000,
  intervalMs = 2_000,
  env = process.env,
  platform = process.platform,
} = {}) {
  const deadline = Date.now() + timeoutMs
  let last = { loggedIn: false }
  for (;;) {
    if (signal?.aborted) {
      throw new CliError("登录已取消", { code: "cancelled", status: 499 })
    }
    try {
      last = await checkAuth(target, { env, platform })
      if (last.loggedIn) return last
    } catch (error) {
      if (error?.code === "cancelled") throw error
      last = { loggedIn: false, raw: String(error?.message ?? error) }
    }
    if (Date.now() >= deadline) {
      return { ...last, loggedIn: false, timedOut: true }
    }
    await new Promise((resolve) => {
      let timer = null
      const done = () => {
        if (timer) clearTimeout(timer)
        signal?.removeEventListener?.("abort", done)
        resolve()
      }
      timer = setTimeout(done, intervalMs)
      signal?.addEventListener?.("abort", done, { once: true })
    })
  }
}

/** `doubao --version` */
export async function cliVersion(target, options = {}) {
  const result = await runDoubao(target, ["--version"], { timeoutMs: 15_000, ...options })
  const text = `${result.stdout}\n${result.stderr}`.trim()
  const match = text.match(/doubao\s+([0-9][^\s]*)/i)
  return match ? match[1] : text
}

/** `doubao model list --json` */
export async function listModels(target, options = {}) {
  const result = await runDoubao(target, ["model", "list", "--json"], {
    timeoutMs: 30_000,
    ...options,
  })
  const text = result.stdout.trim()
  if (result.code !== 0) {
    const err = new CliError(
      `doubao model list 失败（exit ${result.code}）：${(result.stderr || result.stdout).trim().slice(0, 500)}`,
      { code: "model_list_failed", status: result.code, stdout: result.stdout, stderr: result.stderr },
    )
    if (/login_required|未登录|not logged in/i.test(`${result.stdout}\n${result.stderr}`)) throw new LoginRequiredError(err.message)
    throw err
  }
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {
    // 兜底解析 text 输出：`modelId  name  (default)  efforts: low, medium`
    const models = []
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^(\S+)\s{2,}(.+?)(?:\s{2,}\(default\))?(?:\s{2,}efforts:\s*(.+))?$/)
      if (!m) continue
      models.push({
        id: m[1],
        name: m[2].trim(),
        is_default: /\(default\)/.test(line),
        efforts: m[3] ? m[3].split(",").map((s) => s.trim()).filter(Boolean) : [],
      })
    }
    return parseModelList({ models })
  }
  return parseModelList(payload)
}

/**
 * 启动 `doubao login --qr=png`，等它打印 QR_IMAGE=… 后把二维码复制到稳定路径。
 * 返回的 child 要一直活到扫码结束；登录完成后 stop()。
 */
export async function startLogin(target, { env = process.env, timeoutMs = 10 * 60_000 } = {}) {
  const spec = spawnSpec(target, ["login", "--qr=png"])
  const child = spawn(spec.file, spec.args, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    ...spec.options,
  })
  let stdout = ""
  let stderr = ""
  let qrPath = ""
  let settled = false
  let stopped = false
  let timer = null
  const stop = () => {
    if (stopped) return
    stopped = true
    if (timer) clearTimeout(timer)
    try { child.kill("SIGTERM") } catch {}
  }
  const result = await new Promise((resolve, reject) => {
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn(value)
    }
    timer = setTimeout(() => finish(reject, new CliError("等待豆包登录二维码超时", { code: "login_timeout" })), 30_000)
    timer.unref?.()
    child.stdout?.setEncoding?.("utf8")
    child.stderr?.setEncoding?.("utf8")
    child.stdout?.on?.("data", async (chunk) => {
      stdout += String(chunk)
      const m = stdout.match(/QR_IMAGE=([^\r\n]+)/)
      if (m && !qrPath) {
        qrPath = m[1].trim()
        try {
          const stable = path.join(os.tmpdir(), `magpie-doubao-login-${process.pid}.png`)
          await fsp.copyFile(qrPath, stable)
          await fsp.chmod(stable, 0o600).catch(() => {})
          finish(resolve, { qrPath: stable, child, stop })
        } catch (error) {
          finish(reject, new CliError(`读取登录二维码失败：${error.message}`, { code: "qr_failed" }))
        }
      }
    })
    child.stderr?.on?.("data", (chunk) => { stderr += String(chunk) })
    child.once("error", (error) => finish(reject, new CliError(`无法启动 doubao login：${error.message}`, { code: "spawn_failed" })))
    child.once("close", (code) => {
      if (!qrPath) finish(reject, new CliError(`doubao login 退出（${code}）：${(stderr || stdout).trim().slice(0, 500)}`, { code: "login_failed" }))
    })
    if (timeoutMs > 0) {
      setTimeout(() => stop(), timeoutMs).unref?.()
    }
  })
  return result
}

/** npm 安装官方 CLI（auth.cli.install 用） */
export async function installDoubao({ signal, timeoutMs = 10 * 60_000 } = {}) {
  const npm = IS_WIN ? "npm.cmd" : "npm"
  const args = [
    "install", "-g", "@bytedance/doubao-cli",
    "--allow-scripts=@bytedance/doubao-cli",
    "--foreground-scripts",
  ]
  const result = await new Promise((resolve, reject) => {
    const child = spawn(npm, args, { stdio: ["ignore", "pipe", "pipe"], env: process.env, windowsHide: true, shell: IS_WIN })
    let stdout = ""
    let stderr = ""
    let timer = null
    const done = (fn, value) => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener?.("abort", onAbort)
      fn(value)
    }
    const onAbort = () => {
      try { child.kill("SIGTERM") } catch {}
      done(reject, new CliError("安装已取消", { code: "cancelled", status: 499 }))
    }
    signal?.addEventListener?.("abort", onAbort, { once: true })
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill("SIGTERM") } catch {}
        done(reject, new CliError("安装 doubao CLI 超时", { code: "timeout" }))
      }, timeoutMs)
      timer.unref?.()
    }
    child.stdout?.on?.("data", (c) => { stdout += String(c) })
    child.stderr?.on?.("data", (c) => { stderr += String(c) })
    child.once("error", (error) => done(reject, new CliError(`npm 启动失败：${error.message}`, { code: "spawn_failed" })))
    child.once("close", (code) => done(resolve, { code, stdout, stderr }))
  })
  if (result.code !== 0) {
    throw new CliError(`安装 doubao CLI 失败（exit ${result.code}）：${(result.stderr || result.stdout).trim().slice(0, 800)}`, { code: "install_failed" })
  }
  const found = findDoubaoBinary()
  if (!found) throw new CliError("npm 安装完成，但没有找到 doubao 可执行文件", { code: "install_not_found" })
  return found
}
