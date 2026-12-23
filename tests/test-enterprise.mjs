// 企业版（issue #20）离线回归：enterpriseBase 校验、Cookie 域、企业席位的
// 请求头 / usage / checkin 分支，以及个人席位行为不变的对照。全部 mock fetch，不联网。
import { DuMatePlugin, _internal } from "../index.mjs"
import { mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const ok = (n, extra = "") => console.log(`  PASS ${n}${extra ? " · " + extra : ""}`)
const fail = (n, e) => { console.error(`  FAIL ${n}:`, e?.message ?? e); process.exitCode = 1 }

const dir = join(tmpdir(), "dumate-enterprise-test-" + process.pid)
mkdirSync(dir, { recursive: true })
const GW = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"
const ENT_BASE = "https://acme.dumate.cn"

console.log("[E1] enterpriseBaseOf：只接受 https + dumbate.cn 裸主机名")
try {
  if (_internal.enterpriseBaseOf({}) !== "") throw new Error("未配置应返回空")
  if (_internal.enterpriseBaseOf({ enterpriseBase: "https://acme.dumate.cn" }) !== "https://acme.dumate.cn") throw new Error("合法值被拒")
  for (const bad of ["http://acme.dumate.cn", "https://evil.com", "https://acme.dumate.cn/app", "https://acme.dumate.cn:8443", "javascript:https://acme.dumate.cn"]) {
    if (_internal.enterpriseBaseOf({ enterpriseBase: bad }) !== "") throw new Error(`非法值未被拒: ${bad}`)
  }
  ok("五类非法值全部拒绝，合法值保留")
} catch (e) { fail("base 校验", e) }

console.log("[E2] parseCookieString 支持指定域，企业 Cookie 不被当 console Cookie")
try {
  const baidu = _internal.parseCookieString("a=1; b=2")
  if (baidu[0].domain !== ".baidu.com") throw new Error("默认域被改")
  const ent = _internal.parseCookieString("x=1; y=2", ".acme.dumate.cn")
  if (ent[0].domain !== ".acme.dumate.cn") throw new Error("企业域未生效")
  ok("默认 .baidu.com，企业可传自己的域")
} catch (e) { fail("cookie 域", e) }

console.log("[E3] 企业席位 loader：走企业 token 端点、带 enterprise 标记、不含个人端点请求")
try {
  const realFetch3 = globalThis.fetch
  const loaderCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input?.url ?? ""
    if (url === `${ENT_BASE}/api/dumate-enterprise/app/v1/user_token`) {
      return new Response(JSON.stringify({ token: "ent-tok", expiredAt: new Date(Date.now() + 3600e3).toISOString() }), { status: 200 })
    }
    if (url.includes("dumate-svc")) {
      loaderCalls.push({ url, headers: new Headers(init?.headers ?? {}) })
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200, headers: { "Content-Type": "application/json" } })
    }
    throw new Error("意外请求: " + url)
  }
  const plugin = await DuMatePlugin({ directory: dir })
  const seat = {
    type: "oauth",
    cookies: [{ name: "ent_sessionid", value: "v", domain: ".acme.dumate.cn" }],
    enterprise: true,
    enterpriseBase: ENT_BASE,
    accountId: "ent:tenant-1",
    source: "enterprise",
    name: "企业租户",
  }
  const loader = await plugin.auth.loader(async () => seat)
  const r = await loader.fetch(GW, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "model-text", messages: [{ role: "user", content: "hi" }] }) })
  if (r.status !== 200) throw new Error("HTTP " + r.status)
  const call = loaderCalls[0]
  if (!call) throw new Error("聊天请求未捕获")
  if (call.headers.get("x-dumate-prd-source") !== "enterprise") throw new Error("缺少 enterprise 标记")
  if (call.headers.get("authorization") !== "Bearer ent-tok") throw new Error("未使用企业 token: " + call.headers.get("authorization"))
  globalThis.fetch = realFetch
  ok("企业 token + enterprise 标记 + 企业端点，无个人端点请求")
} catch (e) { globalThis.fetch = realFetch3; fail("企业 loader", e) }

