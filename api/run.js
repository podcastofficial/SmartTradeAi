const db = require("../db");

const COINS = ["BTC/USDT", "ETH/USDT", "BNB/USDT", "SOL/USDT", "XRP/USDT"];
const TRADE_USDT = 20, MAX_POSITIONS = 2, MAX_DAILY_LOSS = 5;
const ema = (v, n) => v.reduce((o, x) => x * (2 / (n + 1)) + o * (1 - 2 / (n + 1)));

async function analyse(ex, symbol) {
  const k = (await ex.fetchOHLCV(symbol, "15m", undefined, 200)).slice(0, -1);
  let up = 0, down = 0, tr = 0;
  for (let i = k.length - 14; i < k.length; i++) {
    const [, , high, low, close] = k[i], prev = k[i - 1][4];
    if (close > prev) up += close - prev; else down += prev - close;
    tr += Math.max(high - low, Math.abs(high - prev), Math.abs(low - prev));
  }
  const closes = k.map(c => c[4]);
  const price = closes[closes.length - 1];
  const rsi = up + down ? (100 * up) / (up + down) : 50;
  const fast = ema(closes, 20), slow = ema(closes, 50);
  return { symbol, price, rsi, atr: tr / 14, down: fast < slow,
    buy: fast > slow && price > fast && rsi > 50 && rsi < 70,
    score: (fast - slow) / slow };
}

module.exports = async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).end();
  // ek time par ek hi run
  if (!(await db.set("lock", 1, { nx: true, ex: 90 }))) return res.json({ skipped: true });

  const state = (await db.get("state")) || { positions: {}, day: "", pnl: 0, log: [] };
  const log = m => {
    const time = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
    state.log = [`${time}  ${m}`, ...state.log].slice(0, 30);
  };
  try {
    const { default: ccxt } = await import("ccxt");
    const ex = new ccxt.binance({ apiKey: process.env.BINANCE_KEY,
      secret: process.env.BINANCE_SECRET, enableRateLimit: true });
    ex.setSandboxMode(true); // testnet
    await ex.loadMarkets();
    const today = new Date().toISOString().slice(0, 10);
    if (state.day !== today) Object.assign(state, { day: today, pnl: 0 });
    const scan = await Promise.all(COINS.map(s => analyse(ex, s)));

    for (const i of scan) {
      const pos = state.positions[i.symbol];
      if (!pos) continue;
      try {
        const price = (await ex.fetchTicker(i.symbol)).last;
        const why = price <= pos.stop ? "stop-loss" : price >= pos.target ? "target"
          : i.down ? "trend ulta" : null;
        if (!why) continue;
        const free = (await ex.fetchBalance()).free[i.symbol.split("/")[0]] || 0;
        const amt = Number(ex.amountToPrecision(i.symbol, Math.min(pos.qty, free)));
        const o = await ex.createMarketSellOrder(i.symbol, amt);
        const sold = o.average || price;
        const profit = (sold - pos.entry) * amt - (sold + pos.entry) * amt * 0.001;
        state.pnl += profit;
        delete state.positions[i.symbol];
        log(`SELL ${i.symbol} @ ${sold} (${why}) P/L ${profit.toFixed(2)}`);
        await db.set("state", state);
      } catch (e) { log(`Sell fail ${i.symbol}: ${e.message}`); }
    }

    for (const i of scan.filter(x => x.buy).sort((a, b) => b.score - a.score)) {
      if (Object.keys(state.positions).length >= MAX_POSITIONS || state.pnl <= -MAX_DAILY_LOSS) break;
      if (state.positions[i.symbol]) continue;
      try {
        const amt = Number(ex.amountToPrecision(i.symbol, TRADE_USDT / i.price));
        const o = await ex.createMarketBuyOrder(i.symbol, amt);
        const entry = o.average || i.price;
        state.positions[i.symbol] = { qty: o.filled || amt, entry,
          stop: entry - 2 * i.atr, target: entry + 3 * i.atr };
        log(`BUY ${i.symbol} @ ${entry}`);
        await db.set("state", state);
      } catch (e) { log(`Buy fail ${i.symbol}: ${e.message}`); }
    }
    state.scan = scan;
  } catch (e) {
    log(`Error: ${e.message}`);
  } finally {
    await db.set("state", state);
    await db.del("lock");
  }
  res.json({ ok: true, v: 2, last: state.log[0] || null });
};
