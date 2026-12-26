// 网关模型权限：按账号缓存 GET /gateway/apis/v1/models，config 合并后过滤，
// 403 model_access_denied 时把该模型从缓存里剔除。全部离线 mock。
import { DuMatePlugin, _internal } from "../index.mjs"
import {
  ALLOWED_TTL_MS,
  filterAllowedModels,
  needsAllowedRefresh,
  readAllowedStore,
  saveAllowedModels,
  dropAllowedModel,
} from "../models.mjs"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const ok = (n) => console.log(`  PASS ${n}`)
const fail = (n, e) => { console.error(`  FAIL ${n}:`, e?.message ?? e); process.exitCode = 1 }
const stateDir = join(tmpdir(), "dumate-permissions-test")
rmSync(stateDir, { recursive: true, force: true })
mkdirSync(join(stateDir, "magpie-dumate"), { recursive: true })
const mkModel = (id, name) => ({ id, name, limit: { context: 192000, output: 32000 }, tool_call: true, reasoning: false, attachment: false, modalities: { input: ["text"], output: ["text"] } })
writeFileSync(join(stateDir, "magpie-dumate", "models.snapshot.json"), JSON.stringify({
  schema: 1,
  models: {
    "kimi-k31": mkModel("kimi-k31", "Kimi"),
    "glm-54": mkModel("glm-54", "GLM-5.4"),
    "model-text": mkModel("model-text", "DuMate Auto"),
    "model-tm-deepseek": mkModel("model-tm-deepseek", "DeepSeek"),
    "model-tm-qwen-small": mkModel("model-tm-qwen-small", "Qwen Small"),
  },
}))
const opts = { stateDir }
// 测试隔离：不读本机真实桌面端目录（否则账号目录里的模型会改变第一方目录与信任清单）。
process.env.DUMATE_USER_DATA_DIR = join(tmpdir(), `dumate-permissions-userdata-${process.pid}`)

const realFetch = globalThis.fetch
const GW = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"
const MODELS_URL = "https://dumate-svc.baidu.com/gateway/apis/v1/models"

console.log("[P1] 权限清单缓存：保存 / 读取 / TTL")
try {
  saveAllowedModels("acct-a", ["model-text", "kimi-k31"], opts)
  const store = readAllowedStore(opts)
  if (store?.accounts?.["acct-a"]?.ids?.length !== 2) throw new Error("缓存没写进去")
  if (needsAllowedRefresh("acct-a", opts)) throw new Error("刚拉过仍要求刷新")
  const fresh = JSON.parse(JSON.stringify(store))
  fresh.accounts["acct-b"] = { fetchedAt: new Date(Date.now() - ALLOWED_TTL_MS - 1000).toISOString(), ids: ["model-text"] }
  writeFileSync(join(stateDir, "magpie-dumate", "models.allowed.json"), JSON.stringify(fresh))
  if (!needsAllowedRefresh("acct-b", opts)) throw new Error("过期账号未要求刷新")
  ok("TTL 与账号隔离正常")
} catch (e) { fail("P1", e) }

console.log("[P2] filterAllowedModels：多账号取交集，过期/空缓存不生效")
try {
  rmSync(join(stateDir, "magpie-dumate", "models.allowed.json"), { force: true })
  saveAllowedModels("acct-a", ["model-text", "kimi-k31", "qwen4-max"], opts)
  saveAllowedModels("acct-b", ["model-text", "kimi-k31"], opts)
  const out = filterAllowedModels({ "model-text": { id: "model-text" }, "kimi-k31": { id: "kimi-k31" }, "qwen4-max": { id: "qwen4-max" } }, opts)
  if (Object.keys(out).sort().join(",") !== "kimi-k31,model-text") throw new Error("交集不对: " + Object.keys(out).join(","))
  const empty = filterAllowedModels({ a: { id: "a" } }, { stateDir: join(tmpdir(), "dumate-permissions-none") })
  if (!empty.a) throw new Error("无缓存时不该过滤")
  ok("交集 = model-text,kimi-k31；无缓存原样返回")
} catch (e) { fail("P2", e) }

console.log("[P3] config 合并后过滤：无权限模型隐藏，用户自加模型保留")
try {
  saveAllowedModels("acct-a", ["model-text", "kimi-k31"], opts)
  const hooks = await DuMatePlugin({ directory: stateDir })
  const cfg = {
    provider: {
      dumate: {
        models: {
          "kimi-k31": { id: "kimi-k31", name: "Kimi" },
          "glm-54": { id: "glm-54", name: "GLM-5.4（无权限）" },
          "my-custom": { id: "my-custom", name: "我自加的" },
        },
      },
    },
  }
  await hooks.config(cfg)
  const models = cfg.provider.dumate.models
  if (!models["model-text"]) throw new Error("有权限的 model-text 被误删")
  if (!models["kimi-k31"]) throw new Error("有权限的 kimi-k31 被误删")
  if (models["glm-54"]) throw new Error("无权限的 glm-54 仍在")
  if (models["dm-auto-model/text.L0"]) throw new Error("FALLBACK 里无权限的别名仍在")
  if (!models["my-custom"]) throw new Error("用户自加模型被删")
  ok("有权限保留、无权限隐藏、自加保留")
} catch (e) { fail("P3", e) }

