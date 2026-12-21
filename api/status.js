const crypto = require("crypto");
const db = require("../db");

function isOwner(initData) {
  const p = new URLSearchParams(initData);
  const hash = p.get("hash");
  p.delete("hash");
  const text = [...p].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const key = crypto.createHmac("sha256", "WebAppData").update(process.env.TELEGRAM_BOT_TOKEN).digest();
  const good = crypto.createHmac("sha256", key).update(text).digest("hex");
  const fresh = Date.now() / 1000 - Number(p.get("auth_date")) < 86400;
  const user = JSON.parse(p.get("user") || "{}");
  return hash === good && fresh && String(user.id) === process.env.TELEGRAM_USER_ID;
}

let exchange;
async function getExchange() {
  if (exchange) return exchange;
  const { default: ccxt } = await import("ccxt");
  const ex = new ccxt.binanceusdm({ apiKey: process.env.BINANCE_DEMO_KEY,
    secret: process.env.BINANCE_DEMO_SECRET, enableRateLimit: true });
  ex.enableDemoTrading(true);
  await ex.loadMarkets();
  return (exchange = ex);
}

module.exports = async (req, res) => {
  if (!isOwner(req.headers["x-init-data"] || "")) return res.status(401).json({ error: "Not allowed" });
  res.setHeader("Cache-Control", "no-store");
  try {
    if (req.method === "POST") {
      const action = req.body?.action;
      if (action === "resume") await db.set("paused", false);
      else if (action === "pause" || action === "closeAll") await db.set("paused", true);
      else return res.status(400).json({ error: "Unknown action" });
      if (action !== "closeAll") return res.json({ ok: true });
    }
    const ex = await getExchange();
    if (req.method === "POST") {
      const failed = [];
      for (const p of await ex.fetchPositions()) {
        if (!Math.abs(p.contracts)) continue;
        try {
          await ex.createOrder(p.symbol, "market", p.side === "long" ? "sell" : "buy",
            Math.abs(p.contracts), undefined, { reduceOnly: true });
        } catch (e) { failed.push(p.symbol); }
      }
      return res.json({ ok: !failed.length, failed });
    }
    const symbol = new URL(req.url, "http://x").searchParams.get("chart");
    if (symbol) return res.json(await ex.fetchOHLCV(symbol, "5m", undefined, 60));
    const [positions, tickers, state] = await Promise.all(
      [ex.fetchPositions(), ex.fetchTickers(), db.get("state")]);
    const paused = !!(await db.get("paused"));
    res.json({
      paused,
      stats: state?.stats || { n: 0, wins: 0, net: 0, fees: 0 },
      trades: state?.trades || [],
      pnl: state?.pnl || 0,
      log: state?.log || [],
      positions: positions.filter(p => Math.abs(p.contracts) > 0).map(p => ({
        symbol: p.symbol, side: p.side, size: Math.abs(p.notional), entry: p.entryPrice,
        mark: p.markPrice, pnl: p.unrealizedPnl,
        roi: (100 * p.unrealizedPnl) / (p.initialMargin || Math.abs(p.notional)) })),
      markets: Object.values(tickers).filter(t => t.symbol.endsWith(":USDT") && t.last)
        .sort((a, b) => b.quoteVolume - a.quoteVolume)
        .map(t => [t.symbol, t.last, t.percentage || 0, t.quoteVolume || 0]),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
