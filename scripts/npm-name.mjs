#!/usr/bin/env node
// 打印 npm 发布名。package.json 的 name 就是 npm 名；保留这个脚本是为了
// release.yml 的统一入口（与 today-auth 的发布流程兼容）。
import { readFileSync } from "node:fs"

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
process.stdout.write(`${pkg.name}\n`)
