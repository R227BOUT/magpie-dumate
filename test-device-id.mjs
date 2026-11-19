// 第四十轮：网关设备头（X-Dumate-Device-Id）读取矩阵 + qwen4-max 400 回归哨兵（全部本地，不联网）
import { _internal } from "./index.mjs"
import { readDeviceId } from "./paths.mjs"
import { mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"

const { deviceInstanceId } = _internal
const here = dirname(fileURLToPath(import.meta.url))
const ok = (n, extra = "") => console.log(`  PASS ${n}${extra ? " · " + extra : ""}`)
const fail = (n, e) => { console.error(`  FAIL ${n}:`, e?.message ?? e); process.exitCode = 1 }

const sandbox = join(tmpdir(), "dumate-device-id")
rmSync(sandbox, { recursive: true, force: true })
mkdirSync(sandbox, { recursive: true })

const stsOf = (dir) => join(dir, "qianfan_desk_xdg", "data", "sts")
const writeSts = (dir, content) => {
  mkdirSync(stsOf(dir), { recursive: true })
  writeFileSync(join(stsOf(dir), "device_id.json"), content)
}

console.log("[G1] 正常 device_id.json → 读出 id")
try {
  const dir = join(sandbox, "ok")
  writeSts(dir, JSON.stringify({ device_id: "1|windows.99f8e7be89013293c8170a784d3ec577072e25a663c79899b49dc9d4823d48af" }))
  const r = readDeviceId({ userDataDir: dir })
  if (r !== "1|windows.99f8e7be89013293c8170a784d3ec577072e25a663c79899b49dc9d4823d48af") throw new Error("读出值异常: " + JSON.stringify(r))
  ok("真实形态 id 原样读出")
} catch (e) { fail("正常读取", e) }

console.log("[G2] 文件缺失 / JSON 损坏 / 字段形态异常 → 一律空串（头必须跳过，不许造假值）")
try {
  const none = join(sandbox, "none")
  mkdirSync(none, { recursive: true })
  if (readDeviceId({ userDataDir: none }) !== "") throw new Error("缺文件应返回空串")
  const broken = join(sandbox, "broken")
  writeSts(broken, "{not json")
  if (readDeviceId({ userDataDir: broken }) !== "") throw new Error("坏 JSON 应返回空串")
  for (const [tag, val] of [["非字符串", 123], ["空串", ""], ["超长", "x".repeat(201)], ["奇怪字符", "a b$c"]]) {
    const d = join(sandbox, "bad-" + tag)
    writeSts(d, JSON.stringify({ device_id: val }))
    if (readDeviceId({ userDataDir: d }) !== "") throw new Error(tag + " 应返回空串")
  }
  // 首尾空白是意外混入，应 trim 后归一而不是整条拒绝
  const pad = join(sandbox, "bad-pad")
  writeSts(pad, JSON.stringify({ device_id: " 1|windows.padded " }))
  if (readDeviceId({ userDataDir: pad }) !== "1|windows.padded") throw new Error("首尾空白应 trim")
  ok("八种异常形态降级正确 + 空白归一")
} catch (e) { fail("异常降级", e) }

console.log("[G3] DUMATE_DEVICE_ID 环境变量覆盖一切（无桌面安装机器的逃生口）")
try {
  const dir = join(sandbox, "envcase")
  writeSts(dir, JSON.stringify({ device_id: "1|windows.file-value" }))
  const r = readDeviceId({ userDataDir: dir, env: { DUMATE_DEVICE_ID: "1|windows.env-value" } })
  if (r !== "1|windows.env-value") throw new Error("env 未覆盖文件值: " + JSON.stringify(r))
  const blank = readDeviceId({ userDataDir: dir, env: { DUMATE_DEVICE_ID: "   " } })
  if (blank !== "1|windows.file-value") throw new Error("空白 env 应回退文件值: " + JSON.stringify(blank))
  ok("env 覆盖优先，空白回退文件")
} catch (e) { fail("env 覆盖", e) }

console.log("[G4] deviceInstanceId 进程内 memo：首读后文件再变也不重读")
try {
  const dir = join(sandbox, "memo")
  writeSts(dir, JSON.stringify({ device_id: "1|windows.first" }))
  process.env.DUMATE_DEVICE_ID = ""
  process.env.DUMATE_USER_DATA_DIR = dir
  const first = deviceInstanceId()
  writeSts(dir, JSON.stringify({ device_id: "1|windows.second" }))
  const second = deviceInstanceId()
  if (first !== "1|windows.first" || second !== first) throw new Error(`memo 失效: ${JSON.stringify({ first, second })}`)
  ok("两读一致（缓存生效）")
  delete process.env.DUMATE_USER_DATA_DIR
} catch (e) {
  delete process.env.DUMATE_USER_DATA_DIR
  fail("memo", e)
}

console.log("[G5] qwen4-max 400 回归哨兵：loader 的网关封装必须带两个设备头")
try {
  const src = readFileSync(join(here, "index.mjs"), "utf8")
  for (const needle of [
    'headers.set("X-Dumate-Prd-Source", "personal")',
    'headers.set("X-Dumate-Device-Id", deviceId)',
    "if (deviceId) headers.set",
  ]) {
    if (!src.includes(needle)) throw new Error("index.mjs 丢失: " + needle)
  }
  // 头必须在 Authorization 之后、x-api-key 清理之前的网关转发段，而不是别的 hook
  const authAt = src.indexOf('headers.set("Authorization", `Bearer ${cred.token}`)')
  const prdAt = src.indexOf('headers.set("X-Dumate-Prd-Source", "personal")')
  const keyDelAt = src.indexOf('headers.delete("x-api-key")')
  if (!(authAt >= 0 && prdAt > authAt && keyDelAt > prdAt)) throw new Error("设备头不在网关转发段内")
  ok("三个哨兵 + 顺序断言全过")
} catch (e) { fail("回归哨兵", e) }

console.log("[G6] 本机真实安装探测（无 DuMate 安装的机器 SKIP）")
try {
  const real = readDeviceId()
  if (!real) {
    console.log("  SKIP 本机无桌面安装（或未注册设备），readDeviceId()=空 → 头会跳过，属预期降级")
  } else {
    ok("本机读出真实 id", `len ${real.length}`)
  }
} catch (e) { fail("本机探测", e) }

rmSync(sandbox, { recursive: true, force: true })
console.log("test-device-id 完成")
