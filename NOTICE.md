# 第三方代码与归属

## miaocell/magpie-doubao-work-auth

`src/web-errors.mjs`、`src/web-quota-normalize.mjs` 以及 `src/webquota.mjs` 里的
请求/会话骨架，来自 [miaocell/magpie-doubao-work-auth](https://github.com/miaocell/magpie-doubao-work-auth)
（MIT License，Copyright (c) 2026 Doubao Work Magpie plugin contributors）。

借用的是「豆包网页接口 → magpie 额度结构」这一层：

- `ProviderError` / `upstreamError` 的错误码映射与风控文案
- `normalizeQuota`：把 `/alice/commerce/sale/subscription/quota/summary/` 的
  `window_limit_groups` 折成 magpie 的 `windows[]`
- 网页会话的固定参数（`aid=497858` 等）、Cookie jar、`/alice/user/launch` 设备标识

本插件没有沿用它的模型反代（`/chat/completion` 那条链路），调用仍走
`doubao acp serve`；额度只读、不发对话请求。

MIT 许可证原文见上游仓库的 `LICENSE`。
