// 豆包 CLI（ACP）· magpie 供应商插件
//
// ═══════════════════════════════════════════════════════════════════════
// 这个插件做什么
// ═══════════════════════════════════════════════════════════════════════
//
// 传统「反代 doubao」是抓豆包工作/豆包网页的 HTTP 接口，再翻译成
// OpenAI Chat Completions。问题是模型本身活在豆包云端，服务端会告诉它
// “你在 /home/user/Doubao/chats/… 的云端沙箱里”，所以它不会、也不能
// 操作你本机的项目。
//
// 这个插件换了一条路：在本机启动官方 `doubao acp serve`，用 ACP v1
// （JSON-RPC over stdio）把豆包 CLI 这个完整的本地 agent 接进 magpie。
// 模型仍然是豆包的模型，但执行工具的是本机 CLI，cwd 就是 magpie 传来的
// 工作目录，因此读写文件、跑命令都发生在你本机。
//
//   magpie / Codex / Claude Code
//        │  OpenAI Chat Completions
//        ▼
//   本插件（Auth + Provider）
//        │  ACP v1 JSON-RPC（stdin/stdout）
//        ▼
//   doubao acp serve  ── 豆包模型 + 本地工具（read/edit/exec）
//
// ═══════════════════════════════════════════════════════════════════════
// 关键约定
// ═══════════════════════════════════════════════════════════════════════
//
// 1. config.models 必须非空：未登录时也要有 `auto`，否则卡片显示 0 models。
// 2. authorize() 立刻返回；真正等登录的是 callback()，否则 magpie 会死锁。
// 3. 入口只导出工厂；helper 全在 src/ 里（`_pure` 是唯一例外）。
// 4. doubao CLI 的登录态由 CLI 自己维护（`doubao login`），插件只检查状态。
// 5. 一个插件实例共用一个 `doubao acp serve` 进程；每个 magpie conversation
//    对应一个 ACP session，session 内有豆包 CLI 自己的上下文。

import { pathToFileURL } from "node:url"
import {
  API_BASE,
  DEFAULT_CLI_FIRST_EVENT_TIMEOUT_MS,
  DEFAULT_CLI_IDLE_TIMEOUT_MS,
  DEFAULT_CLI_MAX_CONCURRENCY,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MODEL_ID,
  DEFAULT_OUTPUT_TOKENS,
  DEFAULT_PROMPT_TIMEOUT_MS,
  MODEL_CACHE_TTL_MS,
  NPM,
  NPM_CHAT,
  NPM_RESPONSES,
  PROVIDER,
  PROVIDER_NAME,
  VERSION_CACHE_TTL_MS,
} from "./src/constants.mjs"
import { ICON } from "./src/identity.mjs"
import {
  checkAuth,
  cliVersion,
  findDoubaoBinary,
  installDoubao,
  listModels,
  LoginRequiredError,
  startLogin,
  waitForAuth,
} from "./src/cli.mjs"
import { registerPool } from "./src/acp.mjs"
import { HybridPool } from "./src/cli-pool.mjs"
import { createFetch, chatHeaders } from "./src/chat.mjs"
import { launchLoginBrowser, setBrowserPath, waitForLoginCookies } from "./src/browser-login.mjs"
import { cookieHeaderFromCookies, readWebQuota } from "./src/webquota.mjs"
import { loadWebCookie, saveWebCookie } from "./src/webcookie.mjs"
import { modelsMap, staticModels } from "./src/pure.mjs"

const modelCache = new Map() // binary path -> { at, models }
const versionCache = new Map() // binary path -> { at, version }