console.log("[E4] 企业席位缺 enterpriseBase：loader 直接 401 引导重登")
try {
  const plugin = await DuMatePlugin({ directory: dir })
  const seat = {
    type: "oauth",
    cookies: [{ name: "ent_sessionid", value: "v", domain: ".acme.dumate.cn" }],
    enterprise: true,
    source: "enterprise",
  }
  const loader = await plugin.auth.loader(async () => seat)
  const r = await loader.fetch(GW, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
  if (r.status !== 401) throw new Error("HTTP " + r.status)
  if (r.headers.get("x-magpie-sign-in") !== "expired") throw new Error("缺 signIn=expired")
  ok("缺 base → 401 + signIn=expired，不发出任何上游请求")
} catch (e) { fail("缺 base", e) }

console.log("[E5] usage：企业席位用工作台 /user 探活，返回企业卡")
try {
  const realFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input?.url ?? ""
    if (url === `${ENT_BASE}/api/dumate-enterprise/app/v1/user`) {
      return new Response(JSON.stringify({ result: { displayName: "张三", tenantName: "示例租户", tenantId: "t1" } }), { status: 200 })
    }
    throw new Error("意外请求: " + url)
  }
  const plugin = await DuMatePlugin({ directory: dir })
  const seat = { type: "oauth", cookies: [{ name: "ent_sessionid", value: "v", domain: ".acme.dumate.cn" }], enterprise: true, enterpriseBase: ENT_BASE, name: "企业租户" }
  const u = await plugin.auth.usage(async () => seat)
  globalThis.fetch = realFetch
  if (u.plan !== "企业版 · 示例租户") throw new Error("plan 不对: " + u.plan)
  if (u.user !== "张三") throw new Error("user 不对: " + u.user)
  if (u.balance !== "资源点见企业管理后台") throw new Error("balance 不对: " + u.balance)
  if (u.signIn !== "kept") throw new Error("signIn 应为 kept")
  ok("usage 探活成功，返回企业版卡片")
} catch (e) { fail("usage 企业", e) }

console.log("[E6] checkin：企业席位直接 inactive，不发任何请求")
try {
  const plugin = await DuMatePlugin({ directory: dir })
  const seat = { type: "oauth", cookies: [{ name: "ent_sessionid", value: "v", domain: ".acme.dumate.cn" }], enterprise: true, enterpriseBase: ENT_BASE, name: "企业租户" }
  const c = await plugin.auth.checkin(async () => seat)
  if (c.outcome !== "inactive") throw new Error("outcome 不对: " + c.outcome)
  if (!c.message.includes("企业版")) throw new Error("消息不对: " + c.message)
  ok("企业版不支持个人签到，原样返回 inactive")
} catch (e) { fail("checkin 企业", e) }

console.log("[E7] 个人席位行为不变：使用个人 token 端点并带 personal 标记")
try {
  const loaderCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input?.url ?? ""
    if (url.includes("/api/dumate/app/token/get")) {
      return new Response(JSON.stringify({ code: 0, result: { token: "per-tok", expired_at: new Date(Date.now() + 3600e3).toISOString() } }), { status: 200 })
    }
    if (url.includes("dumate-svc")) {
      loaderCalls.push({ headers: new Headers(init?.headers ?? {}) })
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200, headers: { "Content-Type": "application/json" } })
    }
    throw new Error("意外请求: " + url)
  }
  const plugin = await DuMatePlugin({ directory: dir })
  const seat = { type: "oauth", cookies: [{ name: "bce-sessionid", value: "v", domain: ".baidu.com" }], source: "manual", accountId: "acc-1", name: "用户甲" }
  const loader = await plugin.auth.loader(async () => seat)
  const r = await loader.fetch(GW, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "model-text", messages: [{ role: "user", content: "hi" }] }) })
  if (r.status !== 200) throw new Error("HTTP " + r.status)
  if (loaderCalls[0].headers.get("x-dumate-prd-source") !== "personal") throw new Error("个人席位应带 personal")
  globalThis.fetch = realFetch
  ok("个人路径仍走个人 token 与 personal 标记")
} catch (e) { fail("个人对照", e) }

rmSync(dir, { recursive: true, force: true })
console.log(process.exitCode ? "\n== 有失败项 ==" : "\n== 全部通过 ==")
