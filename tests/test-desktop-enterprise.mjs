// 企业版桌面登录态复用：auth.json 的 activeProviderType=enterprise 时，
// 桌面登录方法必须带上 enterprise/enterpriseBase 与独立的 ent: accountId，
// 并只把企业域 Cookie 发往工作台；个人版桌面路径保持原样。全部 mock fetch。
import { DuMatePlugin, _internal } from "../index.mjs"
import { mkdirSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createCipheriv, randomBytes } from "node:crypto"

const ok = (n) => console.log(`  PASS ${n}`)
const fail = (n, e) => { console.error(`  FAIL ${n}:`, e?.stack ?? e?.message ?? e); process.exitCode = 1 }
const sandbox = join(tmpdir(), "dumate-desktop-enterprise-" + process.pid)
rmSync(sandbox, { recursive: true, force: true })
mkdirSync(sandbox, { recursive: true })

const ENT_BASE = "https://acme.dumate.cn"

function makeAuth(dir, { enterprise = true, cookies } = {}) {
  mkdirSync(dir, { recursive: true })
  const key = randomBytes(32), iv = randomBytes(12)
  const payload = JSON.stringify(cookies ?? [
    { name: "CASTGC", value: "tgt", domain: "pass.acme.dumate.cn" },
    { name: "dumate_enterprise_sessionid", value: "sid", domain: "acme.dumate.cn" },
  ])
  const c = createCipheriv("aes-256-gcm", key, iv)
  const ct = Buffer.concat([c.update(payload, "utf8"), c.final()])
  writeFileSync(join(dir, "auth.json"), JSON.stringify({
    cookies: Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64"),
    activeProviderType: enterprise ? "enterprise" : "personal",
    enterpriseApiBaseUrl: ENT_BASE,
    activeProfileId: "p1",
    accountProfiles: [{ profileId: "p1", bceAccountId: "acc-ent-1", displayName: "张三" }],
  }))
  writeFileSync(join(dir, ".cookie-key"), key)
}

console.log("[D1] 企业版 auth.json → 桌面登录返回 enterprise 标记与 ent: 账号")
try {
  const dir = join(sandbox, "ent")
  makeAuth(dir)
  process.env.DUMATE_USER_DATA_DIR = dir
  const realFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init = {}) => {
    seen.push({ url: String(url), cookie: new Headers(init.headers ?? {}).get("cookie") ?? "" })
    if (String(url) === `${ENT_BASE}/api/dumate-enterprise/app/v1/user`) {
      return new Response(JSON.stringify({ result: { displayName: "张三", tenantId: "tenant-1", bceAccountId: "acc-ent-1" } }), { status: 200 })
    }
    throw new Error("意外请求: " + url)
  }
  try {
    const hooks = await DuMatePlugin({ directory: dir }, { enterpriseBase: ENT_BASE })
    const flow = await hooks.auth.methods[0].authorize()
    const r = await flow.callback()
    if (r.type !== "success") throw new Error(JSON.stringify(r).slice(0, 200))
    if (r.enterprise !== true) throw new Error("缺 enterprise:true")
    if (r.enterpriseBase !== ENT_BASE) throw new Error("缺 enterpriseBase")
    if (r.accountId !== "ent:tenant-1") throw new Error("accountId=" + r.accountId)
    if (r.name !== "张三") throw new Error("name=" + r.name)
    if (r.source !== "desktop") throw new Error("source=" + r.source)
    if (!seen[0] || !seen[0].url.startsWith(ENT_BASE)) throw new Error("未探企业 user 端点")
    if (!seen[0].cookie.includes("dumate_enterprise_sessionid=")) throw new Error("未带企业会话 cookie")
    if (seen[0].cookie.includes("CASTGC=")) throw new Error("非企业域 cookie 被发往工作台")
    ok("企业桌面 seat: ent:tenant-1 / 企业域 cookie 过滤正确")
  } finally { globalThis.fetch = realFetch }
} catch (e) { fail("企业桌面登录", e) }

console.log("[D2] 企业桌面登录探活失败 → failed，不落半截 seat")
try {
  const dir = join(sandbox, "ent-fail")
  makeAuth(dir)
  process.env.DUMATE_USER_DATA_DIR = dir
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response("<html>login</html>", { status: 200 })
  try {
    const hooks = await DuMatePlugin({ directory: dir }, { enterpriseBase: ENT_BASE })
    const flow = await hooks.auth.methods[0].authorize()
    const r = await flow.callback()
    if (r.type !== "failed") throw new Error("应失败，得到 " + r.type)
    if (!r.error.includes("企业版")) throw new Error("错误信息未指向企业版: " + r.error)
    ok("探活失败返回 failed")
  } finally { globalThis.fetch = realFetch }
} catch (e) { fail("企业探活失败", e) }

