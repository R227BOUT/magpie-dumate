// 第四十轮：上游 issue 回归（#3 多账号顶号 / #13 设备头缺失 / #14 残留目录压住目录）
// 全部离线：不联网、不读真实登录态、不耗积分。
import { DuMatePlugin, _internal } from "../index.mjs"
import { readDeviceId } from "../paths.mjs"
import { createCipheriv, randomBytes } from "node:crypto"
import { mkdirSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const ok = (n, extra = "") => console.log(`  PASS ${n}${extra ? " · " + extra : ""}`)
const fail = (n, e) => { if (e?.skip) return; console.error(`  FAIL ${n}:`, e?.message ?? e); process.exitCode = 1 }
const { seatAccountId, withLiveCatalog, readDesktopLogin } = _internal

const dir = join(tmpdir(), "dumate-issue-fixes")
rmSync(dir, { recursive: true, force: true })
mkdirSync(dir, { recursive: true })

// 与桌面端一致的 auth.json 布局：iv(12) + tag(16) + ct，BrowserWindow 同款 AES-256-GCM
function makeDesktopAuth(target, { cookies, profiles, activeProfileId }) {
  mkdirSync(target, { recursive: true })
  const key = randomBytes(32)
  const iv = randomBytes(12)
  const c = createCipheriv("aes-256-gcm", key, iv)
  const ct = Buffer.concat([c.update(JSON.stringify(cookies), "utf8"), c.final()])
  const sealed = Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64")
  writeFileSync(join(target, "auth.json"), JSON.stringify({
    cookies: sealed,
    ...(profiles ? { accountProfiles: profiles } : {}),
    ...(activeProfileId ? { activeProfileId } : {}),
  }))
  writeFileSync(join(target, ".cookie-key"), key)
}

/* ------------------------------------------------------------------ */
console.log("[I1] issue #3：没有 bceAccountId 时两个登录仍各有独立 accountId")
try {
  const a = seatAccountId({ cookies: [{ name: "BDUSS", value: "aaa" }] })
  const b = seatAccountId({ cookies: [{ name: "BDUSS", value: "bbb" }] })
  if (!a || !b) throw new Error("同一形态的登录不应得到空 accountId")
  if (a === b) throw new Error("两个不同登录拿到同一 accountId，会互相顶号")
  if (!a.startsWith("acct-")) throw new Error("兜底 id 必须有可识别前缀，避免被当成真实 bceAccountId")
  if (a === "百度搭子 DuMate") throw new Error("回退到供应商常量名")
  if (seatAccountId({ bceAccountId: "1234567890" }) !== "1234567890") throw new Error("真实 bceAccountId 应原样使用")
  if (seatAccountId({}) !== "") throw new Error("毫无区分信息时应返回空，而不是共享同一个 id")
  // 同一组 cookie 必须稳定：seat 身份不能每次登录都变
  if (seatAccountId({ cookies: [{ name: "BDUSS", value: "aaa" }] }) !== a) throw new Error("同一登录的 id 不稳定")
  ok(`独立且稳定：${a.slice(0, 12)}… vs ${b.slice(0, 12)}…`)
} catch (e) { fail("多账号 seat 身份", e) }

/* ------------------------------------------------------------------ */
console.log("[I2] issue #3：桌面登录只认当前活跃档案，不再盲取第一个档案")
try {
  const two = join(dir, "two-profiles")
  makeDesktopAuth(two, {
    cookies: [{ name: "BDUSS", value: "x" }],
    profiles: [
      { profileId: "p1", bceAccountId: "111111", displayName: "账号一" },
      { profileId: "p2", bceAccountId: "222222", displayName: "账号二" },
    ],
    activeProfileId: "p2",
  })
  const prev = process.env.DUMATE_USER_DATA_DIR
  process.env.DUMATE_USER_DATA_DIR = two
  const login = readDesktopLogin()
  if (!login) throw new Error("未读到登录态")
  if (login.accountId !== "222222") throw new Error(`应取活跃档案的 id，得到 ${login.accountId}`)
  if (login.name !== "账号二") throw new Error(`应取活跃档案的名字，得到 ${login.name}`)

  // 没有 activeProfileId 且有两个档案：语义不确定，宁可不给 id，也不能把账号一顶成账号二
  const ambiguous = join(dir, "ambiguous")
  makeDesktopAuth(ambiguous, {
    cookies: [{ name: "BDUSS", value: "y" }],
    profiles: [
      { profileId: "p1", bceAccountId: "111111", displayName: "账号一" },
      { profileId: "p2", bceAccountId: "222222", displayName: "账号二" },
    ],
  })
  process.env.DUMATE_USER_DATA_DIR = ambiguous
  const guess = readDesktopLogin()
  if (guess?.accountId) throw new Error("多档案且无活跃标记时不应猜一个 id")

  // 单档案安装仍可直接采信（原行为不能退化）
  const single = join(dir, "single")
  makeDesktopAuth(single, {
    cookies: [{ name: "BDUSS", value: "z" }],
    profiles: [{ profileId: "p1", bceAccountId: "333333", displayName: "唯一账号" }],
  })
  process.env.DUMATE_USER_DATA_DIR = single
  const one = readDesktopLogin()
  if (one?.accountId !== "333333") throw new Error("单档案安装应正常取到 id")

  if (prev === undefined) delete process.env.DUMATE_USER_DATA_DIR
  else process.env.DUMATE_USER_DATA_DIR = prev
  ok("活跃档案优先、多档案不猜、单档案不退化")
} catch (e) { fail("桌面档案选择", e) }

/* ------------------------------------------------------------------ */
console.log("[I3] issue #14：活的网关目录必须压过残留桌面目录，且不丢已有档位")
try {
  const stale = {
    "model-text": { name: "DuMate Auto", limit: { context: 192000, output: 128000 }, reasoning: true },
    "glm-5": { name: "glm-5", limit: { context: 200000, output: 32000 }, reasoning: false },
  }
  // 残留目录只有 2 个模型；网关 /models 返回 4 个（含真实主力模型）
  const live = [
    { id: "kimi-k31", name: "kimi-k31", context: 1048576, output: 1048576, reasoning: true },
    { id: "deepseek-v41-flash", name: "deepseek-v41-flash", context: 1000000, output: 384000, reasoning: true },
    { id: "qwen3.8-max", name: "qwen3.8-max", context: 1000000, output: 384000, reasoning: true },
    { id: "glm-5", name: "glm-5", context: 200000, output: 32000, reasoning: true },
  ]
  const merged = withLiveCatalog(stale, live)
  for (const id of ["kimi-k31", "deepseek-v41-flash", "qwen3.8-max"]) {
    if (!merged[id]) throw new Error(`网关目录里的 ${id} 没进清单（残留目录压住了它）`)
  }
  if (!merged["glm-5"]) throw new Error("两处都有的模型不该消失")
  if (!merged["model-text"]) throw new Error("本地独有但仍在用的模型不该被删")
  if (!merged["deepseek-v41-flash"].variants && !merged["deepseek-v41-flash"].reasoning) throw new Error("推理能力标记丢失")
  // 本地已推导出的 variants 不能被网关目录覆盖掉（否则推理档位在 UI 里消失）
  const kept = withLiveCatalog(
    { "kimi-k31": { name: "kimi-k31", limit: { context: 1, output: 1 }, reasoning: true, variants: { low: {}, high: {}, max: {} } } },
    [{ id: "kimi-k31", name: "kimi-k31", context: 1048576, output: 1048576, reasoning: true }],
  )
  if (Object.keys(kept["kimi-k31"].variants ?? {}).join(",") !== "low,high,max") {
    throw new Error("网关目录把本地 variants 覆盖掉了: " + JSON.stringify(kept["kimi-k31"].variants))
  }
  if (kept["kimi-k31"].limit.context !== 1048576) throw new Error("网关目录的窗口信息应覆盖旧值")
  // 网关不可用时原样返回，不做任何删改
  const offline = withLiveCatalog(stale, null)
  if (Object.keys(offline).join(",") !== Object.keys(stale).join(",")) throw new Error("网关不可用时应保持原清单")
  ok(`${Object.keys(stale).length} 个残留条目 + ${live.length} 个网关条目 → ${Object.keys(merged).length} 个入口，variants 保留`)
} catch (e) { fail("残留目录 vs 网关目录", e) }

/* ------------------------------------------------------------------ */
console.log("[I4] issue #13：设备 id 只采信桌面端真实值，读不到就发空")
try {
  const good = "1|windows." + "a".repeat(64)
  const prevEnv = process.env.DUMATE_DEVICE_ID
  const prevDir = process.env.DUMATE_USER_DATA_DIR

  const withFile = join(dir, "device-id")
  mkdirSync(join(withFile, "qianfan_desk_xdg", "data", "sts"), { recursive: true })
  writeFileSync(join(withFile, "qianfan_desk_xdg", "data", "sts", "device_id.json"), JSON.stringify({ device_id: good }))
  if (readDeviceId({ userDataDir: withFile, env: {} }) !== good) throw new Error("未读到真实 device_id.json")

  const broken = join(dir, "device-broken")
  mkdirSync(join(broken, "qianfan_desk_xdg", "data", "sts"), { recursive: true })
  writeFileSync(join(broken, "qianfan_desk_xdg", "data", "sts", "device_id.json"), "{not json")
  if (readDeviceId({ userDataDir: broken, env: {} }) !== "") throw new Error("损坏文件应返回空，不能编造")

  const missing = join(dir, "device-missing")
  mkdirSync(missing, { recursive: true })
  if (readDeviceId({ userDataDir: missing, env: {} }) !== "") throw new Error("无桌面安装应返回空")

  if (readDeviceId({ userDataDir: missing, env: { DUMATE_DEVICE_ID: good } }) !== good) throw new Error("环境变量逃生口失效")
  if (readDeviceId({ userDataDir: missing, env: { DUMATE_DEVICE_ID: "not-a-device-id" } }) !== "") throw new Error("非法逃生口值应被拒绝")

  process.env.DUMATE_DEVICE_ID = good
  if (readDeviceId() !== good) throw new Error("默认参数未走环境变量")
  if (prevEnv === undefined) delete process.env.DUMATE_DEVICE_ID
  else process.env.DUMATE_DEVICE_ID = prevEnv
  if (prevDir === undefined) delete process.env.DUMATE_USER_DATA_DIR
  else process.env.DUMATE_USER_DATA_DIR = prevDir
  ok("真实值/损坏/缺失/逃生口 四种形态均符合预期")
} catch (e) { fail("设备 id 读取", e) }

/* ------------------------------------------------------------------ */
console.log("[I5] issue #13：loader 出站请求带桌面设备头，且不伪造 accountId")
try {
  const good = "1|windows." + "b".repeat(64)
  process.env.DUMATE_DEVICE_ID = good
  const realFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input?.url ?? String(input)
    if (url.includes("/api/dumate/app/token/get")) {
      return new Response(JSON.stringify({ code: 0, result: { token: "gw-token", expired_at: new Date(Date.now() + 3600e3).toISOString() } }), { status: 200 })
    }
    seen.push(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)))
    return new Response("{}", { status: 200 })
  }
  try {
    const hooks = await DuMatePlugin({ directory: dir })
    const seat = { type: "oauth", cookies: [{ name: "BDUSS", value: "abc" }], accountId: "acct-deadbeefdeadbeef", source: "manual" }
    const loader = await hooks.auth.loader(async () => seat)
    await loader.fetch(new Request("https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "model-text", messages: [{ role: "user", content: "hi" }] }),
    }))
    if (!seen.length) throw new Error("没有发出网关请求")
    const h = seen[0]
    if (h.get("X-Dumate-Prd-Source") !== "personal") throw new Error("缺 X-Dumate-Prd-Source: personal")
    if (h.get("X-Dumate-Device-Id") !== good) throw new Error("真实设备 id 未发出")
    if (h.get("X-Dumate-Account-Id") !== "global") {
      throw new Error("合成 seat id 被当成真实 bceAccountId 发出去了: " + h.get("X-Dumate-Account-Id"))
    }
    if (h.get("Authorization") !== "Bearer gw-token") throw new Error("网关 token 未替换")
  } finally {
    globalThis.fetch = realFetch
    delete process.env.DUMATE_DEVICE_ID
  }
  ok("prd-source + 真实 device-id + accountId 兜底 global")
} catch (e) { fail("出站设备头", e) }

