// OpenCode & Magpie provider plugin for Baidu DuMate (百度搭子 / qianfan-desktop).
//
// DuMate (Baidu) signs in through login.bce.baidu.com (Baidu account web OAuth);
// the desktop app persists the session cookies AES-256-GCM-encrypted in
// <userData>/auth.json with the key in <userData>/.cookie-key. This plugin
// reuses that login (read-only) or accepts pasted cookies from a manual browser
// sign-in. Cookies are exchanged per-session for a gateway token via
// /api/dumate/app/token/get, then chats go straight to
// https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions (OpenAI-compatible)
// and burn the account's personal points. Check-in amounts follow the server.
//
// Login methods:
//   1. desktop  — reuse the local DuMate app login (read-only, recommended)
//   2. browser  — open login.bce.baidu.com in the default browser, log in, then
//                 copy the `Cookie` request header of any request from DevTools
//                 → Network (httpOnly cookies are required, so document.cookie
//                 will NOT work); no DuMate install needed
//   3. manual   — paste a "name=value; ..." cookie string directly
//
// 0.3.0: cross-platform desktop paths, the real per-account model catalog and
// V4.1 reasoning controls were fixed after RanceLee (公众号 HelloRanceLee)
// reported the macOS sign-in failure and proposed the solution on 2026-11-13.
// See README.md -> 致谢.
// 0.4.0: magpie hands the picked reasoning level to the plugin as the
// X-Magpie-Effort header; the loader now consumes it into the request body
// (magpie never rewrites the body), which fixes deepseek-v41-flash's levels
// never reaching DuMate. Live probes the same day showed no other model honours
// graded effort, so only that one model advertises levels. See README -> 推理档位.

import { createDecipheriv, createHash } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { desktopUserDataDir, readDeviceId } from "./paths.mjs"
import { loadModels, filterAllowedModels, needsAllowedRefresh, saveAllowedModels, dropAllowedModel } from "./models.mjs"
import { applyReasoning, pickEffort } from "./reasoning.mjs"
import { routeModel, applyBudget, loadCaps, saveCap, capsPath, tapLearningStream, LEARN_READ_CAP } from "./budget.mjs"

const PROVIDER_ID = "dumate"
const PROVIDER_NAME = "百度搭子 DuMate"

// Issue #3: seats are told apart by accountId, so a fallback shared by every
// login (the provider's display name) silently replaces the previous account.
// A real id comes from /api/dumate/user/info or the desktop profile; when
// neither has one, derive a stable per-login id and mark it so it can never be
// sent to the gateway as X-Dumate-Account-Id.
const SEAT_FALLBACK_PREFIX = "acct-"
const looksLikeBceAccount = (v) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(String(v ?? "").trim())

function seatAccountId({ bceAccountId, name, cookies } = {}) {
  const real = String(bceAccountId ?? "").trim()
  if (looksLikeBceAccount(real)) return real
  const material =
    (Array.isArray(cookies) ? cookies : []).map((c) => `${c?.name ?? ""}=${c?.value ?? ""}`).join("; ") ||
    String(name ?? "").trim()
  // Nothing distinguishes this login: leave it empty instead of inventing one
  // id that every account would share.
  if (!material) return ""
  return SEAT_FALLBACK_PREFIX + createHash("sha256").update(material).digest("hex").slice(0, 16)
}

// Issue #13: the gateway verifies X-Dumate-Device-Id against its own records —
// a fabricated value is rejected exactly like a missing header, so a missing
// file simply means "send no device header". Read once per process.
let deviceIdCache
const gatewayDeviceId = () => (deviceIdCache ??= readDeviceId())

const CONSOLE_BASE = "https://console.bce.baidu.com"
const WEB_BASE = "https://dumate.baidu.com"
const LOGIN_URL = "https://login.bce.baidu.com/?from=oa_dumate&redirect=https%3A%2F%2Fconsole.bce.baidu.com%2F"
const GATEWAY_BASE = "https://dumate-svc.baidu.com/gateway/apis/v1"
const CHECKIN_INFO_PATH = "/api/dumate/points/loginBonusInfo"
const CHECKIN_CLAIM_PATH = "/api/dumate/points/loginBonus"

// Enterprise edition (企业版): signing in happens on the tenant's own workbench
// host (a <slug>.dumate.cn origin), configured per plugin instance via the
// `enterpriseBase` option. Both paths below are relative to that host and are
// never used for a personal seat.
const ENTERPRISE_USER_TOKEN_PATH = "/api/dumate-enterprise/app/v1/user_token"
const ENTERPRISE_USER_PATH = "/api/dumate-enterprise/app/v1/user"
const PERSONAL_TOKEN_PATH = "/api/dumate/app/token/get"

// DuMate 在 2026-12-22 起给签到活动加了客户端版本门禁：低于门槛时回 code 410105
// 「您当前版本无法参加此活动」。实测门禁认的是请求头 dumate-version（官方客户端由
// bceConsoleRequest 统一注入，见 app.asar 模块 30706），不是 User-Agent。两个都带上以
// 防门禁再加严：版本号取本机桌面端自报的版本（userData/dumate-install.json，每次自更新
// 都会重写），读不到退回内置常量，避免桌面端升级后插件掉队。
const FALLBACK_APP_VERSION = "1.0.103"
const UA_CHROME_VERSION = "150.0.7871.114"
const UA_ELECTRON_VERSION = "43.1.1"

function buildUserAgent(appVersion = FALLBACK_APP_VERSION) {
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DuMate/${appVersion} Chrome/${UA_CHROME_VERSION} Electron/${UA_ELECTRON_VERSION} Safari/537.36`
}

// The Web endpoint is the public dumate.baidu.com site, not the Electron
// console client. Keep its request shape browser-like without inventing a
// device id or any other per-machine fingerprint.
function buildWebUserAgent() {
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${UA_CHROME_VERSION} Safari/537.36`
}

function compareSemver(a, b) {
  const pa = a.split(".").map(Number)
  const pb = b.split(".").map(Number)
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i]
  return 0
}

function readDesktopAppVersion() {
  const dir = desktopUserDataDir()
  try {
    // 安装器写的版本记录，桌面端每次自更新都会重写（实测 12-21 升级为 1.0.103）。
    const raw = JSON.parse(readFileSync(join(dir, "dumate-install.json"), "utf8"))
    if (typeof raw?.version === "string" && /^\d+\.\d+\.\d+$/.test(raw.version)) return raw.version
  } catch {}
  try {
    // 兜底：app.json 里 fileAssociationSyncVersion 与 launchedVersions 键中的最高版本。
    const raw = JSON.parse(readFileSync(join(dir, "app.json"), "utf8"))
    const candidates = [raw?.fileAssociationSyncVersion, ...Object.keys(raw?.launchedVersions ?? {})]
      .filter((v) => typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v))
    candidates.sort(compareSemver)
    if (candidates.length) return candidates[candidates.length - 1]
  } catch {}
  return FALLBACK_APP_VERSION
}

function currentUserAgent() {
  return buildUserAgent(readDesktopAppVersion())
}

const TOKEN_TTL_MS = 60 * 60 * 1000 // refresh token hourly; server gives ~14h

// Fallback model catalog (gateway has no /models endpoint). model-text is the
// auto-routing alias the desktop app itself uses; the gateway resolves it to
// live upstreams (observed 2026-10-26: responses always echo "model-text" —
// the router hides upstream identity; id prefix is "gd-").
// No reasoning levels here: 2026-11-17 live probes showed both router entries
// fluctuate inside generation noise when given reasoning_effort, so offering
// levels would be theatre. deepseek-v41-flash (the verified one) comes from
// models.mjs / models.default.json.
const FALLBACK_MODELS = [
  { id: "model-text", name: "DuMate Auto (智能路由)", context: 192_000, output: 128_000, reasoning: true },
  { id: "dm-auto-model/text.L0", name: "DuMate Auto L0", context: 192_000, output: 128_000, reasoning: true },
]

// ---- Live model catalog -----------------------------------------------------
// The gateway does expose /models (the comment above FALLBACK_MODELS predates
// it): a signed-in call lists ~40 ids — vendor models (deepseek-v4-pro, glm-5,
// kimi-k3, qwen3.8-max, doubao-seed-2-0-pro, …) plus the routing aliases the
// desktop app itself uses (model-text, dm-auto-model/text.L0/L1/L2, mm.*).
// Discover them once an hour from the signed-in desktop session and fall back
// to the two aliases above when anything fails. Non-chat entries — routers,
// per-feature helpers, embedding and reranker models — are filtered out.
const CATALOG_TTL_MS = 60 * 60 * 1000
let catalogCache = { at: 0, models: null }

// The ids the gateway's /models listed most recently. The request path's trust
// list has to follow the catalog magpie actually shows: models that exist only
// upstream (the gpt-* relay entries DuMate lists for its own clients) would
// otherwise be rejected by our own "unknown model" guard — a 400 the user sees
// as "this model does not work".
const liveModelIds = new Set()
export function noteLiveCatalog(models) {
  liveModelIds.clear()
  for (const m of Array.isArray(models) ? models : []) {
    const id = typeof m === "string" ? m : m?.id
    if (id) liveModelIds.add(String(id))
  }
  return liveModelIds
}

const INTERNAL_MODEL_RE =
  /^(model-(routing|routing2|followup|ppt-validate|artifact-validate|meeting-notes|reason-summary|wiki|gui-use|aiassist|coding-routing|mm|mm-fallback)|qianfan-ocr|llm-mock|qwen2\.5-vl|qwen3-embedding|qwen3-reranker|dumate-image.*)/i

