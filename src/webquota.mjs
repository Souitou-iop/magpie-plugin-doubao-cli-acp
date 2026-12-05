// 豆包网页会话 → magpie 额度。
//
// 这部分和 ACP 调用链是分开的：CLI 的 QR 登录是设备会话，额度接口
// `/alice/commerce/sale/subscription/quota/summary/` 则需要豆包网页的
// sessionid Cookie。这里只做额度读取，不发模型请求。
//
// 端点与字段来自 magpie-doubao-work-auth 的 lib/session.mjs / lib/quota.mjs
// （2026-11 实测），原实现使用桌面客户端 Cookie；本插件把同一套请求逻辑
// 接在用户浏览器登录或粘贴的 Cookie 上。

import { normalizeQuota } from "./web-quota-normalize.mjs"
import { ProviderError, upstreamError } from "./web-errors.mjs"

export const BASE = "https://www.doubao.com"
export const DESKTOP_PARAMS = {
  aid: "497858",
  real_aid: "497858",
  device_platform: "web",
  doubao_device_platform: "web",
  version_code: "20800",
  language: "zh",
  samantha_web: "1",
  "use-olympus-account": "1",
  pkg_type: "release_version",
  web_platform: "browser",
}
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36"
export const FALLBACK_BOT = "7338286299411103781"

class Jar {
  constructor(cookies = []) { this.cookies = new Map() }
  static from(cookies) {
    const jar = new Jar()
    for (const cookie of cookies) {
      const key = `${cookie.domain}|${cookie.path || "/"}|${cookie.name}`
      jar.cookies.set(key, { ...cookie })
    }
    return jar
  }
  headerFor(url) {
    const host = new URL(url).hostname
    const now = Math.floor(Date.now() / 1000)
    const parts = []
    for (const cookie of this.cookies.values()) {
      const domain = String(cookie.domain || "").replace(/^\./, "")
      if (host !== domain && !host.endsWith(`.${domain}`)) continue
      if (cookie.expires && cookie.expires < now) continue
      parts.push(`${cookie.name}=${cookie.value}`)
    }
    return parts.join("; ")
  }
  absorb(url, setCookies) {
    const host = new URL(url).hostname
    for (const raw of setCookies) {
      const [pair, ...attrs] = String(raw).split(";")
      const index = pair.indexOf("=")
      if (index < 0) continue
      const name = pair.slice(0, index).trim()
      const value = pair.slice(index + 1).trim()
      if (!name) continue
      const cookie = { name, value, domain: host, path: "/", expires: 0, secure: true }
      for (const attr of attrs) {
        const [k, v = ""] = attr.split("=")
        const key = k.trim().toLowerCase()
        if (key === "domain") cookie.domain = v.trim().replace(/^\./, "")
        else if (key === "path") cookie.path = v.trim() || "/"
        else if (key === "max-age") cookie.expires = Math.floor(Date.now() / 1000) + Number(v)
        else if (key === "expires") {
          const t = Date.parse(v)
          if (!Number.isNaN(t)) cookie.expires = Math.floor(t / 1000)
        } else if (key === "secure") cookie.secure = true
      }
      this.cookies.set(`${cookie.domain}|${cookie.path}|${cookie.name}`, cookie)
    }
  }
}

/** "a=1; b=2" / "Cookie: a=1" → 内部 cookie 数组 */
export function cookiesFromHeader(text, domain = ".doubao.com") {
  const body = String(text || "").replace(/^\s*cookie\s*:\s*/i, "")
  const out = []
  for (const part of body.split(";")) {
    const index = part.indexOf("=")
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (!name) continue
    out.push({ name, value, domain, path: "/", expires: 0, secure: true })
  }
  return out
}

/** Playwright/Tabbit 的 Cookie 数组 → Header 字符串 */
export function cookieHeaderFromCookies(cookies) {
  return (Array.isArray(cookies) ? cookies : [])
    .filter((c) => c && typeof c.name === "string" && typeof c.value === "string")
    .map((c) => `${c.name}=${c.value}`)
    .join("; ")
}