/* ------------------------------------------------------------------ */
console.log("[I6] issue #6：目录里同一上游模型只暴露一个入口（apiId 不再撞车）")
try {
  // 真实账号里 glm-5 的 id 就是 model-text；兜底清单也有 model-text
  const fixture = join(dir, "catalog-source")
  mkdirSync(fixture, { recursive: true })
  const source = join(fixture, "opencode.json")
  writeFileSync(source, JSON.stringify({
    provider: {
      QianfanPersonalQuota: {
        models: {
          "glm-5": { id: "model-text", limit: { context: 200000, output: 32000 }, modalities: { input: ["text"], output: ["text"] } },
          "kimi-k31": { id: "kimi-k31", limit: { context: 1048576, output: 1048576 }, modalities: { input: ["text"], output: ["text"] } },
        },
      },
    },
  }))
  const prevCfg = process.env.DUMATE_OPENCODE_CONFIG
  process.env.DUMATE_OPENCODE_CONFIG = source
  try {
    const plugin = await DuMatePlugin({ directory: fixture })
    const config = {}
    await plugin.config(config)
    const models = config.provider.dumate.models
    const upstream = new Map()
    for (const [key, def] of Object.entries(models)) {
      const api = typeof def?.id === "string" && def.id ? def.id : key
      upstream.set(api, [...(upstream.get(api) ?? []), key])
    }
    const dupes = [...upstream].filter(([, keys]) => keys.length > 1)
    if (dupes.length) throw new Error("同一上游出现多个入口: " + dupes.map(([u, k]) => `${u} <- ${k.join(" / ")}`).join("; "))
    if (!models["kimi-k31"]) throw new Error("账号目录里的模型丢了")
    ok(`${Object.keys(models).length} 个入口，上游一一对应`)
  } finally {
    if (prevCfg === undefined) delete process.env.DUMATE_OPENCODE_CONFIG
    else process.env.DUMATE_OPENCODE_CONFIG = prevCfg
  }
} catch (e) { fail("上游入口唯一性", e) }

