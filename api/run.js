// Binance USDT-M futures, DEMO trading only. Daily breakout, long + short.
const db = require("../db");

const COINS = ["BTC", "ETH", "BNB", "SOL", "XRP"].map(c => `${c}/USDT:USDT`);
const SIZE = 120;    // USDT position (BTC ka minimum order bada hota hai)
const LEVERAGE = 1;
const MAX_POSITIONS = 2;

async function analyse(ex, symbol) {
  // aaj ki adhoori candle hata di
  const k = (await ex.fetchOHLCV(symbol, "1d", undefined, 130)).filter(c => c[0] + 86400000 <= Date.now());
  const last = k[k.length - 1], [t, , , , close] = last;
  const high = n => Math.max(...k.slice(-n - 1, -1).map(c => c[2]));
  const low = n => Math.min(...k.slice(-n - 1, -1).map(c => c[3]));
  let atr = 0;
  for (let i = k.length - 14; i < k.length; i++) {
    const [, , h, l] = k[i], p = k[i - 1][4];
    atr += Math.max(h - l, Math.abs(h - p), Math.abs(l - p)) / 14;
  }
  const avg = k.slice(-100).reduce((a, c) => a + c[4], 0) / 100;
  return { symbol, t, price: close, atr, bull: close > avg,
    up: close > high(20), down: close < low(20),
    exitLong: close < low(10), exitShort: close > high(10) };
}

module.exports = async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).end();
  if (!(await db.set("lock", 1, { nx: true, ex: 90 }))) return res.json({ skipped: true });

  let state = await db.get("state");
  if (state?.mode !== "futures") state = { mode: "futures", positions: {}, done: {}, day: "", pnl: 0, log: [] };
  const log = m => {
    const time = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
    state.log = [`${time}  ${m}`, ...state.log].slice(0, 30);
  };
  const finish = (symbol, exit, why) => {
    const p = state.positions[symbol];
    const dir = p.side === "long" ? 1 : -1;
    const profit = dir * (exit - p.entry) * p.qty - (exit + p.entry) * p.qty * 0.0005;
    state.pnl += profit;
    delete state.positions[symbol];
    log(`CLOSE ${symbol} @ ${exit} (${why}) P/L ~${profit.toFixed(2)}`);
  };
  try {
    const { default: ccxt } = await import("ccxt");
    const ex = new ccxt.binanceusdm({ apiKey: process.env.BINANCE_DEMO_KEY,
      secret: process.env.BINANCE_DEMO_SECRET, enableRateLimit: true });
    ex.enableDemoTrading(true); // nakli paisa
    await ex.loadMarkets();
    const today = new Date().toISOString().slice(0, 10);
    if (state.day !== today) Object.assign(state, { day: today, pnl: 0 });

    const scan = await Promise.all(COINS.map(s => analyse(ex, s)));
    const btcBull = scan[0].bull;
    const live = (await ex.fetchPositions(COINS)).filter(p => Math.abs(p.contracts) > 0);
    const open = new Set(live.map(p => p.symbol));

    // exits
    for (const i of scan) {
      const p = state.positions[i.symbol];
      if (!p) continue;
      try {
        if (!open.has(i.symbol)) { // exchange wala stop lag chuka
          finish(i.symbol, p.stop, "stop/manual");
        } else if (p.side === "long" ? i.exitLong : i.exitShort) {
          const o = await ex.createOrder(i.symbol, "market", p.side === "long" ? "sell" : "buy",
            p.qty, undefined, { reduceOnly: true });
          await ex.cancelAllOrders(i.symbol, { trigger: true });
          finish(i.symbol, o.average || i.price, "exit signal");
          open.delete(i.symbol);
        }
        await db.set("state", state);
      } catch (e) { log(`Exit fail ${i.symbol}: ${e.message}`); }
    }

    // entries: ek daily candle par ek hi baar
    for (const i of scan) {
      const side = i.up && btcBull ? "long" : i.down && !btcBull ? "short" : null;
      if (!side || open.has(i.symbol) || state.done[i.symbol] === i.t) continue;
      if (open.size >= MAX_POSITIONS) break;
      try {
        await ex.setLeverage(LEVERAGE, i.symbol);
        const price = (await ex.fetchTicker(i.symbol)).last;
        const amt = Number(ex.amountToPrecision(i.symbol, SIZE / price));
        const buy = side === "long" ? "buy" : "sell";
        const exit = side === "long" ? "sell" : "buy";
        const o = await ex.createOrder(i.symbol, "market", buy, amt);
        const entry = o.average || price;
        const stop = Number(ex.priceToPrecision(i.symbol, side === "long" ? entry - 2 * i.atr : entry + 2 * i.atr));
        state.positions[i.symbol] = { side, qty: amt, entry, stop };
        state.done[i.symbol] = i.t;
        open.add(i.symbol);
        log(`${side.toUpperCase()} ${i.symbol} @ ${entry}, stop ${stop}`);
        await db.set("state", state);
        try {
          await ex.createOrder(i.symbol, "market", exit, amt, undefined, { stopLossPrice: stop, reduceOnly: true });
        } catch (e) { // stop nahi laga to position turant band
          await ex.createOrder(i.symbol, "market", exit, amt, undefined, { reduceOnly: true });
          open.delete(i.symbol);
          finish(i.symbol, price, `stop order fail: ${e.message}`);
        }
      } catch (e) { log(`Entry fail ${i.symbol}: ${e.message}`); }
    }
    state.scan = scan.map(i => ({ symbol: i.symbol, price: i.price, buy: i.up && btcBull }));
  } catch (e) {
    log(`Error: ${e.message}`);
  } finally {
    await db.set("state", state);
    await db.del("lock");
  }
  res.json({ ok: true, v: 3, last: state.log[0] || null });
};
