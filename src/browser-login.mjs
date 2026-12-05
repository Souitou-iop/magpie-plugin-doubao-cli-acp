// 调起浏览器完成豆包网页登录，并用 CDP 把 Cookie 读回来。
//
// 为什么走 CDP 而不是读浏览器 Cookie 数据库：浏览器运行时用独占锁占住
// Cookies 文件，复制/流式读都会 EBUSY。CDP 直接问浏览器要，不碰文件。
//
// 三个刻意的选择：
//   · 临时 profile：每次登录一个全新目录，登录完删掉。绝不使用用户现有 profile，
//     也绝不删除任何传进来的目录。
//   · 随机端口：固定 9222 会和别的工具撞车，而且是个谁都能连的入口。
//   · 只监听 127.0.0.1，用完即关。

import crypto from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"

export const LOGIN_URL = "https://www.doubao.com/chat/"

// 插件选项 browserPath 由 index.mjs 写入这里；没有就用环境变量 / 自动发现
let browserPathOption = ""
export function setBrowserPath(value) {
  browserPathOption = typeof value === "string" ? value.trim() : ""
}
function settingsBrowserPath() {
  return browserPathOption
}

const IS_WIN = process.platform === "win32"

/** 各平台可用的 Chromium 系浏览器（含 Tabbit） */
export function browserCandidates() {
  if (IS_WIN) {
    const local = process.env.LOCALAPPDATA || ""
    const pf = process.env.PROGRAMFILES || "C:\\Program Files"
    const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)"
    return [
      { name: "Edge", path: `${pf86}\\Microsoft\\Edge\\Application\\msedge.exe` },
      { name: "Edge", path: `${pf}\\Microsoft\\Edge\\Application\\msedge.exe` },
      { name: "Chrome", path: `${pf}\\Google\\Chrome\\Application\\chrome.exe` },
      { name: "Chrome", path: `${local}\\Google\\Chrome\\Application\\chrome.exe` },
      { name: "Tabbit", path: `${local}\\TabbitBrowser\\Application\\Tabbit.exe` },
    ]
  }
  if (process.platform === "darwin") {
    const home = os.homedir()
    // bundle 里的可执行文件名不一定是产品名（Tabbit 的 /Applications 副本叫 launcher），
    // 所以每个 bundle 都把 Contents/MacOS 下的可执行文件全列出来。
    const bundles = [
      { name: "Tabbit", dir: "/Applications/Tabbit Browser.app" },
      { name: "Tabbit", dir: path.join(home, "Applications", "Tabbit Browser.app") },
      { name: "Chrome", dir: "/Applications/Google Chrome.app" },
      { name: "Chrome", dir: path.join(home, "Applications", "Google Chrome.app") },
      { name: "Edge", dir: "/Applications/Microsoft Edge.app" },
      { name: "Chromium", dir: "/Applications/Chromium.app" },
      { name: "Brave", dir: "/Applications/Brave Browser.app" },
      { name: "Arc", dir: "/Applications/Arc.app" },
    ]
    const out = []
    for (const bundle of bundles) {
      const macos = path.join(bundle.dir, "Contents", "MacOS")
      let entries = []
      try {
        entries = fs.readdirSync(macos)
      } catch {
        continue
      }
      // "launcher" 这类壳程序会把参数转给已在运行的实例，调试端口起不来；
      // 优先选和 bundle 同名的可执行文件，其次排除已知的壳名。
      const shells = /^(launcher|spawn|stub|helper|update)$/i
      const usable = []
      for (const entry of entries) {
        const full = path.join(macos, entry)
        try {
          const st = fs.statSync(full)
          if (!st.isFile()) continue
          fs.accessSync(full, fs.constants.X_OK)
          usable.push(entry)
          const sameName = entry.toLowerCase() === bundle.name.toLowerCase() ||
            entry.toLowerCase().startsWith(bundle.name.toLowerCase())
          if (sameName) {
            out.push({ name: bundle.name, path: full })
            usable.length = 0
            break
          }
        } catch {
          // 不是可执行文件
        }
      }
      if (usable.length) {
        const pick = usable.find((e) => !shells.test(path.parse(e).name))
        if (pick) out.push({ name: bundle.name, path: path.join(macos, pick) })
      }
    }
    return out
  }
  return [
    { name: "Chrome", path: "/usr/bin/google-chrome" },
    { name: "Chromium", path: "/usr/bin/chromium" },
    { name: "Chromium", path: "/usr/bin/chromium-browser" },
    { name: "Edge", path: "/usr/bin/microsoft-edge" },
  ]
}

