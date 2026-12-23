// Regression tests for the daily_login_grant window and per-pack expiry (#15).
import { DuMatePlugin } from "../index.mjs"

const ok = (n) => console.log(`  PASS ${n}`)
const fail = (n, e) => { console.error(`  FAIL ${n}:`, e?.message ?? e); process.exitCode = 1 }
const hooks = await DuMatePlugin({})
const seat = { type: "oauth", cookies: [{ name: "bce-sessionid", value: "v15", domain: ".baidu.com" }], source: "manual" }
const realFetch = globalThis.fetch
const pack = (source, used, total, expireDate, status = "active") => ({ source, usedPoints: String(used), totalPoints: String(total), expireDate: String(expireDate), status })

async function usage(incremental, subscription = []) {
  const used = [...incremental, ...subscription].reduce((n, p) => n + Number(p.usedPoints), 0)
  const total = [...incremental, ...subscription].reduce((n, p) => n + Number(p.totalPoints), 0)
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input?.url ?? ""
    if (url.includes("quota_overview")) return new Response(JSON.stringify({ code: 0, result: { totalPoints: String(total), usedPoints: String(used), subscription, incremental } }), { status: 200 })
    if (url.includes("loginBonusInfo")) return new Response(JSON.stringify({ code: 0, result: { totalTimes: 1, hasIssued: true } }), { status: 200 })
    throw new Error("unexpected request: " + url)
  }
  const u = await hooks.auth.usage(async () => seat)
  if (u.error) throw new Error(u.error)
  return u
}

function expect(cond, message) { if (!cond) throw new Error(message) }

try {
  // A partially spent daily pack: expose today's use, not only the account total.
  {
    const u = await usage([
      pack("daily_login_grant", 40, 100, 1796140800),
      pack("login_bonus", 0, 500, 1798646399),
    ])
    // PR#8 adds an optional "最近到期" text row; it is not a balance window.
    expect(u.windows.filter((w) => w.text !== true).length === 2, "daily and total windows should be separate")
    const d = u.windows[0]
    expect(d.name === "Daily login" && d.aside === true, "daily window must be an aside view, not a second balance")
    expect(d.display === "40.00 / 100.00 · 今日剩 60.00", "daily used/remaining: " + d.display)
    expect(d.runsOut === 60, "daily expiry must be the pack remainder: " + d.runsOut)
    const total = u.windows[1]
    expect(total.runsOut === 60, "soonest pack expiry must also be the remainder: " + total.runsOut)
    ok("partial daily pack: 40 / 100, 60 left, runsOut=60")
  }

  // A fully spent pack is `used`, not active: no face-value expiry survives.
  {
    const u = await usage([
      pack("daily_login_grant", 100, 100, 1796140800, "used"),
      pack("login_bonus", 0, 500, 1798646399),
    ])
    const d = u.windows[0]
    expect(d.display === "100.00 / 100.00 · 今日剩 0.00", "spent daily pack should still be visible: " + d.display)
    expect(d.runsOut === undefined && d.runsOutAt === undefined, "a spent daily pack has nothing left to expire")
    const total = u.windows[1]
    expect(total.runsOut === 500, "the next pack should use its own remaining points: " + total.runsOut)
    ok("spent daily pack remains visible, contributes no expiry")
  }

  // Same-day packs are aggregated without inventing a fixed 100-point grant.
  {
    const u = await usage([
      pack("daily_login_grant", 10, 80, 1796140800),
      pack("daily_login_grant", 20, 120, 1796140800),
    ])
    const d = u.windows[0]
    expect(d.display === "30.00 / 200.00 · 今日剩 170.00", "same-day aggregation: " + d.display)
    expect(d.runsOut === 170, "same-day expiry remainder: " + d.runsOut)
    ok("same-day packs aggregate using vendor-provided totals")
  }

  // Without a daily pack, keep the original single-window shape.
  {
    const u = await usage([pack("login_bonus", 25, 500, 1798646399)])
    expect(
      u.windows[0].name === "Points" && !u.windows.some((w) => w.name === "Daily login"),
      "no daily pack should not invent a daily window",
    )
    expect(u.windows[0].runsOut === 475, "long-lived pack expiry must use its remainder")
    ok("no daily pack: no daily window; long-lived remainder is correct")
  }
} catch (e) { fail("daily quota regressions", e) } finally { globalThis.fetch = realFetch }

console.log(process.exitCode ? "\n== 有失败项 ==" : "\n== 全部通过 ==")