export function hasLoginCookie(cookies) {
  return (Array.isArray(cookies) ? cookies : []).some((c) =>
    (c?.name === "sessionid" || c?.name === "sessionid_ss" || c?.name === "sessionid_ss") && c?.value)
}

export class WebQuotaSession {
  constructor(cookies, { fetcher = fetch } = {}) {
    this.jar = Jar.from(cookies)
    this.fetcher = fetcher
    this.clientInfo = {}
    this.clientVersion = ""
    this.profile = "web"
    this.readyAt = 0
    this.pending = undefined
  }

  async ready(signal) {
    signal?.throwIfAborted?.()
    if (Date.now() - this.readyAt < 60_000) return
    this.pending ??= this.initialize().finally(() => { this.pending = undefined })
    await this.pending
    signal?.throwIfAborted?.()
  }

  async initialize() {
    const identity = await this.json("/passport/account/info/v2/", undefined, undefined, {
      account_sdk_source: "web",
      sdk_version: "2.2.5",
    })
    const uid = String(identity.user_id_str ?? identity.user_id ?? "")
    if (!uid || uid === "0" || identity.is_visitor_account) {
      throw new ProviderError("豆包网页登录态已失效，请重新绑定网页 Cookie。", 401, "session_expired", { signIn: "expired" })
    }
    const launch = await this.json("/alice/user/launch", {})
    const bot = String(launch.assistant_bot_id ?? "")
    this.bot = /^[1-9]\d*$/.test(bot) ? bot : FALLBACK_BOT
    this.uid = uid
    this.launch = launch
    this.country = launch.country || ""
    this.name = identity.screen_name || identity.name || this.profile

    const launchWebId = String(launch.config?.web_id ?? launch.web_id ?? "")
    const launchTtwid = String(launch.config?.ttwid ?? launch.ttwid ?? "")
    if (/^[1-9]\d*$/.test(launchWebId)) {
      this.clientInfo.webId = launchWebId
      this.clientInfo.deviceId = launchWebId
      this.clientInfo.teaUuid = launchWebId
    }
    if (launchTtwid) this.clientInfo.ttwid = launchTtwid
    this.readyAt = Date.now()
  }

  buildUrl(path, params = {}) {
    const url = new URL(path, BASE)
    if (url.origin !== BASE) throw new Error("请求主机不匹配。")
    const client = this.clientInfo
    url.search = new URLSearchParams({
      ...DESKTOP_PARAMS,
      ...(this.clientVersion ? { pc_version: this.clientVersion, doubao_pc_version: this.clientVersion } : {}),
      ...(client ? {
        web_id: client.webId,
        device_id: client.deviceId,
        tea_uuid: client.teaUuid,
        ...(client.fingerprint ? { fp: client.fingerprint } : {}),
        ...(client.ttwid ? { ttwid: client.ttwid } : {}),
        tz_name: Intl.DateTimeFormat().resolvedOptions().timeZone,
      } : {}),
      ...(this.country ? { region: this.country, sys_region: this.country } : {}),
      ...params,
    }).toString()
    return url
  }