export function findBrowser(explicit = process.env.MAGPIE_DOUBAO_BROWSER || "") {
  if (explicit) {
    try {
      if (fs.statSync(explicit).isFile()) return { name: path.basename(explicit), path: explicit }
    } catch {
      // 显式路径不可用，继续找
    }
  }
  for (const candidate of browserCandidates()) {
    try {
      if (fs.statSync(candidate.path).isFile()) return candidate
    } catch {
      // 下一个
    }
  }
  return null
}

/** 让系统挑一个空闲端口 */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function probePort(port, timeoutMs = 1200) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    const info = await res.json()
    return info?.webSocketDebuggerUrl ? info : null
  } catch {
    return null
  }
}

/** 极简 CDP 会话：只用到 Network.getCookies */
function connect(wsUrl, { timeoutMs = 8_000 } = {}) {
  return new Promise((resolve, reject) => {
    let socket
    try {
      socket = new WebSocket(wsUrl)
    } catch (error) {
      reject(error)
      return
    }
    const pending = new Map()
    let nextId = 1
    const timer = setTimeout(() => {
      try { socket.close() } catch {}
      reject(new Error("连接浏览器调试端口超时"))
    }, timeoutMs)
    timer.unref?.()

    socket.addEventListener("open", () => {
      clearTimeout(timer)
      resolve({
        send(method, params) {
          const id = nextId++
          return new Promise((res, rej) => {
            const t = setTimeout(() => {
              pending.delete(id)
              rej(new Error(`${method} 超时`))
            }, 10_000)
            t.unref?.()
            pending.set(id, { res, rej, t })
            socket.send(JSON.stringify({ id, method, params }))
          })
        },
        close() { try { socket.close() } catch {} },
      })
    })
    socket.addEventListener("message", (event) => {
      let msg
      try { msg = JSON.parse(String(event.data)) } catch { return }
      const slot = msg.id ? pending.get(msg.id) : undefined
      if (!slot) return
      pending.delete(msg.id)
      clearTimeout(slot.t)
      if (msg.error) slot.rej(new Error(msg.error.message || "CDP 调用失败"))
      else slot.res(msg.result)
    })
    socket.addEventListener("error", () => {
      clearTimeout(timer)
      reject(new Error("连不上浏览器调试端口"))
    })
  })
}

/** 在调试端口上找 page target，读 doubao.com 的 Cookie */
export async function readCookiesViaCdp(port, domain = "doubao.com") {
  const info = await probePort(port)
  if (!info) throw new Error("浏览器调试端口没有响应")
  let target = info.webSocketDebuggerUrl
  try {
    const list = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) }).then((r) => r.json())
    const page = Array.isArray(list) ? list.find((t) => t.type === "page" && t.webSocketDebuggerUrl) : undefined
    if (page) target = page.webSocketDebuggerUrl
  } catch {
    // 用浏览器级连接兜底
  }
  const session = await connect(target)
  try {
    const result = await session.send("Network.getCookies", {
      urls: [`https://${domain}/`, `https://www.${domain}/`],
    })
    const list = Array.isArray(result?.cookies) ? result.cookies : []
    return list.map((c) => ({
      name: c.name,
      value: c.value,
      domain: String(c.domain || domain).replace(/^\./, ""),
      path: c.path || "/",
      expires: Math.floor(Number(c.expires) || 0),
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly),
    }))
  } finally {
    session.close()
  }
}

function hasSession(cookies) {
  return (Array.isArray(cookies) ? cookies : []).some(
    (c) => (c?.name === "sessionid" || c?.name === "sessionid_ss") && c?.value,
  )
}

async function rmDir(dir) {
  for (let i = 0; i < 8; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      return
    } catch {
      await new Promise((r) => setTimeout(r, 400))
    }
  }
}


// 插件宿主被 SIGKILL（magpie 更新、强杀）时，进程内钩子跑不到，
// 所以另起一个极小的看护进程：宿主没了就把浏览器和临时目录一起收掉。
const REAPER = `
const [hostPid, browserPid, dir] = process.argv.slice(1)
const alive = (pid) => { try { process.kill(Number(pid), 0); return true } catch { return false } }
const fs = require("node:fs")
const kill = () => {
  try { process.kill(Number(browserPid), "SIGKILL") } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
}
setInterval(() => {
  if (!alive(hostPid)) { kill(); process.exit(0) }
  if (!alive(browserPid)) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    process.exit(0)
  }
}, 1500)
`

