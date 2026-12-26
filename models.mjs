// Import DuMate's real model catalog (metadata only) and keep an independent
// snapshot under magpie's own config directory.
//
// RanceLee (公众号 HelloRanceLee, 2026-11-13) pointed out that 0.2.1 shipped
// only two hardcoded fallback models with no real context metadata. His fix
// reads the active account's opencode.json, strips everything that is not
// model metadata, and persists a sanitized snapshot so uninstalling DuMate
// cannot wipe the model list. See README.md -> 致谢.
import { readFileSync, statSync, writeFileSync, renameSync, unlinkSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"
import { discoverConfig } from "./paths.mjs"

// Keep this distinct from any community fork's directory: both plugins may be
// installed side by side and must not overwrite each other's snapshot.
export const SNAPSHOT_DIR_NAME = "magpie-dumate"

const validId = (id) => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,159}$/.test(id)
const positive = (n) => Number.isSafeInteger(n) && n > 0
const modalities = (list) => Array.isArray(list)
  ? [...new Set(list.filter((x) => ["text", "image", "audio", "video", "pdf"].includes(x)))]
  : ["text"]

// Only models whose reasoning controls are demonstrated on the real gateway
// advertise levels (2026-11-17 live probes; README「推理档位」has the table).
// Today that is deepseek-v41-flash alone: glm-53's reasoning_effort actually
// disables thinking, the auto routers and kimi fluctuate inside noise, and
// deepseek-v4-pro ran at or below its low level. Everything else stays silent —
// a model that cannot honour levels must not offer them.
//
// The whitelist lives in reasoning.mjs (single source, CR-001); this module
// only reads it, so a model can never advertise levels the request path would
// not honour.
import { REASONING } from "./reasoning.mjs"

function readJson(path) {
  const st = statSync(path)
  if (!st.isFile() || st.size <= 0 || st.size > 2 * 1024 * 1024) throw new Error("Invalid model catalog size")
  return JSON.parse(readFileSync(path, "utf8"))
}

// `model-tm-*` are real chat models (tm entries; model-tm-deepseek answers
// with body text, model-tm-qwen-small maps to qwen3.5-35b-a3b), unlike the
// routing/followup/aiassist `model-*` internals. Excluding the whole prefix
// hid DeepSeek from the picker (issue #28).
const CHAT_MODEL_DISPLAY_NAMES = Object.freeze({
  "model-text": "智能路由（DeepSeek V4.1 Flash 后端）",
  "dm-auto-model/text.L0": "自动路由 L0（DeepSeek V4.1 Flash 后端）",
  "model-tm-deepseek": "DeepSeek（model-tm-deepseek）",
  "model-tm-qwen-small": "Qwen Small（model-tm-qwen-small）",
})
const isInternalDesktopKey = (key) =>
  key.startsWith("model-") && key !== "model-text" && !/^model-tm-[\w.-]+$/i.test(key)

// Only model metadata crosses this boundary. Endpoints, apiKey, headers,
// plugins, commands and permissions from the source config are never copied.
export function importModels(config) {
  const source = config?.provider?.QianfanPersonalQuota?.models
  if (!source || typeof source !== "object" || Array.isArray(source)) throw new Error("Missing DuMate model catalog")
  const models = Object.create(null)
  let excluded = 0
  for (const [key, value] of Object.entries(source)) {
    const id = value?.id ?? key
    if (!validId(key) || !validId(id) || !value || typeof value !== "object") continue
    // Internal task routers, mocks, OCR, embeddings, rerankers and the
    // dedicated image generator are not chat entries.
    if (isInternalDesktopKey(key) ||
        /(?:embedding|reranker|ocr|^llm-mock$|^dumate-image)/i.test(key)) {
      excluded++
      continue
    }
    // A display alias pointing at a real entry of its own is a duplicate.
    if (key !== id && Object.hasOwn(source, id)) {
      excluded++
      continue
    }
    const context = value.limit?.context ?? value.limit?.input
    const output = value.limit?.output
    if (!positive(context) || !positive(output)) continue
    const input = modalities(value.modalities?.input)
    if (!input.includes("text")) continue
    const variants = REASONING[id]
    models[key] = {
      id,
      // e.g. the old "glm-5" key actually calls "model-text".
      name: CHAT_MODEL_DISPLAY_NAMES[key] || (key === id ? key : `${key} (API: ${id})`),
      limit: { context, output },
      tool_call: value.tool_call !== false,
      // The registry's own thinking/capabilities fields are untrusted: the
      // cloud pushes thinking:{mode:"never"} for every entry, including models
      // that think by default. The whitelist is the authoritative source.
      reasoning: !!variants || value.reasoning === true || value.capabilities?.reasoning === true,
      ...(variants ? { variants } : {}),
      attachment: input.some((x) => x !== "text"),
      modalities: { input, output: ["text"] },
    }
  }
  if (!Object.keys(models).length) throw new Error("No chat models in DuMate catalog")
  return { schema: 1, models, excluded }
}

// Snapshots are re-validated through the same filter, so a tampered or stale
// snapshot cannot smuggle an endpoint or a key into the provider config.
function fromSnapshot(snapshot) {
  if (snapshot?.schema !== 1) throw new Error("Unsupported catalog schema")
  return importModels({ provider: { QianfanPersonalQuota: { models: snapshot.models } } }).models
}

