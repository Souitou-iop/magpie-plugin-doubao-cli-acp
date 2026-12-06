# Changelog

## 0.2.8 — 2026-12-06

- 修：模型条目不再声明 `reasoning: false`。以前每个模型都说自己不思考，magpie
  因此不显示思考强度选择器；现在按 `doubao model list` 给的 `efforts` 写成
  `capabilities.reasoning` + `variants`（low / medium / high / xhigh / max），
  模型菜单里能选档位了。
- 修：请求里的思考强度除了读 `reasoning_effort` / `reasoning.effort`，也读
  magpie 网关的 `X-Magpie-Effort` 头，并折掉 `minimal`→`low` 这类别名；选中的
  档位真正通过 ACP `session/set_config_option` 设到豆包 CLI 的会话上。
- 未登录的兜底模型 `auto` 也带 low / medium / high 三档。

## 0.2.7 — 2026-12-05

- 发布改用 npm trusted publishing（OIDC）：workflow 不再需要 NPM_TOKEN，
  也不受 bypass-2FA token 2027-01 起不能发布的影响。
- npm job 用 Node 24（自带 npm 11，OIDC 发布需要 11.5.1+）。

## 0.2.6 — 2026-12-05

- provider 的 `api` 从自定义 scheme `doubao-cli://local` 改成
  `https://doubao-cli.invalid/v1`：magpie 网关会校验 provider 协议，自定义 scheme
  在部分路径上被拒成 `protocol must be http:, https: or s3:`。请求仍然全部由插件的
  fetch 接管，`.invalid` 是保留 TLD，不会被解析或连上。

## 0.2.5 — 2026-12-05

- 图标改用官方「豆包工作」App 的 1024px 原图：从 `DoubaoWork_Arm64_2.39.21.dmg`
  里的 `DoubaoWork.app/Contents/Resources/app.icns` 提取（挂载只读解包，不安装）。
  上一版用的是 work 页 76px favicon 放大，偏糊。

## 0.2.4 — 2026-12-05

- 图标换成「豆包工作」官方图标（doubao.com/work 的 `doubaowork_logo_76.png`）。
  上一版误用了豆包 App（红围巾）的图标——豆包和豆包工作是两个品牌图标。
  官方只发布 76px，插件里用 256px（LANCZOS 放大 + 轻微锐化）。

## 0.2.3 — 2026-12-05

- 图标换成官方「豆包 - 生活工作 AI 助手」App 图标（App Store 1024px 原图，
  `assets/icon.png`；data URI 用 512px 的 `assets/icon-512.png`）。

## 0.2.2 — 2026-12-05

- 额度下拉的提示写明「调用走 CLI」，避免误以为前两个选项只读额度。

## 0.2.1 — 2026-12-05

- 登录入口从四个收成两个：「扫码登录豆包 CLI」「用终端里已登录的账号」；
  额度改成入口里的一个下拉（打开浏览器授权 / 粘贴网页 Cookie / 不绑定额度）。
- 「粘贴」不再占用一个入口：选完后用 code 流程粘 `sessionid`，粘完点继续。
- 额度凭据改存插件自己的 `doubao-cli-webcookie.json`（0600）：重新登录选
  「不绑定额度」不会再冲掉已绑定的网页 Cookie。
- 没绑定时的提示改成新入口的说法。

## 0.2.0 — 2026-12-05

- 额度：新增 `auth.usage`，用豆包网页会话读 `/alice/commerce/...`，卡片和
  `magpie quota` 能看到套餐窗口；没绑网页 Cookie 时如实说明原因，不编百分比。
- 登录向导：一次登录同时完成「CLI 扫码」和「网页授权」，提供两种额度凭据方式：
  - 调起浏览器授权：临时 profile 启动 Chromium 系浏览器（含 Tabbit），CDP 读
    `sessionid`，用完即关、删临时目录；
  - 粘贴 Cookie：从浏览器开发者工具复制 `sessionid=…` 直接绑定。
- 进程被杀（重启/更新/强杀）时清扫残留登录浏览器；启动时回收 30 分钟前的陈旧
  临时 profile。
- macOS 浏览器发现改为扫描 bundle 的 `Contents/MacOS`，跳过 `launcher` 这类
  会转发给已运行实例的壳程序。
- 看护进程：宿主被强杀时由独立进程收掉登录浏览器和临时目录。
- 额度解析部分借用 `miaocell/magpie-doubao-work-auth`（MIT），见 `NOTICE.md`。

## 0.1.2 — 2026-12-05

- 模型默认改用 OpenAI Responses 协议（`@ai-sdk/openai`），插件实现 `/v1/responses`
  的流式事件；同时保留 `/v1/chat/completions` 兼容路径，可用 `protocol: "chat"` 切回。

## 0.1.1 — 2026-12-05

- 扫码登录改成 `method: "auto"` + 轮询 `doubao auth status`：扫码确认后自动完成，
  不再弹出验证码/ok 输入框。
- 已登录时选择扫码方式会立即完成，不生成二维码。

## 0.1.0 — 2026-12-05

首个版本。

- 通过 `doubao acp serve`（ACP v1，JSON-RPC over stdio）把豆包 CLI 接成 magpie 的
  `doubao-cli` 供应商。
- 账号模型目录来自 `doubao model list --json`，未登录时提供 `auto` 兜底模型。
- 每个 magpie conversation 对应一个 ACP session，支持多轮上下文与流式输出。
- 处理 ACP 的 `session/request_permission`、`fs/read_text_file`、
  `fs/write_text_file`。
- 登录由 `doubao login` 维护；插件支持扫码登录和「使用已登录的 CLI」两种方式。
- 附带纯函数测试、mock ACP 端到端测试和只读 live probe。