// `model-tm-*` is NOT an internal router: tm entries are real chat models
// (MiraiHub's catalog.py, 2026-12-23: model-tm-deepseek answers with body
// text, model-tm-qwen-small maps to qwen3.5-35b-a3b). Filtering the whole
// `model-` prefix hid DeepSeek from the picker (issue #28).
const CHAT_MODEL_DISPLAY_NAMES = Object.freeze({
  "model-text": "智能路由（DeepSeek V4.1 Flash 后端）",
  "dm-auto-model/text.L0": "自动路由 L0（DeepSeek V4.1 Flash 后端）",
  "model-tm-deepseek": "DeepSeek（model-tm-deepseek）",
  "model-tm-qwen-small": "Qwen Small（model-tm-qwen-small）",
})

function isChatModel(id) {
  return !!id && !INTERNAL_MODEL_RE.test(String(id))
}

function modelDefFromGateway(m) {
  const input = Array.isArray(m?.modalities?.input) && m.modalities.input.length ? m.modalities.input : ["text"]
  return {
    name: CHAT_MODEL_DISPLAY_NAMES[m?.id] || m?.name || m?.id,
    limit: { context: m?.limit?.input ?? 200_000, output: m?.limit?.output ?? 32_000 },
    tool_call: true,
    reasoning: true,
    attachment: input.includes("image"),
    modalities: { input, output: ["text"] },
  }
}

// [id, def] pairs for every chat model the gateway advertises. Throws when the
// gateway does not answer, so the caller can fall back to FALLBACK_MODELS.
async function listGatewayModels(token, enterprise = false) {
  // The gateway authorises /models by product source: an enterprise token is
  // answered 401 (336100 Incorrect API Key) unless X-Dumate-Prd-Source says
  // enterprise, so the header is part of the call, not an extra.
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": currentUserAgent() }
  if (enterprise) headers["X-Dumate-Prd-Source"] = "enterprise"
  const res = await fetch(`${GATEWAY_BASE}/models`, {
    headers,
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`gateway /models HTTP ${res.status}`)
  const json = await res.json()
  const rows = Array.isArray(json?.data) ? json.data : []
  const pairs = rows.filter((m) => isChatModel(m?.id)).map((m) => [m.id, modelDefFromGateway(m)])
  noteLiveCatalog(pairs.map(([id]) => id))
  return pairs
}


function defFromFallback(m) {
  return {
    name: m.name,
    limit: { context: m.context, output: m.output },
    tool_call: true,
    reasoning: !!m.reasoning,
    ...(m.variants ? { variants: m.variants } : {}),
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },
  }
}

// Issue #14: a desktop config left behind by an uninstalled app used to pin the
// picker to its handful of stale ids. The gateway's own /models list is the
// authority, so live entries land last — while keeping the metadata the local
// catalog already derived (reasoning variants, per-model limits).
function withLiveCatalog(catalog, live) {
  if (!Array.isArray(live) || !live.length) return catalog
  const merged = { ...catalog }
  for (const m of live) {
    if (!m?.id) continue
    const known = merged[m.id]
    const fresh = defFromFallback(m)
    merged[m.id] = known
      ? { ...known, ...fresh, name: known.name || fresh.name, reasoning: known.reasoning || fresh.reasoning, ...(known.variants ? { variants: known.variants } : {}) }
      : fresh
  }
  return merged
}