function saveSnapshot(path, catalog) {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(catalog, null, 2) + "\n", { mode: 0o600, flag: "wx" })
    renameSync(temp, path)
  } finally {
    try { unlinkSync(temp) } catch {
      // rename succeeded (or the temp file never existed) - nothing to clean.
    }
  }
}

// stateDir is magpie's plugin directory passed to the plugin factory. If the
// host does not supply it, fall back to magpie's standard config location.
export function loadModels({ sourcePath, snapshotPath, stateDir, userDataDir, env = process.env } = {}) {
  const store = join(stateDir || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie"), SNAPSHOT_DIR_NAME)
  snapshotPath ??= join(store, "models.snapshot.json")
  sourcePath ??= discoverConfig({ userDataDir, env })
  try {
    if (!sourcePath) throw new Error("Desktop model source unavailable")
    const catalog = importModels(readJson(sourcePath))
    try {
      if (JSON.stringify(readJson(snapshotPath)) === JSON.stringify(catalog)) return catalog.models
    } catch {
      // No usable snapshot yet - write one below.
    }
    try {
      if (snapshotPath === join(store, "models.snapshot.json")) mkdirSync(store, { recursive: true, mode: 0o700 })
      saveSnapshot(snapshotPath, catalog)
    } catch {
      // A read-only config dir must not break model discovery.
    }
    return catalog.models
  } catch {
    // Source missing or damaged: keep the last valid catalog, never clear it.
    try { return fromSnapshot(readJson(snapshotPath)) } catch {
      // Fresh install with no snapshot: use the dated reference catalog.
    }
    try { return fromSnapshot(readJson(new URL("./models.default.json", import.meta.url))) } catch {
      // Nothing usable - the plugin's hardcoded fallbacks still apply.
    }
    return {}
  }
}

// ---- Gateway model permissions ---------------------------------------------
// GET /gateway/apis/v1/models lists only the models the account may call.
// DuMate's opencode.json catalog is the app's full display list: entries the
// account has no permission for answer 403 model_access_denied, so routing to
// them only burns an attempt and puts the account in backoff. The gateway list
// is cached per account under magpie's own state dir (never inside DuMate's
// files) so the model picker only offers models that actually work.

export const ALLOWED_TTL_MS = 6 * 60 * 60 * 1000
const ALLOWED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const ALLOWED_STORE_NAME = "models.allowed.json"

export function allowedStorePath({ stateDir, env = process.env } = {}) {
  const store = stateDir || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie")
  return join(store, SNAPSHOT_DIR_NAME, ALLOWED_STORE_NAME)
}

export function readAllowedStore(options = {}) {
  try {
    const raw = JSON.parse(readFileSync(allowedStorePath(options), "utf8"))
    if (raw?.schema !== 1 || !raw.accounts || typeof raw.accounts !== "object" || Array.isArray(raw.accounts)) return null
    return raw
  } catch {
    return null
  }
}

function writeAllowedStore(options, store) {
  const path = allowedStorePath(options)
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 })
    writeFileSync(temp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600, flag: "wx" })
    renameSync(temp, path)
  } catch {
    try { unlinkSync(temp) } catch {}
  }
}

export function needsAllowedRefresh(accountKey, options = {}) {
  const entry = readAllowedStore(options)?.accounts?.[accountKey]
  if (!entry || !Array.isArray(entry.ids) || !entry.ids.length) return true
  return Date.now() - Date.parse(entry.fetchedAt || "") > ALLOWED_TTL_MS
}

export function saveAllowedModels(accountKey, ids, options = {}) {
  const store = readAllowedStore(options) ?? { schema: 1, accounts: {} }
  store.accounts[accountKey] = { fetchedAt: new Date().toISOString(), ids }
  writeAllowedStore(options, store)
}

export function dropAllowedModel(accountKey, model, options = {}) {
  const store = readAllowedStore(options)
  const entry = store?.accounts?.[accountKey]
  if (!entry || !Array.isArray(entry.ids) || !entry.ids.includes(model)) return
  entry.ids = entry.ids.filter((id) => id !== model)
  entry.fetchedAt = new Date().toISOString()
  writeAllowedStore(options, store)
}

// Intersect the accounts we know (a model every configured account may call);
// with no fresh account entry the catalog is left untouched.
export function filterAllowedModels(models, options = {}) {
  const entries = Object.values(readAllowedStore(options)?.accounts ?? {}).filter((e) =>
    e && Array.isArray(e.ids) && e.ids.length && Date.now() - Date.parse(e.fetchedAt || "") <= ALLOWED_MAX_AGE_MS,
  )
  if (!entries.length) return models
  const allowed = new Set(entries[0].ids)
  for (const entry of entries.slice(1)) {
    const other = new Set(entry.ids)
    for (const id of [...allowed]) if (!other.has(id)) allowed.delete(id)
  }
  if (Array.isArray(models)) return models.filter((m) => allowed.has(m?.id) || allowed.has(m?.apiId))
  const out = {}
  for (const [key, value] of Object.entries(models)) {
    if (allowed.has(key) || (value?.id && allowed.has(value.id))) out[key] = value
  }
  return out
}