  async request(path, body, signal, params = {}, extraHeaders = {}) {
    const url = this.buildUrl(path, params)
    const connectTimeoutMs = 60_000
    const connectAbort = new AbortController()
    const connectTimer = setTimeout(
      () => connectAbort.abort(new Error(`连接豆包超时（${Math.round(connectTimeoutMs / 1000)} 秒没有响应）`)),
      connectTimeoutMs,
    )
    const requestSignal = signal ? AbortSignal.any([signal, connectAbort.signal]) : connectAbort.signal
    let response
    try {
      response = await this.fetcher(url, {
        method: body === undefined ? "GET" : "POST",
        redirect: "error",
        signal: requestSignal,
        headers: Object.assign({
          "Content-Type": "application/json",
          "Agw-Js-Conv": "str",
          Origin: BASE,
          Referer: `${BASE}/`,
          "User-Agent": UA,
        }, extraHeaders, { ["Cookie"]: this.jar.headerFor(url.href) }),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } finally {
      clearTimeout(connectTimer)
    }
    const setCookies = response.headers.getSetCookie?.() ?? []
    if (setCookies.length) this.jar.absorb(url.href, setCookies)
    if (!response.ok) {
      const type = response.headers.get("content-type") || ""
      const payload = type.includes("json")
        ? await response.json().catch(() => ({}))
        : { message: (await response.text()).slice(0, 300) }
      // 业务错误码可能在 data 里（和 200 时的 json() 一样），先摊平再映射，
      // 否则 401 会被当成普通 upstream_error，账号不会被标成过期
      const flat = payload?.data?.error_code !== undefined
        ? { ...payload.data, message: payload.data.message ?? payload.message }
        : payload
      const error = upstreamError(flat, response.status)
      if (!error.signIn && (response.status === 401 || response.status === 403)) {
        error.signIn = "expired"
      }
      throw error
    }
    return response
  }

  async json(path, body, signal, params, extraHeaders) {
    const response = await this.request(path, body, signal, params, extraHeaders)
    const text = await response.text()
    let result
    try { result = JSON.parse(text) } catch {
      throw new ProviderError(`豆包返回的不是 JSON：${text.slice(0, 200)}`, 502, "invalid_response")
    }
    if ((result.code !== undefined && result.code !== 0) || result.message === "error") {
      const payload = result.data?.error_code !== undefined ? result.data : result
      // 豆包把「会话过期」放在 data.description 里（error_code 13），
      // 用 upstreamError 只会得到"未知错误"，这里显式认出来。
      const code = Number(payload?.error_code ?? payload?.error?.code ?? payload?.code)
      const said = String(payload?.description ?? payload?.error?.message ?? payload?.message ?? payload?.msg ?? "")
      if (code === 13 || /会话过期|请重新登录|login invalid|session expired/i.test(said)) {
        throw new ProviderError(`豆包网页登录已失效：${said || "请重新登录"}`, 401, "session_expired", { signIn: "expired" })
      }
      throw upstreamError({ ...payload, message: said || payload?.message })
    }
    if (!result.data) throw new ProviderError("豆包响应缺少 data 字段。", 502, "invalid_response")
    return result.data
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 读取套餐额度；返回 magpie 的 auth.usage 结构 */
export async function readWebQuota(cookieHeaderOrCookies, { signal, fetcher = fetch } = {}) {
  const cookies = Array.isArray(cookieHeaderOrCookies)
    ? cookieHeaderOrCookies
    : cookiesFromHeader(cookieHeaderOrCookies)
  if (!hasLoginCookie(cookies) && !cookies.some((c) => c?.name === "sessionid_ss")) {
    return { error: "网页 Cookie 里没有 sessionid，请重新登录豆包网页后复制完整 Cookie。", windows: [] }
  }
  const session = new WebQuotaSession(cookies, { fetcher })
  try {
    await session.ready(signal)
  } catch (error) {
    return { error: String(error?.message || error).slice(0, 300), windows: [], ...(error?.signIn ? { signIn: error.signIn } : {}) }
  }
  const settle = async (path, body) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) throw new DOMException("cancelled", "AbortError")
      try {
        return await session.json(path, body, signal)
      } catch (error) {
        if (error?.signIn) throw error
        if (attempt === 1) return undefined
        await sleep(400)
      }
    }
    return undefined
  }
  try {
    const summary = await settle("/alice/commerce/sale/subscription/quota/summary/", { product_line: "membership" })
    if (!summary) return { error: "额度汇总暂时取不到，稍后会自动重试", windows: [] }
    const overview = await settle("/alice/commerce/sale/subscription/overview/", { product_line: "membership" })
    const cards = await settle("/alice/commerce/marketing/card/list/", { status_in: [1, 2, 3, 4], with_limit_status: true })
    return normalizeQuota(overview ?? {}, summary, session.name, undefined, cards)
  } catch (error) {
    if (error?.name === "AbortError") return { error: "额度读取已取消", windows: [] }
    return { error: String(error?.message || error).slice(0, 300), windows: [], ...(error?.signIn ? { signIn: error.signIn } : {}) }
  }
}
