// Keep magpie's shared reasoning levels while sending DuMate's own switches.
// Contributed by RanceLee (公众号 HelloRanceLee, 2026-11-13).
//
// DuMate only understands "thinking on/off" for deepseek-v41-flash; "low" and
// "high" resolve to the same upstream strength. The four UI levels are kept so
// switching providers does not lose the selection, but this does NOT claim the
// upstream offers four distinct reasoning budgets.
const AUTO_MODELS = new Set(["model-text", "dm-auto-model/text.L0"])
const MODEL_ALIASES = new Map([["ernie-4.5-turbo-vl-32k", "model-text"]])
export function normalizeReasoningBody(body) {
  let text
  if (typeof body === "string") text = body
  else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) text = new TextDecoder().decode(body)
  else return body
  let request
  try { request = JSON.parse(text) } catch { return body }

  let changed = false
  const alias = MODEL_ALIASES.get(request?.model)
  if (alias) {
    request.model = alias
    changed = true
  }

  if (AUTO_MODELS.has(request?.model)) {
    const hasExplicitThinking = request.thinking !== undefined || request.enable_thinking !== undefined
    if (!hasExplicitThinking && request.reasoning_effort === undefined) {
      request.thinking = { type: "disabled" }
      request.enable_thinking = false
      changed = true
    } else if (request.reasoning_effort === "none") {
      delete request.reasoning_effort
      request.thinking = { ...request.thinking, type: "disabled" }
      request.enable_thinking = false
      changed = true
    }
  }

  if (request?.model !== "deepseek-v41-flash" || !["none", "low", "high", "max"].includes(request.reasoning_effort)) {
    return changed ? JSON.stringify(request) : body
  }

  const enabled = request.reasoning_effort !== "none"
  if (!enabled) delete request.reasoning_effort
  else if (request.reasoning_effort === "low") request.reasoning_effort = "high"
  // An explicit effort wins over conflicting switches left by an SDK/variant.
  request.thinking = { ...request.thinking, type: enabled ? "enabled" : "disabled" }
  request.enable_thinking = enabled
  return JSON.stringify(request)
}
