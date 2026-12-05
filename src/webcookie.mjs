// 豆包网页 Cookie 的本地保管。
//
// 为什么不只放在 magpie 的账号 metadata 里：metadata 是整条替换的，
// 重新登录一次（哪怕选「不绑定额度」）就会把上一次绑好的网页 Cookie 冲掉。
// 额度凭据和调用凭据是两件事，存在插件自己的文件里更稳：
//   · 登录时写入；
//   · 选「不绑定额度」时不动它，额度继续可用；
//   · 账号 metadata 里有更新的值就优先用 metadata。
//
// 文件权限 0600，只放 Cookie 字符串。

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

function configDir() {
  for (const key of ["MAGPIE_CONFIG_DIR", "MAGPIE_HOME", "MAGPIE_CONFIG"]) {
    const value = process.env[key]
    if (value && path.isAbsolute(value)) return value
  }
  return path.join(os.homedir(), ".config", "magpie")
}

export function cookieFile() {
  return path.join(configDir(), "doubao-cli-webcookie.json")
}

export function loadWebCookie() {
  try {
    const raw = fs.readFileSync(cookieFile(), "utf8")
    const data = JSON.parse(raw)
    const cookie = typeof data?.cookie === "string" ? data.cookie.trim() : ""
    return cookie
  } catch {
    return ""
  }
}

export function saveWebCookie(cookie) {
  const value = String(cookie || "").trim()
  const file = cookieFile()
  if (!value) return false
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const temp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify({ version: 1, cookie: value, savedAt: Date.now() }), { mode: 0o600 })
    fs.renameSync(temp, file)
    try { fs.chmodSync(file, 0o600) } catch {}
    return true
  } catch {
    return false
  }
}

export function clearWebCookie() {
  try {
    fs.unlinkSync(cookieFile())
    return true
  } catch {
    return false
  }
}