console.log("[P4] 403 model_access_denied：透传 403，并把该模型移出缓存")
try {
  saveAllowedModels("acct-a", ["model-text", "kimi-k31"], opts)
  const hooks = await DuMatePlugin({ directory: stateDir })
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input?.url ?? ""
    if (url.includes("token/get")) return new Response(JSON.stringify({ code: 0, result: { token: "t", expired_at: new Date(Date.now() + 3600_000).toISOString() } }), { status: 200 })
    if (url.endsWith("/chat/completions")) {
      return new Response(JSON.stringify({ error: { code: "model_access_denied", message: "model_access_denied. 无权访问" } }), { status: 403 })
    }
    return new Response("{}", { status: 200 })
  }
  const seat = { type: "oauth", cookies: [{ name: "bce-sessionid", value: "p4", domain: ".baidu.com" }], accountId: "acct-a", source: "manual" }
  const l = await hooks.auth.loader(async () => seat)
  const r = await l.fetch(GW, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "kimi-k31", messages: [{ role: "user", content: "x" }] }) })
  if (r.status !== 403) throw new Error("403 没透传")
  if (readAllowedStore(opts)?.accounts?.["acct-a"]?.ids?.includes("kimi-k31")) throw new Error("无权限模型没从缓存移除")
  if (!readAllowedStore(opts)?.accounts?.["acct-a"]?.ids?.includes("model-text")) throw new Error("其它模型被误删")
  ok("403 透传且缓存剔除 kimi-k31")
} catch (e) { fail("P4", e) }

console.log("[P5] refreshAllowedModels：拉 /models 并落盘")
try {
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input?.url ?? ""
    if (url.includes("token/get")) return new Response(JSON.stringify({ code: 0, result: { token: "t", expired_at: new Date(Date.now() + 3600_000).toISOString() } }), { status: 200 })
    if (url === MODELS_URL) return new Response(JSON.stringify({ data: [{ id: "model-text" }, { id: "qwen4-max" }] }), { status: 200 })
    return new Response("{}", { status: 200 })
  }
  const cookies = [{ name: "bce-sessionid", value: "p5", domain: ".baidu.com" }]
  const ids = await _internal.refreshAllowedModels(cookies, "acct-c", stateDir)
  if (ids.join(",") !== "model-text,qwen4-max") throw new Error("返回 id 不对: " + ids.join(","))
  if (readAllowedStore(opts)?.accounts?.["acct-c"]?.ids?.length !== 2) throw new Error("没落盘")
  ok("拉取并写入 acct-c")
} catch (e) { fail("P5", e) }

console.log("[P6] model-tm-* 是真对话模型；channel_denied 也会剔除")
try {
  const { importModels } = await import("../models.mjs")
  const cat = importModels({ provider: { QianfanPersonalQuota: { models: {
    "model-text": mkModel("model-text", "DuMate Auto"),
    "dm-auto-model/text.L0": mkModel("dm-auto-model/text.L0", "Auto L0"),
    "model-tm-deepseek": mkModel("model-tm-deepseek", "DeepSeek"),
    "model-tm-qwen-small": mkModel("model-tm-qwen-small", "Qwen Small"),
    "model-routing": mkModel("model-routing", "内部路由"),
  } } } })
  if (!cat.models["model-text"].name.includes("DeepSeek")) throw new Error("model-text 显示名未标 DeepSeek 后端")
  if (!cat.models["dm-auto-model/text.L0"].name.includes("DeepSeek")) throw new Error("text.L0 显示名未标 DeepSeek 后端")
  if (!cat.models["model-tm-deepseek"] || cat.models["model-tm-deepseek"].name !== "DeepSeek（model-tm-deepseek）") {
    throw new Error("model-tm-deepseek 未作为对话模型导入或显示名不对: " + JSON.stringify(cat.models["model-tm-deepseek"]))
  }
  if (!cat.models["model-tm-qwen-small"]) throw new Error("model-tm-qwen-small 被误删")
  if (cat.models["model-routing"]) throw new Error("内部 model-routing 不该被导入")

  rmSync(join(stateDir, "magpie-dumate", "models.allowed.json"), { force: true })
  saveAllowedModels("acct-tm", ["model-tm-deepseek", "model-text"], opts)
  const kept = filterAllowedModels({ "model-tm-deepseek": { id: "model-tm-deepseek" }, "model-text": { id: "model-text" } }, opts)
  if (!kept["model-tm-deepseek"]) throw new Error("权限清单里的 model-tm-deepseek 被过滤")

  rmSync(join(stateDir, "magpie-dumate", "models.allowed.json"), { force: true })
  saveAllowedModels("acct-tm2", ["model-text", "kimi-k31"], opts)
  const hooks = await DuMatePlugin({ directory: stateDir })
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input?.url ?? ""
    if (url.includes("token/get")) return new Response(JSON.stringify({ code: 0, result: { token: "t", expired_at: new Date(Date.now() + 3600_000).toISOString() } }), { status: 200 })
    if (url.endsWith("/chat/completions")) {
      return new Response(JSON.stringify({ error: { code: "channel_denied", message: "Access denied. 当前入口无权访问该接口。" } }), { status: 403 })
    }
    return new Response("{}", { status: 200 })
  }
  const seat = { type: "oauth", cookies: [{ name: "bce-sessionid", value: "p6", domain: ".baidu.com" }], accountId: "acct-tm2", source: "manual" }
  const l = await hooks.auth.loader(async () => seat)
  const r = await l.fetch(GW, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "model-text", messages: [{ role: "user", content: "x" }] }) })
  if (r.status !== 403) throw new Error("channel_denied 403 没透传")
  if (readAllowedStore(opts)?.accounts?.["acct-tm2"]?.ids?.includes("model-text")) throw new Error("channel_denied 未从缓存剔除")
  ok("tm 模型导入/显示名正确；channel_denied 透传并剔除")
} catch (e) { fail("P6", e) } finally { globalThis.fetch = realFetch }

globalThis.fetch = realFetch
console.log(process.exitCode ? "\n== 有失败项 ==" : "\n== 全部通过 ==")
