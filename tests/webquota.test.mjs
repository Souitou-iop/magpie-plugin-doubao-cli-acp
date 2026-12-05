import test from "node:test"
import assert from "node:assert/strict"
import {
  cookieHeaderFromCookies,
  cookiesFromHeader,
  hasLoginCookie,
  readWebQuota,
} from "../src/webquota.mjs"

const summary = {
  code: 0,
  data: {
    window_limit_section: {
      window_limit_groups: [{
        feature_group_name: "豆包工作",
        window_limits: [{
          used_amount: 120,
          total_amount: 500,
          used_percent: 24,
          end_time: 1_795_000_000_000,
        }],
      }],
    },
  },
}

const overview = {
  code: 0,
  data: {
    current_subscription: {
      display: { short_name: "豆包工作 Pro" },
      end_time: 1_795_000_000_000,
    },
  },
}

function fakeFetcher(calls, { sessionid = "abc", status = 200 } = {}) {
  return async (url, init = {}) => {
    const href = String(url)
    calls.push({ href, headers: init.headers || {}, body: init.body })
    if (href.includes("/passport/account/info/v2/")) {
      if (status !== 200) {
        return new Response(JSON.stringify({ message: "error", data: { error_code: 710012001 } }), { status })
      }
      return Response.json({ message: "success", data: { user_id_str: "u-1", name: "测试账号" } })
    }
    if (href.includes("/alice/user/launch")) {
      return Response.json({ code: 0, data: { config: { web_id: "123456", ttwid: "tt-1" }, country: "CN" } })
    }
    if (href.includes("/alice/commerce/sale/subscription/quota/summary/")) {
      return Response.json(summary)
    }
    if (href.includes("/alice/commerce/sale/subscription/overview/")) {
      return Response.json(overview)
    }
    if (href.includes("/alice/commerce/marketing/card/list/")) {
      return Response.json({ code: 0, data: { cards: [] } })
    }
    return Response.json({ code: 0, data: {} })
  }
}

test("cookiesFromHeader 解析粘贴的 Cookie 字符串", () => {
  const cookies = cookiesFromHeader("sessionid=abc; ttwid=xyz; s_v_web_id=verify_1")
  assert.equal(cookies.length, 3)
  assert.equal(cookies[0].name, "sessionid")
  assert.equal(hasLoginCookie(cookies), true)
})

test("cookiesFromHeader 认 Cookie: 前缀", () => {
  const cookies = cookiesFromHeader("Cookie: sessionid_ss=qqq")
  assert.equal(cookies[0].name, "sessionid_ss")
  assert.equal(hasLoginCookie(cookies), true)
})

test("cookieHeaderFromCookies 还原成请求头", () => {
  const header = cookieHeaderFromCookies([{ name: "a", value: "1" }, { name: "b", value: "2" }])
  assert.equal(header, "a=1; b=2")
})

test("readWebQuota 从网页接口折出 magpie 额度窗口", async () => {
  const calls = []
  const usage = await readWebQuota("sessionid=abc; ttwid=xyz", { fetcher: fakeFetcher(calls) })
  assert.ok(Array.isArray(usage.windows))
  assert.ok(usage.windows.length > 0, JSON.stringify(usage))
  const w = usage.windows[0]
  assert.equal(w.amount, 120)
  assert.equal(w.limit, 500)
  assert.equal(w.unit, "积分")
  assert.match(String(w.name), /豆包工作/)
  assert.equal(usage.plan, "豆包工作 Pro")
  // 请求带上了 Cookie
  const quotaCall = calls.find((c) => c.href.includes("quota/summary"))
  assert.match(String(quotaCall.headers.Cookie || quotaCall.headers.cookie), /sessionid=abc/)
})

test("readWebQuota 没有 sessionid 时直接说明原因", async () => {
  const usage = await readWebQuota("ttwid=only", { fetcher: fakeFetcher([]) })
  assert.match(usage.error, /sessionid/)
  assert.deepEqual(usage.windows, [])
})

test("readWebQuota 网页登录失效时报 signIn expired", async () => {
  const usage = await readWebQuota("sessionid=expired", {
    fetcher: fakeFetcher([], { status: 401 }),
  })
  assert.deepEqual(usage.windows, [])
  assert.ok(usage.error)
  assert.equal(usage.signIn, "expired")
})

test("网页 Cookie 存插件自己的 0600 文件，重登不丢", async () => {
  const { saveWebCookie, loadWebCookie, cookieFile } = await import("../src/webcookie.mjs")
  const fs = await import("node:fs")
  const dir = fs.mkdtempSync((await import("node:os")).tmpdir() + "/magpie-doubao-cookie-")
  process.env.MAGPIE_CONFIG_DIR = dir
  assert.equal(loadWebCookie(), "")
  assert.equal(saveWebCookie("sessionid=abc; ttwid=xyz"), true)
  assert.equal(loadWebCookie(), "sessionid=abc; ttwid=xyz")
  const mode = fs.statSync(cookieFile()).mode & 0o777
  assert.equal(mode.toString(8), "600")
  fs.rmSync(dir, { recursive: true, force: true })
})