async function discoverModels() {
  if (catalogCache.models && Date.now() - catalogCache.at < CATALOG_TTL_MS) return catalogCache.models
  try {
    const d = readDesktopLogin()
    if (!d) return null
    const header = d.cookies.map((c) => `${c.name}=${c.value}`).join("; ")
    const cred = await fetchGatewayToken(header)
    const res = await fetch(`${GATEWAY_BASE}/models`, {
      headers: { Authorization: `Bearer ${cred.token}`, "User-Agent": currentUserAgent() },
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return null
    const body = await res.json()
    const list = Array.isArray(body?.data) ? body.data : []
    const models = []
    for (const m of list) {
      const id = String(m?.id ?? "")
      if (!id || INTERNAL_MODEL_RE.test(id)) continue
      const ctx = Number(m?.limit?.input ?? 0) || 192_000
      const out = Number(m?.limit?.output ?? 0) || 32_000
      models.push({
        id,
        name: id,
        context: Math.min(ctx, 1_000_000),
        output: Math.min(out, 384_000),
        reasoning: m?.thinking !== false,
      })
    }
    // Keep the two aliases the desktop app itself uses even if the gateway
    // stops listing them.
    for (const m of FALLBACK_MODELS) if (!models.some((x) => x.id === m.id)) models.unshift(m)
    if (!models.length) return null
    catalogCache = { at: Date.now(), models }
    noteLiveCatalog(models)
    return models
  } catch {
    return null
  }
}

// The id actually sent upstream for a catalog entry. Imported entries carry an
// explicit `id` (DuMate's own config may name one model twice: key "glm-5" with
// `id: "model-text"`); fallback and user entries are keyed by that id already.
function upstreamIdOf(key, def) {
  const id = def?.id
  return typeof id === "string" && id ? id : key
}

// Drop entries that cannot change what reaches the gateway.
//
// importModels() already skips an alias when its target is present in the same
// source config, but the catalog magpie lists is assembled from TWO sources:
// FALLBACK_MODELS plus the imported/snapshot entries. An account whose
// opencode.json only defines the alias ("glm-5" -> id "model-text") therefore
// ends up exposing "model-text" (from the fallback) AND "glm-5" (from the
// account), both sending "model-text" — two picker rows that are one request.
// Collapse them after the merge, keeping the entry whose key is the upstream id
// so the surviving row is named after what is actually called.
function collapseAliases(models) {
  const canonical = new Set()
  for (const [key, def] of Object.entries(models)) {
    if (upstreamIdOf(key, def) === key) canonical.add(key)
  }
  const collapsed = {}
  for (const [key, def] of Object.entries(models)) {
    if (upstreamIdOf(key, def) !== key && canonical.has(upstreamIdOf(key, def))) continue
    collapsed[key] = def
  }
  return collapsed
}

// ---- DuMate desktop login files (read-only) --------------------------------
// desktopUserDataDir() now lives in ./paths.mjs: macOS uses ~/Library/Application
// Support, Linux uses $XDG_CONFIG_HOME, Windows keeps %APPDATA%. A Windows
// install that redirects userData through a junction is followed by the OS.
// DUMATE_USER_DATA_DIR still overrides every platform default.

// The provider's picture, as magpie reads it: a data:image URI on the auth hook.
// Preference order, first hit wins:
//   1. icon.png next to this file — the app's own artwork, shipped with the plugin
//   2. the installed DuMate app's icon set — same picture, read in place
//   3. icon.svg next to this file — vector stand-in if neither PNG is there
//   4. '' — magpie then draws its generic tile
// Read-only throughout and every read is guarded, so a missing or unreadable
// icon degrades down the list instead of failing the plugin.
const MAX_ICON_URI = 1024 * 1024 // magpie's cap on the icon URI

// base64 inflates ~4/3, so measure the encoded string, not the file size.
function pngDataUri(buf) {
  if (!buf?.length) return ""
  // A file that isn't really a PNG would render as a broken image, so check
  // the signature before advertising it as image/png.
  if (!(buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)) return ""
  const encoded = buf.toString("base64")
  if (encoded.length + 32 > MAX_ICON_URI) return ""
  return `data:image/png;base64,${encoded}`
}

function iconFromPluginDir() {
  try {
    return pngDataUri(readFileSync(new URL("./icon.png", import.meta.url)))
  } catch {
    return ""
  }
}

function iconFromDesktopApp() {
  try {
    const installJson = JSON.parse(readFileSync(join(desktopUserDataDir(), "install.json"), "utf8"))
    const installDir = String(installJson?.installDir ?? "").trim()
    if (!installDir) return ""
    // magpie renders icons at 20-40px, so 256 is already past the point where a
    // bigger source helps; it just triples the base64 cost. Bigger sizes are the
    // last resort only (i.e. when 256/128 are missing from the install).
    for (const name of ["256x256.png", "128x128.png", "512x512.png"]) {
      try {
        const uri = pngDataUri(readFileSync(join(installDir, "program", "resources", "resources", "icons", name)))
        if (uri) return uri
      } catch {
        // try the next size
      }
    }
  } catch {
    // no desktop app installed — not an error
  }
  return ""
}

function iconFromBundle() {
  try {
    const svg = readFileSync(new URL("./icon.svg", import.meta.url), "utf8")
    if (!svg.trim()) return ""
    return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`
  } catch {
    return ""
  }
}

// Evaluated once at load, in the documented preference order.
const pluginIcon = iconFromPluginDir() || iconFromDesktopApp() || iconFromBundle()

function desktopEnterpriseBaseOf(options, auth) {
  // Desktop login state is enterprise when the client says so. The tenant
  // workbench host comes from the configured `enterpriseBase` option (verified
  // https *.dumate.cn), falling back to the client's own enterpriseApiBaseUrl
  // only after the same validation so a hostile auth.json cannot redirect the
  // Cookie header to an arbitrary host.
  if (auth?.activeProviderType !== "enterprise") return ""
  return enterpriseBaseOf(options) || enterpriseBaseOf({ enterpriseBase: auth?.enterpriseApiBaseUrl })
}

function readDesktopLogin(options = {}) {
  try {
    const dir = desktopUserDataDir()
    const authPath = join(dir, "auth.json")
    const keyPath = join(dir, ".cookie-key")
    const st = statSync(authPath)
    if (!st.isFile() || st.size <= 0 || st.size > 1024 * 1024) return null
    const auth = JSON.parse(readFileSync(authPath, "utf8"))
    const cookiesField = auth?.cookies
    if (typeof cookiesField !== "string" || !cookiesField) return null
    const key = readFileSync(keyPath)
    if (key.length !== 32) return null
    const buf = Buffer.from(cookiesField, "base64")
    // Cipher layout (verified against a real auth.json): iv(12) + tag(16) + ct
    const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12))
    decipher.setAuthTag(buf.subarray(12, 28))
    const plain = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8")
    const arr = JSON.parse(plain)
    if (!Array.isArray(arr) || !arr.length) return null
    // Only the *active* profile describes this login. Falling back to the first
    // profile hands account B the id of account A (issue #3); a single-profile
    // install is the only case where the sole entry is unambiguous.
    const profiles = Array.isArray(auth.accountProfiles)
      ? auth.accountProfiles.filter((p) => p && typeof p === "object")
      : []
    const profile = auth.activeProfileId
      ? profiles.find((p) => p?.profileId === auth.activeProfileId) ?? null
      : profiles.length === 1 ? profiles[0] : null
    return {
      cookies: arr,
      accountId: String(profile?.bceAccountId ?? ""),
      name: String(profile?.displayName ?? ""),
      source: "desktop",
      enterpriseBase: desktopEnterpriseBaseOf(options, auth),
    }
  } catch {
    return null
  }
}

// ---- Cookie helpers (replicates DuMate's utils/cookie.js exactly) ----------

// Serialize cookies for a hostname the way DuMate does: domain-filter, strip
// quotes, re-quote values containing : | ; = or spaces. A cookie without a
// domain cannot be attributed to either official origin, so it is never sent.
function cookieMatchesHostname(cookie, hostname) {
  if (!cookie || typeof cookie.name !== "string" || typeof cookie.domain !== "string" || !cookie.domain) return false
  const domain = cookie.domain.startsWith(".") ? cookie.domain.slice(1) : cookie.domain
  return !!hostname && (hostname === domain || hostname.endsWith("." + domain))
}

function buildCookieHeader(cookies, hostname) {
  return (Array.isArray(cookies) ? cookies : [])
    .filter((c) => cookieMatchesHostname(c, hostname))
    .map((c) => {
      let val = String(c.value ?? "").replace(/^["']+|["']+$/g, "")
      if (/[:|;=\s]/.test(val)) val = `"${val}"`
      return `${c.name}=${val}`
    })
    .join("; ")
}

// csrftoken comes from the bce-user-info cookie value for the target host.
function extractCsrfToken(cookies, hostname) {
  const hit = (Array.isArray(cookies) ? cookies : []).find((c) => c?.name === "bce-user-info" && cookieMatchesHostname(c, hostname))
  return hit ? String(hit.value ?? "").replace(/^["']+|["']+$/g, "") : ""
}

// Parse a pasted "name=value; name2=value2" string into DuMate cookie objects.
// Pasted strings carry no domain info; ".baidu.com" matches every host the
// personal console path calls (console.bce.baidu.com is a subdomain). An
// enterprise seat belongs to a different registrable domain, so it passes its
// workbench host instead — otherwise buildCookieHeader would treat those
// cookies as console cookies and send them there.
function parseCookieString(raw, domain = ".baidu.com") {
  const out = []
  for (const part of String(raw ?? "").split(/;\s*/)) {
    const idx = part.indexOf("=")
    if (idx <= 0) continue
    const name = part.slice(0, idx).trim()
    let value = part.slice(idx + 1).trim()
    if (!name) continue
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    out.push({ name, value, domain })
  }
  return out
}

// BDUSS/STOKEN/bce-sessionid are httpOnly, so document.cookie can never carry
// them — and matrix testing showed the console API needs at least bce-sessionid
// alongside the visible cookies. The browser method therefore asks for the
// DevTools Network "Cookie" request header (or the Application panel export),
// which includes httpOnly entries.
const REQUIRED_COOKIES = ["bce-sessionid"]

// The enterprise workbench host, from the plugin option `enterpriseBase`.
// Strictly https, a bare host (no path, no port, no credentials), and on
// dumate.cn: the value is prefixed to every enterprise API path, so anything
// looser — a typo, or a copied link from somewhere else — would point the
// Cookie header at a host Baidu does not control.
function enterpriseBaseOf(options) {
  const raw = String(options?.enterpriseBase ?? "").trim().replace(/\/+$/, "")
  if (!/^https:\/\/([A-Za-z0-9-]+\.)*dumate\.cn$/.test(raw)) return ""
  return raw
}

// ---- Text safety for user-facing messages ----------------------------------

// Everything a hook returns as `message` lands on the account card, in magpie's
// log and on the terminal. A remote answer is not trusted with control
// characters: a newline forges a log line, an escape sequence drives the
// terminal, and a bidi override can turn a name inside out. Visible characters
// are kept up to a length that fits a card, counting code points so a surrogate
// pair is never cut in half.
const cardText = (value, max = 200) => {
  const cleaned = String(value ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .trim()
  const points = Array.from(cleaned)
  return points.length > max ? points.slice(0, max).join("") : cleaned
}

const formatBeijingDateTime = (ms) => {
  const d = new Date(ms + 8 * 3600_000)
  const pad = (n) => String(n).padStart(2, "0")
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
}

// checkin runs under a shared 2-minute budget across every provider's accounts,
// asked one account at a time; a slow account must not eat the others' share.
// A hook cut short answers failed, which the host retries in half an hour.
const CHECKIN_BUDGET_MS = 25 * 1000

// The next 00:00 Asia/Shanghai as RFC 3339 UTC — when the vendor's check-in
// day flips. China has no DST, so a fixed +08:00 offset is exact. Returned as
// `until` so the host schedules its next ask instead of polling.
function beijingDayTurn(now = new Date()) {
  const shifted = new Date(now.getTime() + 8 * 60 * 60 * 1000)
  const nextZero = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate() + 1)
  return new Date(nextZero - 8 * 60 * 60 * 1000).toISOString()
}

// ---- Console API (GET works with plain cookie header) ----------------------

// Baidu's console redirects expired sessions to an HTML login page with HTTP
// 200 (fetch follows the 302), so an HTML body means "sign-in expired", not an
// API error — map it to signIn=expired so magpie prompts a re-login.
function consoleError(payload, fallback) {
  const msg = typeof payload?.message === "string" ? payload.message : JSON.stringify(payload?.message ?? "")
  const err = new Error(`DuMate 接口错误: ${msg || fallback}`)
  if (/登录凭证|重新登录|login/i.test(msg)) err.signIn = "expired"
  return err
}

function htmlSignInError() {
  const err = new Error("DuMate 登录态已失效（接口返回登录页），请重新登录")
  err.signIn = "expired"
  return err
}

async function consoleGet(path, cookieStr) {
  const res = await fetch(`${CONSOLE_BASE}${path}`, {
    headers: {
      Cookie: cookieStr,
      "User-Agent": currentUserAgent(),
      "dumate-version": readDesktopAppVersion(),
      "X-Dumate-Client-Type": "desktop",
      Accept: "application/json",
      Referer: `${CONSOLE_BASE}/`,
    },
    // Never follow a redirect with cookies attached. Keep the 3xx response
    // instead of rejecting it: an expired session is usually a 302 to the
    // login page, and a hard redirect error would wrongly degrade the
    // signIn=expired signal into a generic 502.
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  })
  if (res.status >= 300 && res.status < 400) throw htmlSignInError()
  const text = await res.text()
  let payload = null
  try { payload = JSON.parse(text) } catch {}
  if (payload === null || typeof payload !== "object") {
    // HTML login page (session expired) or other non-JSON body.
    if (/登录|login|<!DOCTYPE|<html/i.test(text.slice(0, 500))) throw htmlSignInError()
    throw new Error(`DuMate console HTTP ${res.status} 非 JSON 响应`)
  }
  if (!res.ok) throw new Error(`DuMate console HTTP ${res.status}`)
  if (payload?.code !== 0 || payload?.success === false) throw consoleError(payload, `code=${payload?.code}`)
  return payload?.result
}

// ---- Dual-end daily check-in ------------------------------------------------

// The activity splits the daily grant between the public Web/mobile site and
// the PC console. They are independent ledgers: hasIssued on one origin says
// nothing about the other. Keep the two profiles fixed to official origins; no
// user-configurable URL and no fabricated device id. Baidu's current version
// gate requires the same dynamic version/desktop headers on both origins.
const CHECKIN_PROFILES = [
  {
    id: "web",
    label: "Web 端",
    base: WEB_BASE,
    hostname: "dumate.baidu.com",
    requiredCookies: ["BDUSS"],
    headers: () => ({
      "User-Agent": buildWebUserAgent(),
      Accept: "application/json",
      Origin: WEB_BASE,
      Referer: `${WEB_BASE}/app`,
      "dumate-version": readDesktopAppVersion(),
      "X-Dumate-Client-Type": "desktop",
    }),
  },
  {
    id: "pc",
    label: "PC 端",
    base: CONSOLE_BASE,
    hostname: "console.bce.baidu.com",
    requiredCookies: ["bce-sessionid", "bce-user-info"],
    headers: () => ({
      "User-Agent": currentUserAgent(),
      Accept: "application/json",
      Referer: `${CONSOLE_BASE}/`,
      "dumate-version": readDesktopAppVersion(),
      "X-Dumate-Client-Type": "desktop",
    }),
  },
]

const checkinMessageText = (value) => {
  if (typeof value === "string") return value
  if (value && typeof value === "object") {
    if (typeof value.global === "string") return value.global
    const first = Object.values(value).find((v) => typeof v === "string")
    if (first) return first
  }
  return ""
}

function checkinExpiredError() {
  const err = htmlSignInError()
  err.stop = true
  return err
}

function checkinRiskError(detail) {
  const err = new Error(`DuMate 签到被验证码或风控拦截${detail ? `：${cardText(detail, 160)}` : ""}，已停止后续签到`)
  err.stop = true
  err.riskControl = true
  return err
}

function checkinVersionGateError() {
  const err = new Error("DuMate 签到版本门禁拒绝（410105）：请更新百度搭子客户端或插件版本")
  err.versionGate = true
  return err
}

async function checkinRequest(profile, path, cookies, { method = "GET", body, deadline } = {}) {
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    const err = new Error("签到超时，稍后自动重试")
    err.stop = true
    throw err
  }
  const headers = {
    Cookie: buildCookieHeader(cookies, profile.hostname),
    ...profile.headers(),
  }
  if (method === "POST") {
    headers["Content-Type"] = "application/json"
    headers.Origin = profile.base
    if (profile.id === "pc") {
      headers["X-Requested-With"] = "XMLHttpRequest"
      headers.csrftoken = extractCsrfToken(cookies, profile.hostname)
    }
  }
  let res
  try {
    res = await fetch(`${profile.base}${path}`, {
      method,
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(Math.min(20_000, remaining)),
    })
  } catch (e) {
    if (e?.name === "AbortError" || e?.name === "TimeoutError") {
      const err = new Error("签到超时，稍后自动重试")
      err.stop = true
      throw err
    }
    throw e
  }
  if (res.status >= 300 && res.status < 400) throw checkinExpiredError()
  if (res.status === 401) throw checkinExpiredError()
  const text = await res.text()
  let payload = null
  try { payload = JSON.parse(text) } catch {}
  if (payload === null || typeof payload !== "object") {
    const sample = text.slice(0, 500)
    if (/验证码|风控|安全验证|captcha|risk\s*control/i.test(sample)) throw checkinRiskError()
    if (res.status < 500 && /登录|login/i.test(sample)) throw checkinExpiredError()
    throw new Error(`DuMate ${profile.label} HTTP ${res.status} 非 JSON 响应`)
  }
  const detail = checkinMessageText(payload?.message)
  if (/验证码|风控|安全验证|captcha|risk\s*control/i.test(detail)) throw checkinRiskError(detail)
  if (/登录凭证|重新登录|login/i.test(detail)) throw checkinExpiredError()
  if (res.status === 429) throw checkinRiskError(detail)
  if (Number(payload?.code) === 410105) throw checkinVersionGateError()
  if (!res.ok) throw new Error(`DuMate ${profile.label} HTTP ${res.status}${detail ? `：${cardText(detail, 160)}` : ""}`)
  if (payload?.code !== 0 || payload?.success === false) {
    throw new Error(`DuMate ${profile.label} 接口错误: ${cardText(detail, 160) || `code=${payload?.code}`}`)
  }
  return payload?.result
}

function parseCheckinState(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.hasIssued !== "boolean") return null
  const rawPoints = value.totalPoints
  const points = rawPoints == null || rawPoints === "" ? NaN : Number(rawPoints)
  return {
    hasIssued: value.hasIssued,
    totalPoints: Number.isFinite(points) ? points : null,
    totalTimes: value.totalTimes,
    issuedToast: checkinMessageText(value.issuedToast),
    entranceText: checkinMessageText(value.entranceText),
  }
}

function otherCheckinEnd(state) {
  const text = `${state.issuedToast} ${state.entranceText}`
  if (/(?:前往|去|打开|登录|使用|在).{0,16}(?:PC|桌面)(?:端|客户端)?|(?:PC|桌面)(?:端|客户端)?.{0,16}(?:再领|领取|签到)/i.test(text)) return "pc"
  if (/(?:前往|去|打开|登录|使用|在).{0,16}(?:Web|网页|网站|手机|移动)(?:端|网站)?|(?:Web|网页|网站|手机|移动)(?:端|网站)?.{0,16}(?:再领|领取|签到)/i.test(text)) return "web"
  return ""
}

function checkinAvailability(profile, cookies) {
  const matched = (Array.isArray(cookies) ? cookies : []).filter((c) => cookieMatchesHostname(c, profile.hostname))
  const missing = profile.requiredCookies.filter((name) =>
    !matched.some((c) => c.name === name && String(c.value ?? "").trim()),
  )
  return { profile, cookies: matched, missing }
}

async function claimCheckinEnd(end, deadline) {
  const before = parseCheckinState(await checkinRequest(end.profile, CHECKIN_INFO_PATH, end.cookies, { deadline }))
  if (!before) {
    return { outcome: "failed", message: "签到状态解析失败（缺少布尔 hasIssued），未提交领取" }
  }
  if (before.hasIssued) {
    return {
      outcome: "done",
      message: `今日已签到（累计 ${cardText(before.totalTimes) || "?"} 天）`,
      pendingOther: otherCheckinEnd(before),
    }
  }
  await checkinRequest(end.profile, CHECKIN_CLAIM_PATH, end.cookies, { method: "POST", body: {}, deadline })
  let after
  try {
    after = parseCheckinState(await checkinRequest(end.profile, CHECKIN_INFO_PATH, end.cookies, { deadline }))
  } catch (e) {
    if (e?.stop) throw e
    return { outcome: "inactive", message: `签到请求已提交，但状态确认失败：${cardText(e?.message) || "请稍后重试"}` }
  }
  if (!after) {
    return { outcome: "inactive", message: "签到请求已提交，但状态解析失败，今日积分尚未确认到账" }
  }
  if (!after.hasIssued) {
    return { outcome: "inactive", message: "签到请求已提交，但今日积分尚未到账（可能延迟，稍后自动重试）" }
  }
  const delta = before.totalPoints !== null && after.totalPoints !== null
    ? Math.max(0, Math.round(after.totalPoints - before.totalPoints))
    : 0
  return {
    outcome: "claimed",
    ...(delta ? { credit: delta } : {}),
    message: `签到成功${delta ? ` +${delta} 积分` : ""}（累计 ${cardText(after.totalTimes) || "?"} 天）`,
    pendingOther: otherCheckinEnd(after),
  }
}

// GET against an arbitrary {base}{path} with the raw cookie header, for the
// enterprise edition whose APIs live on the tenant host instead of
// console.bce.baidu.com. Same expired-session rules as consoleGet: a 3xx (login
// redirect) or an HTML body means the seat died, and a 401 means the same thing
// without ambiguity.
async function endpointGet(url, cookieStr) {
  const res = await fetch(url, {
    headers: {
      Cookie: cookieStr,
      "User-Agent": currentUserAgent(),
      Accept: "application/json",
      Referer: `${new URL(url).origin}/`,
    },
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  })
  if (res.status >= 300 && res.status < 400) throw htmlSignInError()
  // 401 first, whatever the body looks like: a gateway that answers with an
  // empty body or plain "Unauthorized" is still a dead seat, and the JSON
  // branch below would otherwise downgrade it to a generic error that magpie
  // keeps retrying.
  if (res.status === 401) throw htmlSignInError()
  const text = await res.text()
  let payload = null
  try { payload = JSON.parse(text) } catch {}
  if (payload === null || typeof payload !== "object") {
    // A login page means the seat died. Only below 5xx, though: a 502/503
    // HTML error page from a proxy is the service being down, not the cookie,
    // and marking the account expired there would ask for a pointless re-login.
    if (res.status < 500 && /登录|login|<!DOCTYPE|<html/i.test(text.slice(0, 500))) throw htmlSignInError()
    throw new Error(`DuMate 接口 HTTP ${res.status} 非 JSON 响应`)
  }
  if (!res.ok) throw new Error(`DuMate 接口 HTTP ${res.status}`)
  if (payload?.code !== undefined && payload?.code !== 0) throw consoleError(payload, `code=${payload.code}`)
  return payload
}

// ---- Gateway token (single-flight cache) ------------------------------------

const tokenCache = new Map() // endpoint + cookieHeader -> { token, expiresAt, pending }

// Cache key: the endpoint is part of it, so a personal token is never served to
// an enterprise account (or the reverse) even when the cookie header is equal.
function gatewayTokenKey(cookieHeader, endpoint) {
  const base = String(endpoint?.base ?? CONSOLE_BASE).replace(/\/+$/, "")
  const path = String(endpoint?.path ?? PERSONAL_TOKEN_PATH)
  return base + " " + path + "\u0000" + cookieHeader
}

async function fetchGatewayToken(cookieHeader, endpoint) {
  const base = String(endpoint?.base ?? CONSOLE_BASE).replace(/\/+$/, "")
  const path = String(endpoint?.path ?? PERSONAL_TOKEN_PATH)
  const cacheKey = gatewayTokenKey(cookieHeader, endpoint)
  const pendingKey = cacheKey + "\u0000pending"
  const cached = tokenCache.get(cacheKey)
  if (cached && Date.now() < cached.expiresAt - 5 * 60_000) return cached
  let pending = tokenCache.get(pendingKey)
  if (!pending) {
    pending = (async () => {
      // The personal endpoint answers {code, result} and keeps its exact
      // error mapping (consoleGet). The enterprise endpoint answers a flat
      // {token, expiredAt | expired_at} and is read directly.
      const body = base === CONSOLE_BASE && path === PERSONAL_TOKEN_PATH
        ? { result: await consoleGet(path, cookieHeader) }
        : await endpointGet(base + path, cookieHeader)
      const result = body?.result ?? body
      const token = String(result?.token ?? "")
      if (!token) throw new Error("DuMate 未返回 gateway token")
      const expiresAt = result?.expired_at
        ? Date.parse(result.expired_at)
        : result?.expiredAt
          ? Date.parse(result.expiredAt)
          : Date.now() + TOKEN_TTL_MS
      return { token, expiresAt: Number.isFinite(expiresAt) && expiresAt > Date.now() ? expiresAt : Date.now() + TOKEN_TTL_MS }
    })().finally(() => tokenCache.delete(pendingKey))
    tokenCache.set(pendingKey, pending)
  }
  const next = await pending
  tokenCache.set(cacheKey, next)
  return next
}

// Enterprise seats carry the workbench host they signed in on; every enterprise
// call — token and gateway — is scoped to it.
function enterpriseEndpointOf(auth) {
  if (auth?.enterprise !== true) return undefined
  const base = enterpriseBaseOf(auth)
  return base ? { base, path: ENTERPRISE_USER_TOKEN_PATH } : null
}

// ---- Gateway model permissions ---------------------------------------------
// GET /gateway/apis/v1/models lists only the models this account may call.
// DuMate's opencode.json catalog is the app's full display list: entries the
// account has no permission for answer 403 model_access_denied, so routing to
// them only burns an attempt and puts the account in backoff. The gateway list
// is cached per account (models.mjs) and refreshed by usage() at most every 6
// hours — no network at config time.

async function refreshAllowedModels(cookies, accountKey, stateDir) {
  const header = cookies.map((c) => `${c.name}=${c.value}`).join("; ")
  const cred = await fetchGatewayToken(header)
  const res = await fetch(`${GATEWAY_BASE}/models`, {
    headers: { Authorization: `Bearer ${cred.token}`, Accept: "application/json", "User-Agent": currentUserAgent() },
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  })
  if (res.status === 401 || (res.status >= 300 && res.status < 400)) {
    tokenCache.delete(header)
    throw new Error(`DuMate gateway models HTTP ${res.status}`)
  }
  if (!res.ok) throw new Error(`DuMate gateway models HTTP ${res.status}`)
  const json = await res.json()
  const ids = [...new Set((Array.isArray(json?.data) ? json.data : []).map((m) => String(m?.id ?? "")).filter(Boolean))]
  if (!ids.length) throw new Error("DuMate gateway models 返回为空")
  saveAllowedModels(accountKey, ids, { stateDir })
  return ids
}

// A stable per-account key for the permission cache. The host does not always
// hand getAuth() an accountId/name, so fall back to a hash of the cookie header
// (same account, same cookies → same key) instead of a shared "default".
const allowedAccountKey = (auth, header) =>
  auth?.accountId || auth?.name || createHash("sha256").update(String(header || "")).digest("hex").slice(0, 16)

// ---- Plugin ----------------------------------------------------------------

export const DuMatePlugin = async (input = {}, options = {}) => {
  // Model keys registered through the config hook beyond the plugin's own
  // catalog layers (magpie merges user-added models last and wins). The loader
  // routes against a trusted set; without these, a model that worked in 0.4.0
  // would suddenly be rejected with 400 — a compatibility regression.
  const customModelKeys = new Set()
  // Bumped by config() whenever the effective model set changes; the loader's
  // routing view rebuilds lazily against it (a model deleted from the config
  // stops being trusted on the next request, not on the next sign-in).
  let customVersion = 0
  // Capture before `fetch(input, init)` shadows `input` inside the loader.
  const stateDir = input.directory
  const consoleCookies = async (auth) => {
    if (auth?.type !== "oauth" || !Array.isArray(auth.cookies) || !auth.cookies.length) throw signInError(auth)
    return auth.cookies
  }
  const signInError = (auth) => {
    const err = new Error(
      auth?.source === "desktop"
        ? "DuMate 桌面端登录态已失效，请打开百度搭子重新登录后在此重新登录"
        : "DuMate 登录态已失效，请重新登录",
    )
    err.signIn = "expired"
    return err
  }

  const cookieHeaderOf = (cookies) => cookies.map((c) => `${c.name}=${c.value}`).join("; ")

  return {
    config: async (config) => {
      config.provider ??= {}
      const was = config.provider[PROVIDER_ID] ?? {}
      const wasModels = was.models ?? {}
      // Base catalog: fallbacks + desktop/snapshot catalog + live gateway
      // catalog (issue #14: live last wins), collapsed so one upstream model
      // cannot occupy two picker rows (issue #6).
      const catalog = collapseAliases(
        withLiveCatalog(
          {
            ...Object.fromEntries(FALLBACK_MODELS.map((m) => [m.id, defFromFallback(m)])),
            // Real catalog from the active DuMate account (metadata only).
            // Falls back to the last snapshot / shipped reference when the
            // desktop config is gone. User-added models stay last and win.
            ...loadModels({ stateDir }),
          },
          // Live gateway catalog, last: it is the one source that cannot go
          // stale (issue #14). Null when signed out or offline.
          await discoverModels().catch(() => null),
        ),
      )
      // Hide catalog models this account has no gateway permission for (they
      // would answer 403 model_access_denied, issue #24). A previous config
      // may still carry the full catalog, so filter the merged table, then
      // keep entries the user added themselves (keys outside the catalog).
      const models = filterAllowedModels({ ...catalog, ...wasModels }, { stateDir })
      for (const [key, value] of Object.entries(wasModels)) {
        if (!(key in catalog) && !(key in models)) models[key] = value
      }
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: GATEWAY_BASE,
        ...was,
        models,
      }
      // Sync the loader's trust with the *current* effective config: keys
      // recorded here are rebuilt from scratch on every call, so a model the
      // host (or user) removed stops being trusted immediately instead of
      // lingering in the set (GPT-REVIEW-V050-R2 任务二).
      customModelKeys.clear()
      for (const key of Object.keys(was.models ?? {})) customModelKeys.add(String(key))
      customVersion++
    },
    provider: {
      id: PROVIDER_ID,
      // Live catalog when the gateway answers; the auto-routing aliases in
      // FALLBACK_MODELS keep the provider usable when it does not.
      async models(provider, { auth } = {}) {
        if (auth?.type === "oauth" && Array.isArray(auth.cookies) && auth.cookies.length) {
          try {
            const tokenEndpoint = enterpriseEndpointOf(auth)
            if (tokenEndpoint === null) throw new Error("enterpriseBase missing")
            const { token } = await fetchGatewayToken(cookieHeaderOf(auth.cookies), tokenEndpoint)
            const pairs = await listGatewayModels(token, auth.enterprise === true)
            if (pairs.length) return Object.fromEntries(pairs)
          } catch {
            // fall through to the static list
          }
        }
        return provider.models
      },
    },

    auth: {
      provider: PROVIDER_ID,
      icon: pluginIcon,

      async refresh(auth) {
        // Cookies have no refresh flow. For desktop-source seats, follow the
        // app: if it re-logged-in, pick up its newer cookies transparently
        // (raccoon-style) instead of forcing a magpie re-login.
        if (auth?.type !== "oauth" || auth.source !== "desktop") return undefined
        const d = readDesktopLogin(options)
        if (!d) return undefined
        const oldHeader = (auth.cookies ?? []).map((c) => `${c.name}=${c.value}`).join("; ")
        const newHeader = d.cookies.map((c) => `${c.name}=${c.value}`).join("; ")
        if (newHeader === oldHeader) return undefined
        const isEnterprise = auth?.enterprise === true
        return {
          access: "cookie:" + newHeader,
          refresh: "",
          expires: 0,
          source: "desktop",
          ...(isEnterprise
            ? {
                enterprise: true,
                enterpriseBase: enterpriseBaseOf(auth) || d.enterpriseBase,
                accountId: "ent:" + String(auth.accountId).replace(/^ent:/, ""),
              }
            : { accountId: d.accountId || auth.accountId }),
          name: d.name || auth.name || "",
          cookies: d.cookies,
        }
      },

      async loader(getAuth) {
        let auth
        try {
          auth = await getAuth()
        } catch (e) {
          return {
            baseURL: GATEWAY_BASE,
            apiKey: "dumate",
            async fetch() {
              return new Response(
                JSON.stringify({ error: { message: `DuMate 登录态读取失败: ${e?.message ?? e}`, type: "api_error" } }),
                { status: 502, headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": "kept" } },
              )
            },
          }
        }
        if (auth?.type !== "oauth" || !Array.isArray(auth.cookies) || !auth.cookies.length) {
          return {
            baseURL: GATEWAY_BASE,
            apiKey: "dumate",
            async fetch() {
              return new Response(
                JSON.stringify({ error: { message: "DuMate 未登录，请先在 Magpie 登录", type: "authentication_error" } }),
                { status: 401, headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": "expired" } },
              )
            },
          }
        }
        const cookies = auth.cookies
        // Enterprise seats carry the workbench host they signed in on; every
        // enterprise call — token and gateway — is scoped to it. Re-validated
        // here, not only at sign-in: the stored value is a file on disk, and
        // the cookie header is about to be sent to whatever host it names.
        const isEnterprise = auth?.enterprise === true
        const tokenEndpoint = enterpriseEndpointOf(auth)
        if (tokenEndpoint === null) {
          return {
            baseURL: GATEWAY_BASE,
            apiKey: "dumate",
            async fetch() {
              return new Response(
                JSON.stringify({ error: { message: "企业版登录缺少工作台域名，请重新登录", type: "authentication_error" } }),
                { status: 401, headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": "expired" } },
              )
            },
          }
        }
        // v0.5.0: identity headers the cloud gateway expects (dumate2api's web
        // chain sends exactly these; without them some models 400 with
        // "required headers invalid"). Real accountId when the auth record
        // carries a sane one, "global" otherwise — never a caller-supplied value.
        const accountId = looksLikeBceAccount(auth.accountId) && !String(auth.accountId).startsWith(SEAT_FALLBACK_PREFIX)
          ? String(auth.accountId)
          : "global"
        // Trusted model names for routing: Map of normalized lookup key ->
        // canonical API ID (the catalog's original casing — the outbound ID is
        // never recased, see routeModel). Includes the host-registered user
        // models so 0.4.0-era custom models keep working. Unknown names are
        // rejected explicitly — silently rerouting a picked model would break
        // model identity.
        //
        // Rebuilt lazily whenever config() changed the effective model set:
        // a deleted model loses trust on the next request, not the next
        // sign-in (GPT-REVIEW-V050-R2 任务二).
        let trusted = null
        let trustedVersion = -1
        const ensureTrusted = () => {
          if (trusted && trustedVersion === customVersion) return trusted
          const next = new Map()
          for (const id of [
            ...FALLBACK_MODELS.map((m) => m.id),
            ...Object.keys(loadModels({ stateDir: input.directory })),
            ...liveModelIds,
            ...customModelKeys,
          ]) {
            const key = String(id).toLowerCase()
            if (!next.has(key)) next.set(key, String(id))
          }
          trusted = next
          trustedVersion = customVersion
          return trusted
        }
        const capsFile = capsPath({ stateDir: input.directory })
        return {
          baseURL: GATEWAY_BASE,
          apiKey: "dumate",
          async fetch(input, init = {}) {
            const req = input instanceof Request ? input : null
            // Only the official chat endpoint may receive the gateway token.
            // A redirect or a rewritten URL must never leak it elsewhere.
            let target
            try { target = new URL(req ? req.url : String(input)) } catch {
              // Unparseable URL - rejected below.
            }
            const gateway = new URL(GATEWAY_BASE)
            if (!target || target.origin !== gateway.origin ||
                target.pathname !== gateway.pathname + "/chat/completions" ||
                target.username || target.password) {
              return new Response(
                JSON.stringify({ error: { message: "DuMate 仅允许请求官方聊天接口", type: "invalid_request_error" } }),
                { status: 400, headers: { "Content-Type": "application/json" } },
              )
            }
            // magpie-only headers (X-Magpie-*) must never travel upstream; the
            // effort header is consumed into the body below, the rest are dropped.
            const inbound = new Headers(init?.headers ?? req?.headers ?? {})
            const headerEffort = inbound.get("x-magpie-effort") ?? ""
            for (const h of [...inbound.keys()]) {
              if (h.startsWith("x-magpie-")) inbound.delete(h)
            }
            let bodyText = init?.body
            if (bodyText === undefined && req) bodyText = await req.clone().text()
            // Unified request transform: parse ONCE, then route → reasoning →
            // budget, then serialize ONCE. Anything that is not a JSON object
            // travels byte-for-byte unchanged.
            let outboundModel = ""
            let routeNote = null
            try {
              const parsed = JSON.parse(bodyText)
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                const routed = routeModel(parsed.model, ensureTrusted())
                if (!routed) {
                  return new Response(
                    JSON.stringify({ error: { message: `未知模型 ${String(parsed.model).slice(0, 80)}：不在当前 DuMate 可信模型清单内，已拒绝调用（不做静默改写）`, type: "invalid_request_error" } }),
                    { status: 400, headers: { "Content-Type": "application/json" } },
                  )
                }
                const originalModel = String(parsed.model)
                outboundModel = routed.outbound
                // Diagnose every real rewrite: replacement, [1M] suffix, and
                // case-equivalent names resolved to their canonical ID.
                if (originalModel !== outboundModel) {
                  routeNote = `${originalModel}=>${outboundModel}`
                }
                parsed.model = routed.outbound
                applyReasoning(parsed, pickEffort(parsed, headerEffort))
                applyBudget(parsed, { env: process.env, caps: loadCaps(capsFile) })
                bodyText = JSON.stringify(parsed)
              }
            } catch {
              // bodyText is not JSON (or not readable as one) — passthrough.
            }
            let cred
            try {
              cred = await fetchGatewayToken(cookieHeaderOf(cookies), tokenEndpoint)
            } catch (e) {
              const expired = e?.signIn === "expired"
              return new Response(
                JSON.stringify({ error: { message: e?.message ?? String(e), type: expired ? "authentication_error" : "api_error" } }),
                { status: expired ? 401 : 502, headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": expired ? "expired" : "kept" } },
              )
            }
            const headers = inbound
            headers.set("Authorization", `Bearer ${cred.token}`)
            headers.set("Content-Type", "application/json")
            headers.set("X-Dumate-Client-Type", "desktop")
            headers.set("X-Dumate-Account-Id", accountId)
            // Issue #19: some gateway model backends (glm-54 / gpt-6-astra /
            // minimax-m4) answer 400 "required headers invalid" unless the full
            // desktop header set is present — client type, app version,
            // XHR/Origin/Referer and the csrftoken derived from bce-user-info.
            // The csrftoken only comes from the active seat's cookies and is
            // skipped, never faked, when the seat has none.
            headers.set("dumate-version", readDesktopAppVersion())
            headers.set("X-Requested-With", "XMLHttpRequest")
            const originBase = isEnterprise ? enterpriseBaseOf(auth) || CONSOLE_BASE : CONSOLE_BASE
            headers.set("Origin", originBase)
            headers.set("Referer", `${originBase}/`)
            const csrfToken = extractCsrfToken(cookies, new URL(originBase).hostname)
            if (csrfToken) headers.set("csrftoken", csrfToken)
            else headers.delete("csrftoken")
            // Issue #13: some model backends (qwen4-max and friends) verify the
            // desktop device pair — a fabricated device id is rejected exactly
            // like a missing one, so only the app's real value ever goes out.
            // The personal edition bills personal points; an enterprise seat
            // must say so, because the gateway rejects a personal marker on an
            // enterprise session with 401.
            if (isEnterprise) headers.set("X-Dumate-Prd-Source", "enterprise")
            else headers.set("X-Dumate-Prd-Source", "personal")
            const deviceId = gatewayDeviceId()
            if (deviceId) headers.set("X-Dumate-Device-Id", deviceId)
            else headers.delete("X-Dumate-Device-Id")
            headers.delete("x-api-key")
            headers.delete("content-length")
            const res = await fetch(req ? req.url : input, {
              ...init,
              method: init?.method ?? req?.method ?? "POST",
              headers,
              body: bodyText,
              // Same rule as the console calls: never follow a redirect with
              // the gateway token, but keep the 3xx so it can be reported as
              // an expired session instead of an unhandled network error.
              redirect: "manual",
            })
            if ((res.status >= 300 && res.status < 400) || res.status === 401) {
              tokenCache.delete(gatewayTokenKey(cookieHeaderOf(cookies), tokenEndpoint))
              return new Response(
                JSON.stringify({ error: { message: "DuMate gateway token 已失效并清除缓存，请重试或重新登录", type: "authentication_error" } }),
                { status: 401, headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": "expired" } },
              )
            }
            if (res.status === 403) {
              // model_access_denied / channel_denied: the account is fine, this
              // model is not callable through this entry. Drop it from the
              // cached list so the next sync stops offering it.
              try {
                const peek = await res.clone().text()
                if (/model_access_denied|channel_denied/i.test(peek)) {
                  let requested = ""
                  try {
                    const text = typeof bodyText === "string" ? bodyText : new TextDecoder().decode(bodyText)
                    requested = String(JSON.parse(text)?.model ?? "")
                  } catch {}
                  if (requested) dropAllowedModel(allowedAccountKey(auth, cookieHeaderOf(cookies)), requested, { stateDir })
                }
              } catch {
                // reading the error body is best-effort only
              }
            }
            // 400 with a max_tokens range error → learn the cap for the
            // outbound model via a streaming side-channel (GPT-REVIEW-V050-R3):
            // the body's original bytes pass through a TransformStream untouched
            // (byte fidelity even for invalid UTF-8 and single multi-MB chunks —
            // nothing is staged for learning beyond an 8 KiB sample), total
            // bytes are counted and learning is abandoned past LEARN_READ_CAP,
            // and the write happens only after the caller fully consumes the
            // response. No clone(), no pre-read blocking, no decode→re-encode.
            if (res.status === 400 && outboundModel) {
              const declared = Number(res.headers.get("content-length") ?? "0")
              if (!(Number.isFinite(declared) && declared > LEARN_READ_CAP) && res.body) {
                const headers = new Headers(res.headers)
                headers.delete("content-length")
                const body = tapLearningStream(res, {
                  onLearn: (cap) => {
                    try { saveCap(capsFile, outboundModel, cap, Date.now()) } catch {
                      // Read-only store or transient FS failure — degrade silently.
                    }
                  },
                })
                return new Response(body, { status: 400, statusText: res.statusText, headers })
              }
              return res
            }
            if (routeNote) {
              // Tag the response without buffering it: streaming bodies pass
              // through as a stream, only the header set is amended.
              try {
                const echoed = new Headers(res.headers)
                echoed.set("X-Magpie-Dumate-Route", routeNote)
                return new Response(res.body, { status: res.status, statusText: res.statusText, headers: echoed })
              } catch {
                return res
              }
            }
            return res
          },
        }
      },

      async usage(getAuth) {
        let auth
        try {
          auth = await getAuth()
        } catch (e) {
          return { error: cardText(e?.message) || "登录态读取失败", signIn: e?.signIn === "expired" ? "expired" : "kept" }
        }
        if (auth?.type !== "oauth" || !Array.isArray(auth.cookies) || !auth.cookies.length) {
          return { error: "没有登录信息，请先在 Magpie 登录", signIn: "kept" }
        }
        // Enterprise edition: the tenant's resource points live in its admin
        // console, not in any API this plugin may read. What is worth showing
        // is whether the workbench cookie still works — a 200 on the user
        // endpoint is the only proof available.
        if (auth.enterprise === true) {
          const entBase = enterpriseBaseOf(auth)
          if (!entBase) return { error: "企业版登录缺少工作台域名，请重新登录", signIn: "expired" }
          try {
            const payload = await endpointGet(entBase + ENTERPRISE_USER_PATH, cookieHeaderOf(auth.cookies))
            const info = payload?.result ?? payload
            return {
              plan: "企业版 · " + cardText(info?.tenantName),
              user: cardText(info?.displayName) || auth.name || "DuMate",
              balance: "资源点见企业管理后台",
              signIn: "kept",
            }
          } catch (e) {
            return {
              error: e?.signIn === "expired" ? "企业版登录态已失效" : (cardText(e?.message) || "企业用量查询失败"),
              signIn: e?.signIn === "expired" ? "expired" : "kept",
            }
          }
        }
        try {
          const cookies = await consoleCookies(auth)
          const header = cookieHeaderOf(cookies)
          const accountKey = allowedAccountKey(auth, header)
          if (needsAllowedRefresh(accountKey, { stateDir })) {
            // Refresh the account's real model permissions (GET /models) in the
            // background; the next sync/load hides models that answer 403.
            void refreshAllowedModels(cookies, accountKey, stateDir).catch(() => {})
          }
          let overviewError = null
          const [overview, info] = await Promise.all([
            consoleGet(
              "/api/dumate/points/quota_overview?timezone=Asia%2FShanghai&clientType=desktop&ignoreLoginBonus=true",
              header,
            ).catch((e) => {
              overviewError = e
              return null
            }),
            consoleGet("/api/dumate/points/loginBonusInfo", header).catch(() => null),
          ])
          // A dead session is a sign-in problem, not "the quota endpoint is
          // down": rethrow so the signIn=expired marker survives and magpie
          // asks for a re-login instead of retrying a session that cannot work.
          if (!overview) throw overviewError ?? new Error("quota_overview 不可用")
          const total = parseFloat(overview.totalPoints) || 0
          const used = parseFloat(overview.usedPoints) || 0
          const packs = [...(overview.subscription ?? []), ...(overview.incremental ?? [])]
          let soonest = null
          const daily = new Map()
          for (const p of packs) {
            // An active pack can be partly spent. Its own remainder, never
            // its face value, is what can still expire.
            const remaining = Math.max(0, (parseFloat(p?.totalPoints) || 0) - (parseFloat(p?.usedPoints) || 0))
            // expireDate can be null on never-expiring packs — Number(null)*1000
            // would yield 1970, so guard it.
            const expMs = p?.expireDate == null ? NaN : Number(p.expireDate) * 1000
            if (p?.source === "daily_login_grant" && Number.isFinite(expMs) && expMs > 0) {
              const d = daily.get(expMs) ?? { ms: expMs, used: 0, total: 0, remaining: 0 }
              d.used += parseFloat(p?.usedPoints) || 0
              d.total += parseFloat(p?.totalPoints) || 0
              d.remaining += remaining
              daily.set(expMs, d)
            }
            if (p?.status !== "active" || remaining <= 0) continue
            if (!Number.isFinite(expMs) || expMs <= 0) continue
            if (!soonest || expMs < soonest.ms) soonest = { ms: expMs, points: remaining }
            else if (expMs === soonest.ms) soonest.points += remaining
          }
          const windows = []
          if (daily.size) {
            const d = [...daily.values()].sort((a, b) => a.ms - b.ms)[0]
            windows.push({
              name: "Daily login",
              used: d.total > 0 ? (100 * d.used) / d.total : 0,
              display: `${d.used.toFixed(2)} / ${d.total.toFixed(2)} · 今日剩 ${d.remaining.toFixed(2)}`,
              amount: d.used,
              limit: d.total,
              unit: "points",
              ...(d.remaining > 0 ? { runsOutAt: new Date(d.ms).toISOString(), runsOut: d.remaining } : {}),
              // This is a view of packs already included in Points, not an
              // additional balance or a second pool for routing to count.
              aside: true,
            })
          }
          windows.push({
            name: "Points",
            used: total > 0 ? (100 * used) / total : 0,
            display: `${used.toFixed(2)} / ${total.toFixed(2)}`,
            amount: used,
            limit: total,
            // PR#10: Magpie only books daily credit use for a recognized unit;
            // a generic quota yields no such row.
            unit: "credits",
            ...(soonest
              ? { runsOutAt: new Date(soonest.ms).toISOString(), runsOut: Math.min(Math.max(0, total - used), soonest.points) }
              : {}),
          })
          // PR#8: the soonest expiry as its own text row (Beijing time).
          if (soonest) {
            windows.push({
              name: "最近到期",
              used: 0,
              display: `${formatBeijingDateTime(soonest.ms)} (${Math.min(Math.max(0, total - used), soonest.points).toFixed(2)} 积分)`,
              text: true,
              runsOutAt: new Date(soonest.ms).toISOString(),
            })
          }
          return {
            plan: info && info.totalTimes ? `已签到 ${info.totalTimes} 天` : "Free",
            balance: `${(total - used).toFixed(2)} 积分`,
            windows,
            user: auth.name || auth.accountId || "DuMate",
            signIn: "kept",
          }
        } catch (e) {
          return { error: cardText(e?.message) || "用量查询失败", signIn: e?.signIn === "expired" ? "expired" : "kept" }
        }
      },

      // Daily check-in. magpie asks once per Beijing day per signed-in account
      // while the provider's check-in switch is on, and again later that day
      // after a failure.
      //
      // Outcomes (the host's vocabulary): done = already claimed today,
      // claimed = this run claimed it, inactive = touched but nothing was
      // granted, failed = nothing claimed and worth retrying. `signIn:
      // "expired"` on a failed result tells magpie to mark the account and stop
      // retrying until the user signs in again.
      async checkin(getAuth) {
        let auth
        try {
          auth = await getAuth()
        } catch (e) {
          return {
            outcome: "failed",
            message: cardText(e?.message) || "登录态读取失败",
            ...(e?.signIn === "expired" ? { signIn: "expired" } : {}),
          }
        }
        if (auth?.type !== "oauth" || !Array.isArray(auth.cookies) || !auth.cookies.length) {
          return { outcome: "failed", message: "没有登录信息，请先在 Magpie 登录" }
        }
        // The enterprise edition has no personal check-in at all: asking the
        // personal endpoint would only produce a misleading failure.
        if (auth.enterprise === true) {
          return { outcome: "inactive", message: "企业版账号不支持个人签到" }
        }
        const deadline = Date.now() + CHECKIN_BUDGET_MS
        try {
          const cookies = await consoleCookies(auth)
          const ends = CHECKIN_PROFILES.map((profile) => checkinAvailability(profile, cookies))
          const eligible = ends.filter((end) => !end.missing.length)
          if (!eligible.length) {
            return {
              outcome: "failed",
              message: ends.map((end) => `${end.profile.label}：缺少 ${end.missing.join(" / ")} Cookie`).join("；"),
            }
          }

          const results = []
          for (const end of eligible) {
            let result
            try {
              result = await claimCheckinEnd(end, deadline)
            } catch (e) {
              result = {
                outcome: "failed",
                message: cardText(e?.message) || "签到失败",
                ...(e?.signIn === "expired" ? { signIn: "expired" } : {}),
                ...(e?.versionGate ? { versionGate: true } : {}),
                ...(e?.riskControl ? { riskControl: true } : {}),
                ...(e?.stop ? { stop: true } : {}),
              }
            }
            results.push({ ...end, ...result })

            // A completed end can explicitly point at the other end. If that
            // end has no usable cookies, do not report the whole day as done.
            if (result.pendingOther) {
              const other = ends.find((candidate) => candidate.profile.id === result.pendingOther)
              if (other?.missing.length && !results.some((r) => r.profile.id === other.profile.id)) {
                results.push({
                  ...other,
                  outcome: "failed",
                  message: `缺少 ${other.missing.join(" / ")} Cookie，无法领取提示中的另一端积分`,
                })
              }
            }
            // Login expiry, captcha/risk control, and budget exhaustion are
            // terminal for this run. Never retry or switch shapes to bypass.
            if (result.stop) break
          }

          const anyClaimed = results.some((r) => r.outcome === "claimed")
          const unresolvedHint = results.some((r) => r.pendingOther && !results.some((other) =>
            other.profile.id === r.pendingOther && (other.outcome === "done" || other.outcome === "claimed"),
          ))
          const allDone = results.every((r) => r.outcome === "done") && !unresolvedHint
          const allFailed = results.every((r) => r.outcome === "failed")
          const anyFailed = results.some((r) => r.outcome === "failed")
          const allConfirmed = results.every((r) => r.outcome === "done" || r.outcome === "claimed") && !unresolvedHint
          const outcome = anyClaimed ? "claimed" : allDone ? "done" : allFailed || anyFailed ? "failed" : "inactive"
          const credit = results.reduce((sum, r) => sum + (Number.isFinite(r.credit) ? r.credit : 0), 0)
          return {
            outcome,
            ...(credit ? { credit } : {}),
            // Only a fully confirmed day is locked until the next Beijing reset.
            // Inactive, unconfirmed, and partial-failure results stay retryable.
            ...(allConfirmed ? { until: beijingDayTurn() } : {}),
            message: results.map((r) => `${r.profile.label}：${r.message}`).join("；"),
            ...(results.some((r) => r.signIn === "expired") ? { signIn: "expired" } : {}),
            ...(results.some((r) => r.versionGate) ? { versionGate: true } : {}),
            ...(results.some((r) => r.riskControl) ? { riskControl: true } : {}),
          }
        } catch (e) {
          return {
            outcome: "failed",
            message: cardText(e?.message) || "签到失败",
            ...(e?.signIn === "expired" ? { signIn: "expired" } : {}),
          }
        }
      },

      methods: [
        {
          type: "oauth",
          label: "百度搭子桌面端登录态（本机 auth.json，只读复用）",
          authorize: async () => ({
            url: "",
            instructions: "直接复用本机百度搭子客户端的登录态（读取 auth.json + .cookie-key，只读，不写任何文件）。",
            method: "auto",
            async callback() {
              const d = readDesktopLogin(options)
              if (!d) {
                return {
                  type: "failed",
                  error: "未检测到本机百度搭子登录态（qianfan-desktop-app/auth.json）。请先安装并登录百度搭子，或改用浏览器登录方式。",
                }
              }
              const entBase = d.enterpriseBase
              if (entBase) {
                // The desktop client's active seat is an enterprise tenant. Validate
                // its cookie against the tenant workbench and give it its own
                // accountId so it cannot overwrite a personal seat on the same
                // bceAccountId (mirrors the enterprise cookie method below).
                let info = null
                try {
                  const payload = await endpointGet(entBase + ENTERPRISE_USER_PATH, buildCookieHeader(d.cookies, new URL(entBase).hostname))
                  info = payload?.result ?? payload
                } catch (e) {
                  return {
                    type: "failed",
                    error: `企业版桌面登录态验证失败：${e?.message ?? e}。请在百度搭子桌面端重新登录，或改用企业版 Cookie 登录方式。`,
                  }
                }
                return {
                  type: "success",
                  access: "cookie:" + d.cookies.map((c) => `${c.name}=${c.value}`).join("; "),
                  refresh: "",
                  expires: 0,
                  source: "desktop",
                  enterprise: true,
                  enterpriseBase: entBase,
                  accountId: "ent:" + String(info?.tenantId || info?.bceAccountId || info?.userId || d.accountId || PROVIDER_NAME),
                  name: cardText(info?.displayName) || cardText(d.name),
                  cookies: d.cookies,
                }
              }
              return {
                type: "success",
                access: "cookie:" + d.cookies.map((c) => `${c.name}=${c.value}`).join("; "),
                refresh: "",
                expires: 0,
                source: "desktop",
                accountId: seatAccountId({ bceAccountId: d.accountId, name: d.name, cookies: d.cookies }),
                name: d.name || "",
                cookies: d.cookies,
              }
            },
          }),
        },
        {
          type: "oauth",
          label: "百度账号浏览器登录（无需安装百度搭子）",
          authorize: async () => ({
            url: LOGIN_URL,
            instructions:
              "1. 点击上方链接在浏览器登录百度账号（登录成功后会跳到 console.bce.baidu.com）。\n" +
              "2. 登录完成后，在 console.bce.baidu.com 页面按 F12 打开 DevTools → Network（网络）面板，刷新页面，点第一个请求。\n" +
              "3. 在 Request Headers（请求标头）里找到 Cookie 一行，右键 → Copy value（复制值），把整段粘贴到下方。\n" +
              "（不要用 document.cookie：关键登录 Cookie 是 httpOnly，控制台拿不到）",
            method: "code",
            async callback(input) {
              const raw = String(input ?? "").trim().replace(/^["']|["']$/g, "")
              if (!raw || !raw.includes("=")) return { type: "failed", error: "请粘贴请求头中 Cookie 行的完整值" }
              const cookies = parseCookieString(raw)
              const missing = REQUIRED_COOKIES.filter((n) => !cookies.some((c) => c.name === n))
              if (missing.length) {
                return { type: "failed", error: `Cookie 缺少关键字段：${missing.join(", ")}。请确认复制的是 DevTools Network 面板请求头里的 Cookie 值（不是 document.cookie）` }
              }
              const header = cookies.map((c) => `${c.name}=${c.value}`).join("; ")
              // Probe: validate the cookies actually work before accepting.
              let info = null
              try {
                info = await consoleGet("/api/dumate/user/info", header)
              } catch (e) {
                return { type: "failed", error: `Cookie 验证失败：${e?.message ?? e}。请重新登录并复制新的 Cookie` }
              }
              return {
                type: "success",
                access: "cookie:" + header,
                refresh: "",
                expires: 0,
                source: "browser",
                accountId: seatAccountId({ bceAccountId: info?.bceAccountId, name: info?.displayName, cookies }),
                name: String(info?.displayName ?? ""),
                cookies,
              }
            },
          }),
        },
        {
          type: "oauth",
          label: "手动粘贴 Cookie 字符串",
          authorize: async () => ({
            url: "",
            instructions: "粘贴完整的 Cookie 字符串（name=value; name2=value2 格式，需包含 bce-sessionid，来自 console.bce.baidu.com 的请求头）：",
            method: "code",
            async callback(input) {
              const raw = String(input ?? "").trim()
              const cookies = parseCookieString(raw)
              if (cookies.length < 2) return { type: "failed", error: "无法解析 Cookie 字符串" }
              const missing = REQUIRED_COOKIES.filter((n) => !cookies.some((c) => c.name === n))
              if (missing.length) return { type: "failed", error: `Cookie 缺少关键字段：${missing.join(", ")}` }
              const header = cookies.map((c) => `${c.name}=${c.value}`).join("; ")
              let info = null
              try {
                info = await consoleGet("/api/dumate/user/info", header)
              } catch (e) {
                return { type: "failed", error: `Cookie 验证失败：${e?.message ?? e}` }
              }
              return {
                type: "success",
                access: "cookie:" + header,
                refresh: "",
                expires: 0,
                source: "manual",
                accountId: seatAccountId({ bceAccountId: info?.bceAccountId, name: info?.displayName, cookies }),
                name: String(info?.displayName ?? ""),
                cookies,
              }
            },
          }),
        },
        {
          type: "oauth",
          label: "百度搭子企业版（企业工作台 Cookie）",
          authorize: async () => {
            const base = enterpriseBaseOf(options)
            if (!base) {
              return {
                url: "",
                instructions:
                  "企业版需要先配置企业工作台地址：在插件选项里设置 {\"enterpriseBase\":\"<你的工作台域名>\"}" +
                  "（协议必须是 https，例如 magpie plugin options magpie-dumate '{\"enterpriseBase\":\"...\"}'），再来登录。",
                method: "code",
                async callback() {
                  return { type: "failed", error: "尚未配置企业工作台域名（插件选项 enterpriseBase），请先设置后再登录" }
                },
              }
            }
            return {
              url: base + "/ent-app",
              instructions:
                "1. 点击上方链接打开企业工作台并登录。\n" +
                "2. 登录后按 F12 打开 DevTools → Network（网络）面板，点任一发往该工作台域名的请求。\n" +
                "3. 在 Request Headers（请求标头）里找到 Cookie 一行，右键 → Copy value（复制值），把整段粘贴到下方。\n" +
                "（不要用 document.cookie：关键登录 Cookie 是 httpOnly，控制台拿不到）",
              method: "code",
              async callback(input) {
                const raw = String(input ?? "").trim().replace(/^["']|["']$/g, "")
                const cookies = parseCookieString(raw, "." + new URL(base).hostname)
                // Enterprise cookie names differ from the personal console's,
                // so only the shape can be checked here; the probe below is
                // what actually proves the seat.
                if (cookies.length < 2) return { type: "failed", error: "无法解析 Cookie 字符串，请粘贴请求头里 Cookie 整行的值" }
                const header = cookies.map((c) => `${c.name}=${c.value}`).join("; ")
                let payload = null
                try {
                  payload = await endpointGet(base + ENTERPRISE_USER_PATH, header)
                } catch (e) {
                  return { type: "failed", error: `企业 Cookie 验证失败：${e?.message ?? e}。请重新登录并复制新的 Cookie` }
                }
                const info = payload?.result ?? payload
                return {
                  type: "success",
                  access: "cookie:" + header,
                  refresh: "",
                  expires: 0,
                  source: "enterprise",
                  enterprise: true,
                  enterpriseBase: base,
                  // The same person can hold a personal seat and an enterprise
                  // seat (same bceAccountId, two quota pools). Magpie keys
                  // accounts by accountId, so an enterprise seat needs its own
                  // key or signing in would overwrite the personal sign-in.
                  accountId: "ent:" + String(info?.tenantId || info?.bceAccountId || info?.userId || PROVIDER_NAME),
                  name: cardText(info?.displayName) || cardText(info?.tenantName) || "",
                  cookies,
                }
              },
            }
          },
        },
      ],
    },
  }
}

export default DuMatePlugin

// Test hooks: pure helpers exported for unit tests (no network).
export const _internal = {
  seatAccountId,
  enterpriseBaseOf,
  noteLiveCatalog,
  liveModelIds,
  withLiveCatalog,
  readDeviceId,
  parseCookieString,
  buildCookieHeader,
  extractCsrfToken,
  readDesktopLogin,
  desktopUserDataDir,
  iconFromPluginDir,
  iconFromDesktopApp,
  iconFromBundle,
  currentUserAgent,
  readDesktopAppVersion,
  beijingDayTurn,
  filterAllowedModels,
  needsAllowedRefresh,
  refreshAllowedModels,
}