function startReaper(browserPid, dir) {
  try {
    const child = spawn(process.execPath, ["-e", REAPER, String(process.pid), String(browserPid), dir], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    })
    child.unref()
  } catch {
    // 看护起不来就靠退出钩子和陈旧目录回收
  }
}

// 插件进程被杀（magpie 重启、更新、崩溃）时 finally 不一定会跑，
// 所以把打开着的窗口登记下来，进程退出前统一收掉。
const live = new Set()

function sweepSync() {
  for (const item of live) {
    try { item.child.kill("SIGKILL") } catch {}
    try { fs.rmSync(item.dir, { recursive: true, force: true }) } catch {}
  }
  live.clear()
}

let sweepHooked = false
function hookSweep() {
  if (sweepHooked) return
  sweepHooked = true
  process.once("exit", sweepSync)
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.once(signal, () => {
      sweepSync()
      process.exit(0)
    })
  }
}

/** 清掉上次崩溃/强杀留下的临时 profile（30 分钟前的才算陈旧） */
export function sweepStaleProfiles(maxAgeMs = 30 * 60_000) {
  const dir = os.tmpdir()
  let entries = []
  try { entries = fs.readdirSync(dir) } catch { return }
  const cutoff = Date.now() - maxAgeMs
  for (const name of entries) {
    if (!name.startsWith("magpie-doubao-web-")) continue
    const full = path.join(dir, name)
    try {
      const st = fs.statSync(full)
      if (st.mtimeMs > cutoff) continue
      fs.rmSync(full, { recursive: true, force: true })
    } catch {
      // 还在用或没权限，下次再说
    }
  }
}

/**
 * 开一个临时浏览器窗口让用户登录豆包。
 * 返回 { port, name, close, read }；close 会杀掉浏览器并删掉临时 profile。
 */
export async function launchLoginBrowser({ url = LOGIN_URL, port, profileDir, executable } = {}) {
  sweepStaleProfiles()
  const browser = findBrowser(executable || settingsBrowserPath())
  if (!browser) {
    throw new Error("没找到可用的浏览器（Chrome / Edge / Chromium / Tabbit）。可以改用「粘贴网页 Cookie」。")
  }
  const actualPort = port ?? await freePort()
  const dir = profileDir || path.join(os.tmpdir(), `magpie-doubao-web-${crypto.randomBytes(6).toString("hex")}`)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const child = spawn(browser.path, [
    `--remote-debugging-port=${actualPort}`,
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${dir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-sync",
    url,
  ], { detached: true, stdio: "ignore", windowsHide: true })
  child.unref()
  hookSweep()
  startReaper(child.pid, dir)
  const entry = { child, dir }
  live.add(entry)

  const close = async () => {
    if (IS_WIN && child.pid) {
      try {
        await new Promise((resolve) => {
          const k = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
          k.once("close", resolve)
          k.once("error", resolve)
        })
      } catch {}
    }
    try { child.kill() } catch {}
    await new Promise((r) => setTimeout(r, 600))
    try { child.kill("SIGKILL") } catch {}
    await rmDir(dir)
    live.delete(entry)
  }

  // 等调试端口起来；进程先退要报清楚
  let exited = false
  child.once("exit", () => { exited = true })
  const deadline = Date.now() + 30_000
  for (;;) {
    if (await probePort(actualPort)) break
    if (exited) {
      await close()
      throw new Error(`登录窗口刚打开就关掉了（${browser.name} 可能已在运行并接管了新窗口）。改用「粘贴网页 Cookie」也可以。`)
    }
    if (Date.now() > deadline) {
      await close()
      throw new Error("登录窗口打开了，但 30 秒内连不上它的调试端口。改用「粘贴网页 Cookie」也可以。")
    }
    await new Promise((r) => setTimeout(r, 400))
  }

  return {
    port: actualPort,
    name: browser.name,
    close,
    read: () => readCookiesViaCdp(actualPort),
  }
}

/**
 * 等用户在浏览器里登录完成（出现 sessionid）。
 * 超时或取消都会关掉浏览器。
 */
export async function waitForLoginCookies(handle, { signal, timeoutMs = 10 * 60_000, intervalMs = 1_500 } = {}) {
  const deadline = Date.now() + timeoutMs
  try {
    for (;;) {
      if (signal?.aborted) throw new Error("浏览器登录已取消")
      try {
        const cookies = await handle.read()
        if (hasSession(cookies)) return cookies
      } catch (error) {
        if (signal?.aborted) throw error
      }
      if (Date.now() > deadline) return []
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
  } finally {
    await handle.close?.().catch?.(() => {})
  }
}