console.log("[D3] 个人版 auth.json → 桌面登录不带 enterprise 字段")
try {
  const dir = join(sandbox, "personal")
  makeAuth(dir, { enterprise: false })
  process.env.DUMATE_USER_DATA_DIR = dir
  const hooks = await DuMatePlugin({ directory: dir }, { enterpriseBase: ENT_BASE })
  const flow = await hooks.auth.methods[0].authorize()
  const r = await flow.callback()
  if (r.type !== "success") throw new Error(JSON.stringify(r).slice(0, 200))
  if (r.enterprise) throw new Error("个人版误带 enterprise")
  if (String(r.accountId).startsWith("ent:")) throw new Error("个人版误用 ent: 账号")
  ok("个人版桌面路径不变")
} catch (e) { fail("个人版桌面登录", e) }

console.log("[D4] 企业 seat refresh 保留 enterprise/enterpriseBase 与稳定 ent: 账号")
try {
  const dir = join(sandbox, "refresh")
  makeAuth(dir, {
    cookies: [
      { name: "dumate_enterprise_sessionid", value: "sid-new", domain: "acme.dumate.cn" },
      { name: "CASTGC", value: "tgt", domain: "pass.acme.dumate.cn" },
    ],
  })
  process.env.DUMATE_USER_DATA_DIR = dir
  const hooks = await DuMatePlugin({ directory: dir }, { enterpriseBase: ENT_BASE })
  const auth = {
    type: "oauth", source: "desktop", enterprise: true, enterpriseBase: ENT_BASE,
    accountId: "ent:tenant-1", name: "张三",
    cookies: [{ name: "dumate_enterprise_sessionid", value: "sid-old", domain: "acme.dumate.cn" }],
  }
  const next = await hooks.auth.refresh(auth)
  if (!next) throw new Error("应返回新 cookie")
  if (next.enterprise !== true || next.enterpriseBase !== ENT_BASE) throw new Error("refresh 丢了企业字段")
  if (next.accountId !== "ent:tenant-1") throw new Error("accountId 变了: " + next.accountId)
  if (!next.cookies.some((c) => c.value === "sid-new")) throw new Error("未换上新 cookie")
  ok("refresh 保留企业标记与稳定账号")
} catch (e) { fail("企业 refresh", e) }

console.log("[D5] 未配置 enterpriseBase 时从 auth.json 的 enterpriseApiBaseUrl 取（仍需 *.dumate.cn）")
try {
  const dir = join(sandbox, "fallback")
  makeAuth(dir)
  process.env.DUMATE_USER_DATA_DIR = dir
  const r = _internal.readDesktopLogin()
  if (r?.enterpriseBase !== ENT_BASE) throw new Error("enterpriseBase=" + r?.enterpriseBase)
  const bad = join(sandbox, "badhost")
  makeAuth(bad)
  const a = JSON.parse((await import("node:fs")).readFileSync(join(bad, "auth.json"), "utf8"))
  a.enterpriseApiBaseUrl = "https://evil.example.com"
  writeFileSync(join(bad, "auth.json"), JSON.stringify(a))
  process.env.DUMATE_USER_DATA_DIR = bad
  const rb = _internal.readDesktopLogin()
  if (rb?.enterpriseBase !== "") throw new Error("非 dumate.cn 域名未被拒")
  ok("回退读取 auth.json 且校验域名")
} catch (e) { fail("enterpriseBase 回退", e) }

rmSync(sandbox, { recursive: true, force: true })

console.log("[D6] 企业 seat 拉 /models 必带 X-Dumate-Prd-Source: enterprise")
try {
  const dir = join(sandbox, "models")
  makeAuth(dir)
  process.env.DUMATE_USER_DATA_DIR = dir
  const realFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    const h = new Headers(init.headers ?? {})
    seen.push({ url: u, prd: h.get("x-dumate-prd-source") })
    if (u.includes("/api/dumate-enterprise/app/v1/")) {
      return new Response(JSON.stringify({ token: "ent-tok", expiredAt: new Date(Date.now() + 3600e3).toISOString() }), { status: 200 })
    }
    if (u.endsWith("/gateway/apis/v1/models")) {
      if (h.get("x-dumate-prd-source") !== "enterprise") return new Response(JSON.stringify({ error_code: 336100 }), { status: 401 })
      return new Response(JSON.stringify({ data: [{ id: "BG-5.6-S", limit: { input: 1050000, output: 128000 } }] }), { status: 200 })
    }
    throw new Error("意外请求: " + u)
  }
  try {
    const hooks = await DuMatePlugin({ directory: dir }, { enterpriseBase: ENT_BASE })
    const auth = { type: "oauth", enterprise: true, enterpriseBase: ENT_BASE, accountId: "ent:t", cookies: [{ name: "dumate_enterprise_sessionid", value: "sid", domain: "acme.dumate.cn" }] }
    const models = await hooks.provider.models({ models: {} }, { auth })
    if (!models["BG-5.6-S"]) throw new Error("企业模型清单为空: " + JSON.stringify(Object.keys(models)).slice(0, 120))
    const call = seen.find((s) => s.url.endsWith("/models"))
    if (!call || call.prd !== "enterprise") throw new Error("未带 enterprise 头")
    ok("企业 /models 200，模型清单返回 " + Object.keys(models).length + " 个")
  } finally { globalThis.fetch = realFetch }
} catch (e) { fail("企业模型清单", e) }