function positive(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

/** 允许 0：0 表示「关掉这项超时」 */
function nonNegative(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

function normalizeSettings(options = {}) {
  // 前四个是插件/Codex 的档位命名；后三个是 doubao CLI 的原生取值。
  // 两者都接受，最终都会经 cliPermissionMode() 映射成 CLI 认的值。
  const permissionModes = new Set([
    "default", "auto", "plan", "bypass_permissions",
    "ask_always", "ask_risky", "always_allow",
  ])
  const approveModes = new Set(["none", "read", "workspace", "all"])
  return {
    binPath: typeof options?.binPath === "string" ? options.binPath.trim() : "",
    browserPath: typeof options?.browserPath === "string" ? options.browserPath.trim() : "",
    cwd: typeof options?.cwd === "string" && options.cwd.trim() ? options.cwd.trim() : "",
    permissionMode: permissionModes.has(options?.permissionMode) ? options.permissionMode : "auto",
    autoApprove: approveModes.has(options?.autoApprove) ? options.autoApprove : "workspace",
    allowDelete: options?.allowDelete === true,
    effort: typeof options?.effort === "string" ? options.effort.trim() : "",
    model: typeof options?.model === "string" ? options.model.trim() : "",
    protocol: options?.protocol === "chat" ? "chat" : "responses",
    npm: options?.protocol === "chat" ? NPM_CHAT : NPM_RESPONSES,
    webCookie: typeof options?.webCookie === "string" ? options.webCookie.trim() : "",
    contextWindow: positive(options?.contextWindow, DEFAULT_CONTEXT_WINDOW),
    outputTokens: positive(options?.outputTokens, DEFAULT_OUTPUT_TOKENS),
    idleTimeoutMs: positive(options?.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS),
    promptTimeoutMs: positive(options?.promptTimeoutMs, DEFAULT_PROMPT_TIMEOUT_MS),
    // 两级看门狗：0 表示关掉（老用户没有这两个选项时用默认值）
    cliFirstEventTimeoutMs: nonNegative(
      options?.cliFirstEventTimeoutMs,
      DEFAULT_CLI_FIRST_EVENT_TIMEOUT_MS,
    ),
    cliIdleTimeoutMs: nonNegative(options?.cliIdleTimeoutMs, DEFAULT_CLI_IDLE_TIMEOUT_MS),
    cliMaxConcurrency: positive(options?.cliMaxConcurrency, DEFAULT_CLI_MAX_CONCURRENCY),
    maxPromptChars: positive(options?.maxPromptChars, 240_000),
  }
}

function successAccount(status, { webCookie = "" } = {}) {
  return {
    type: "success",
    access: "doubao-cli-local",
    // CLI 自己续登录；这里不造假 refresh token。expires 只用于避免
    // magpie 每次请求都以为账号过期。
    expires: Date.now() + 365 * 24 * 3600_000,
    accountId: status.accountId || status.userId || "豆包 CLI",
    uid: status.userId || "doubao-cli",
    ...(webCookie ? { metadata: { webCookie } } : {}),
  }
}

function describeLoginError(error, binary) {
  if (!binary) {
    return [
      "没有找到 doubao CLI。",
      "请先安装：npm install -g @bytedance/doubao-cli --allow-scripts=@bytedance/doubao-cli",
      "或在插件选项里设置 binPath 指向 doubao 可执行文件。",
    ].join("\n")
  }
  return String(error?.message ?? error)
}

export const DoubaoAcpPlugin = async (ctx = {}, options = {}) => {
  const settings = normalizeSettings(options)
  const log = (message, level = "info") => {
    try {
      ctx?.client?.app?.log?.({ service: PROVIDER, level, message })
    } catch {
      // 没有日志通道就算了
    }
  }

  setBrowserPath(settings.browserPath)
  let binary = findDoubaoBinary({ explicit: settings.binPath })
  // HybridPool：优先 `doubao acp serve`；遇到 2.41.1 上 session/new 的
  // `-32603 invalid argument` 这类链路级故障时，自动落到 `doubao -p`。
  const pool = registerPool(new HybridPool({ binary, settings, log }))

  const refreshBinary = () => {
    const found = findDoubaoBinary({ explicit: settings.binPath })
    if (found) binary = found
    return binary
  }

  const cachedModels = async ({ force = false } = {}) => {
    const target = refreshBinary()
    if (!target) throw new LoginRequiredError("没有找到 doubao CLI")
    const hit = modelCache.get(target.path)
    if (!force && hit && Date.now() - hit.at < MODEL_CACHE_TTL_MS) return hit.models
    const models = await listModels(target)
    modelCache.set(target.path, { at: Date.now(), models })
    return models
  }

  const cachedVersion = async () => {
    const target = refreshBinary()
    if (!target) return ""
    const hit = versionCache.get(target.path)
    if (hit && Date.now() - hit.at < VERSION_CACHE_TTL_MS) return hit.version
    const version = await cliVersion(target).catch(() => "")
    versionCache.set(target.path, { at: Date.now(), version })
    return version
  }

  const afterLogin = async (target) => {
    if (target?.path) modelCache.delete(target.path)
    // 登录/退出后 doubao ACP 要求重启连接；顺手把旧进程收掉
    await pool.dispose().catch(() => {})
  }
  const beginCliLogin = async (target) => {
    const status = await checkAuth(target).catch(() => null)
    if (status?.loggedIn) return { status, login: null }
    const login = await startLogin(target)
    return { status: null, login }
  }

  const qrInstructions = (login) => [
    "已生成豆包 CLI 登录二维码，并尝试用系统默认看图应用打开。",
    "请用豆包 App 扫码并在手机上确认；确认后会自动完成登录，无需输入。",
    `二维码文件：${login.qrPath}`,
    "",
    "如果二维码没有自动打开，手动打开上面的文件即可。",
  ].join("\n")

  // 登录方式只有两个维度，用一个下拉问清额度，而不是摆四个并列按钮：
  //   扫码登录（需要 CLI 二维码） / 用终端已登录的账号
  //   额度：浏览器授权 / 粘贴 Cookie / 不绑
  const QUOTA_PROMPTS = [
    {
      type: "select",
      key: "quota",
      message: "额度怎么绑定？",
      messages: { zh: "额度怎么绑定？", "zh-TW": "額度怎麼綁定？", ja: "使用量の取得方法" },
      options: [
        {
          label: "打开浏览器授权（推荐）",
          value: "browser",
          hint: "调用走 CLI，额度用临时浏览器窗口取，两样一起完成",
          hints: { zh: "调用走 CLI，额度用临时浏览器窗口取，两样一起完成", "zh-TW": "呼叫走 CLI，額度用臨時瀏覽器視窗取，兩樣一起完成" },
          labels: { zh: "打开浏览器授权（推荐）", "zh-TW": "開啟瀏覽器授權（推薦）", ja: "ブラウザで認可（推奨）" },
        },
        {
          label: "粘贴网页 Cookie",
          value: "paste",
          hint: "调用走 CLI，额度用你浏览器里的 sessionid，两样一起完成",
          hints: { zh: "调用走 CLI，额度用你浏览器里的 sessionid，两样一起完成", "zh-TW": "呼叫走 CLI，額度用你瀏覽器裡的 sessionid，兩樣一起完成" },
          labels: { zh: "粘贴网页 Cookie", "zh-TW": "貼上網頁 Cookie", ja: "Cookie を貼り付け" },
        },
        {
          label: "不绑定额度",
          value: "none",
          hint: "只登录调用，额度卡片不显示",
          hints: { zh: "只登录调用，额度卡片不显示", "zh-TW": "只登入呼叫，額度卡片不顯示" },
          labels: { zh: "不绑定额度", "zh-TW": "不綁定額度", ja: "使用量なし" },
        },
      ],
    },
  ]

  /**
   * 一次登录：先确认 CLI 登录，再按选择绑定额度。
   * started.login 存在时是本次新开的扫码流程，结束时必须停掉。
   */
  const startSignIn = async ({ target, started, inputs, signal }) => {
    const quota = ["browser", "paste", "none"].includes(inputs?.quota) ? inputs.quota : "browser"
    const given = String(inputs?.webCookie || "").trim()

    // 「粘贴」时不用 prompt 里的第二个输入框（老版本 magpie 不支持 when，
    // 会把它问在所有选项上），改用 code 流程：选完再粘，粘完点继续。
    const needPaste = quota === "paste" && !given

    let browser = null
    if (quota === "browser") {
      try {
        browser = await launchLoginBrowser()
      } catch (error) {
        started.login?.stop?.()
        return { type: "failed", error: `${String(error?.message || error)}。可以改选「粘贴网页 Cookie」。` }
      }
    }

    const qrUrl = started.login ? pathToFileURL(started.login.qrPath).href : ""
    const quotaLine = quota === "browser"
      ? "已打开豆包登录页：在浏览器里登录后会自动读取额度。"
      : quota === "paste"
        ? "下一步粘贴豆包网页 Cookie（sessionid=…）。"
        : "不绑定额度：只完成调用登录。"

    return {
      url: qrUrl,
      instructions: [
        started.login
          ? qrInstructions(started.login)
          : `使用终端里已登录的账号：${started.status?.accountId || started.status?.userId || "当前账号"}`,
        "",
        quotaLine,
      ].join("\n"),
      method: needPaste ? "code" : "auto",
      ...(needPaste ? { placeholder: "sessionid=…（开发者工具 → Application → Cookies）" } : {}),
      opened: false,
      async callback(code, { signal: cbSignal } = {}) {
        const useSignal = cbSignal || signal
        try {
          let webCookie = ""
          if (quota === "paste") {
            webCookie = given || String(code || "").trim()
            if (!webCookie) return { type: "failed", error: "没有收到网页 Cookie，请重新登录并粘贴 sessionid。" }
            const checked = await readWebQuota(webCookie, { signal: useSignal }).catch((error) => ({ error: String(error?.message || error) }))
            if (checked?.error) return { type: "failed", error: `网页 Cookie 不可用：${checked.error}` }
            saveWebCookie(webCookie)
          }

          const status = started.status || await waitForAuth(target, { signal: useSignal, timeoutMs: 10 * 60_000 })
          if (!status?.loggedIn) return { type: "failed", error: "CLI 扫码没有完成，请重新发起登录。" }

          if (quota === "browser") {
            const cookies = await waitForLoginCookies(browser, { signal: useSignal, timeoutMs: 10 * 60_000 })
            if (!cookies?.length) return { type: "failed", error: "网页登录没有完成（没读到 sessionid）。" }
            webCookie = cookieHeaderFromCookies(cookies)
            const checked = await readWebQuota(webCookie, { signal: useSignal }).catch((error) => ({ error: String(error?.message || error) }))
            if (checked?.error) return { type: "failed", error: `额度接口读取失败：${checked.error}` }
            saveWebCookie(webCookie)
          }

          await afterLogin(target)
          return successAccount(status, { webCookie })
        } finally {
          started.login?.stop?.()
          await browser?.close?.().catch?.(() => {})
        }
      },
    }
  }

  return {
    // ═══ ① provider 声明 ═════════════════════════════════════════
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: settings.npm,
        api: API_BASE,
        models: staticModels({ contextWindow: settings.contextWindow, outputTokens: settings.outputTokens, npm: settings.npm }),
      }
      if (!cfg.provider[PROVIDER].models || Object.keys(cfg.provider[PROVIDER].models).length === 0) {
        cfg.provider[PROVIDER].models = staticModels({
          contextWindow: settings.contextWindow,
          outputTokens: settings.outputTokens,
          npm: settings.npm,
        })
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 2,
      single: true,

      // magpie 的插件宿主要求：CLI 不存在时可以先安装
      cli: {
        name: "豆包 CLI",
        installed: () => Boolean(findDoubaoBinary({ explicit: settings.binPath })),
        install: async ({ signal } = {}) => {
          await installDoubao({ signal })
          refreshBinary()
        },
        manual: "npm install -g @bytedance/doubao-cli --allow-scripts=@bytedance/doubao-cli",
      },

      methods: [
        {
          // 两个维度收进一个下拉：登录方式（扫码 / 已登录）+ 额度来源（浏览器 / 粘贴 / 不绑）。
          // 之前四个并列按钮把这两个维度混在一起，选哪个都要先想一遍。
          type: "oauth",
          label: "扫码登录豆包 CLI",
          labels: {
            zh: "扫码登录豆包 CLI",
            "zh-TW": "掃碼登入豆包 CLI",
            ja: "豆包 CLI を QR でログイン",
          },
          prompts: QUOTA_PROMPTS,
          async authorize(inputs, { signal } = {}) {
            const target = refreshBinary()
            if (!target) return { type: "failed", error: describeLoginError(null, null) }
            let started
            try {
              started = await beginCliLogin(target)
            } catch (error) {
              return { type: "failed", error: describeLoginError(error, target) }
            }
            return startSignIn({ target, started, inputs, signal })
          },
        },
        {
          type: "oauth",
          label: "用终端里已登录的账号",
          labels: {
            zh: "用终端里已登录的账号",
            "zh-TW": "用終端機已登入的帳號",
            ja: "ターミナルでログイン済みのアカウント",
          },
          prompts: QUOTA_PROMPTS,
          async authorize(inputs, { signal } = {}) {
            const target = refreshBinary()
            if (!target) return { type: "failed", error: describeLoginError(null, null) }
            const status = await checkAuth(target).catch(() => null)
            if (!status?.loggedIn) {
              return { type: "failed", error: "终端里没有已登录的豆包 CLI。先在终端运行 `doubao login`，或改用「扫码登录豆包 CLI」。" }
            }
            return startSignIn({ target, started: { status, login: null }, inputs, signal })
          },
        },
      ],

      // ═══ ② 请求接管 ═══════════════════════════════════════════
      async loader(getAuth) {
        const auth = await getAuth()
        if (!auth) return {}
        const target = refreshBinary()
        if (!target) {
          throw Object.assign(new Error(describeLoginError(null, null)), { signIn: "expired" })
        }
        // 把最新的 binary 换进 pool（安装后可能从 npm 路径变成 native 路径）
        pool.binary = target
        return {
          baseURL: API_BASE,
          apiKey: "doubao-cli-local",
          headers: {},
          fetch: createFetch({ getAuth, pool, settings, log }),
        }
      },

      // ═══ ③ 额度 ═══════════════════════════════════════════════
      //
      // 额度走的是豆包网页接口（/alice/commerce/...），需要网页 sessionid
      // Cookie；CLI 的扫码登录是设备会话，两套凭据分开。这里只读网页 Cookie，
      // 不发模型请求。没绑定网页 Cookie 时如实说"读不到"，不编百分比。
      async usage(getAuth) {
        const auth = await getAuth()
        if (!auth) return { error: "未登录", windows: [] }
        const cookie = String(auth?.metadata?.webCookie || loadWebCookie() || settings.webCookie || "").trim()
        if (!cookie) {
          return {
            error: "未绑定豆包网页 Cookie。重新登录，额度选「打开浏览器授权」或「粘贴网页 Cookie」。",
            windows: [],
          }
        }
        try {
          return await readWebQuota(cookie)
        } catch (error) {
          const message = String(error?.message || error)
          if (error?.signIn === "expired" || /401|登录态已失效/.test(message)) {
            return { error: "豆包网页登录已失效，请重新绑定网页 Cookie", windows: [], signIn: "expired" }
          }
          return { error: message.slice(0, 300), windows: [] }
        }
      },
    },

    // ═══ ③ 每个账号的模型目录 ═══════════════════════════════════
    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const fallback = () => staticModels({ contextWindow: settings.contextWindow, outputTokens: settings.outputTokens, npm: settings.npm })
        if (!auth) return fallback()
        try {
          const models = await cachedModels()
          return modelsMap(models, { contextWindow: settings.contextWindow, outputTokens: settings.outputTokens, npm: settings.npm })
        } catch (error) {
          if (error instanceof LoginRequiredError || error?.code === "login_required") {
            return fallback()
          }
          log(`读取豆包模型列表失败：${error?.message ?? error}`, "warning")
          return fallback()
        }
      },
    },

    // ═══ ④ 每请求加会话头 ═══════════════════════════════════════
    "chat.headers": async (input, output) => {
      if ((input?.model?.providerID ?? input?.provider?.info?.id) !== PROVIDER) return
      chatHeaders(input, output)
    },
  }
}

// 供测试引用（入口不能导出 helper 函数，否则会被当插件工厂调用）
export const _pure = {
  PROVIDER,
  NPM,
  PROVIDER_NAME,
  DEFAULT_MODEL_ID,
  staticModels,
  modelsMap,
  normalizeSettings,
}