/* ------------------------------------------------------------------ */
console.log("[I7] 网关实时清单里的模型不会被自家可信清单拒掉（gpt-* 那批）")
try {
  const { noteLiveCatalog } = _internal
  const liveOnly = "gpt-live-only"
  noteLiveCatalog([{ id: liveOnly }, { id: "kimi-k31" }])
  const realFetch = globalThis.fetch
  const hits = []
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input?.url ?? String(input)
    if (url.includes("/api/dumate/app/token/get")) {
      return new Response(JSON.stringify({ code: 0, result: { token: "gw-token", expired_at: new Date(Date.now() + 3600e3).toISOString() } }), { status: 200 })
    }
    hits.push(url)
    return new Response("{}", { status: 200 })
  }
  try {
    const hooks = await DuMatePlugin({ directory: dir })
    const loader = await hooks.auth.loader(async () => ({ type: "oauth", cookies: [{ name: "BDUSS", value: "zzz" }], accountId: "123456", source: "manual" }))
    const res = await loader.fetch(new Request("https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: liveOnly, messages: [{ role: "user", content: "hi" }] }),
    }))
    if (res.status === 400) {
      const body = await res.text()
      if (/未知模型/.test(body)) throw new Error("实时目录里的模型被自家信任清单拒掉了: " + body.slice(0, 120))
    }
    if (!hits.length) throw new Error("请求没有到达网关（被本地拦截）")
    // 真正的未知模型仍然要拒（不能因为放行 live 就把守门拆了）
    const unknown = await loader.fetch(new Request("https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "definitely-not-a-model", messages: [{ role: "user", content: "hi" }] }),
    }))
    if (unknown.status !== 400) throw new Error("真正的未知模型应被拒绝，实际 " + unknown.status)
  } finally {
    globalThis.fetch = realFetch
    noteLiveCatalog([])
  }
  ok("实时目录模型放行、真未知模型仍拒")
} catch (e) { fail("信任清单跟随实时目录", e) }

rmSync(dir, { recursive: true, force: true })
console.log(process.exitCode ? "\n== 有失败项 ==" : "\n== 全部通过 ==")
