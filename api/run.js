// Futures scalper, DEMO only. Saare USDT coins me se sabse active coins scan.
const db = require("../db");
const SIZE = 120, MAX_POSITIONS = 10, MAX_DAILY_LOSS = 10;
const TP = 0.015, SL = 0.01;          // 1.5% profit, 1% stop
const MIN_VOLUME = 50e6, SCAN = 60;   // 24h volume (USDT), kitne coin ki candle dekhni

// AI sirf signal ko pass ya reject karta hai; size aur stop code ke haath me
async function askAI(i, btc) {
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    signal: AbortSignal.timeout(8000),
    headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "openai/gpt-oss-120b", reasoning_effort: "low", max_completion_tokens: 600,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: 'You filter 5-minute crypto futures breakout signals. Reject late, overextended or weak moves and moves against BTC. Reply only JSON: {"take":true|false,"reason":"max 12 words"}' },
        { role: "user", content: JSON.stringify({ coin: i.symbol, side: i.side, volumeSpike: +i.power.toFixed(1), closes: i.closes, btcCloses: btc }) },
      ],
    }),
  });
  if (!res.ok) throw new Error(`Groq HTTP ${res.status}`);
  return JSON.parse((await res.json()).choices[0].message.content);
}

async function analyse(ex, symbol) {
  const k = (await ex.fetchOHLCV(symbol, "5m", undefined, 30)).filter(c => c[0] + 300000 <= Date.now());
  const last = k[k.length - 1], prev = k.slice(-21, -1);
  const vol = prev.reduce((a, c) => a + c[5], 0) / prev.length;
  const spike = last[5] > 2 * vol;
  const side = spike && last[4] > Math.max(...prev.map(c => c[2])) ? "long"
    : spike && last[4] < Math.min(...prev.map(c => c[3])) ? "short" : null;
  return { symbol, price: last[4], side, power: last[5] / vol, buy: side === "long",
    closes: k.slice(-20).map(c => c[4]) };
}

module.exports = async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).end();
  if (!(await db.set("lock", 1, { nx: true, ex: 90 }))) return res.json({ skipped: true });

  let state = await db.get("state");
  if (state?.mode !== "scalp") state = { mode: "scalp", positions: {}, cool: {}, day: "", pnl: 0, log: [] };
  const log = m => {
    const time = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
    state.log = [`${time}  ${m}`, ...state.log].slice(0, 30);
  };
  try {
    const { default: ccxt } = await import("ccxt");
    const ex = new ccxt.binanceusdm({ apiKey: process.env.BINANCE_DEMO_KEY,
      secret: process.env.BINANCE_DEMO_SECRET, enableRateLimit: true });
    ex.enableDemoTrading(true);
    await ex.loadMarkets();
    const today = new Date().toISOString().slice(0, 10);
    if (state.day !== today) Object.assign(state, { day: today, pnl: 0 });

    const open = new Set((await ex.fetchPositions())
      .filter(p => Math.abs(p.contracts) > 0).map(p => p.symbol));

    // 5 minute ho gaye to position band
    for (const [symbol, p] of Object.entries(state.positions)) {
      if (!open.has(symbol) || Date.now() - p.time < 300000) continue;
      try {
        await ex.createOrder(symbol, "market", p.side === "long" ? "sell" : "buy",
          p.qty, undefined, { reduceOnly: true });
        open.delete(symbol);
      } catch (e) { log(`Time exit fail ${symbol}: ${e.message}`); }
    }

    // band hui trades ka asli P/L
    for (const [symbol, p] of Object.entries(state.positions)) {
      if (open.has(symbol)) continue;
      try {
        await ex.cancelAllOrders(symbol, { trigger: true }); // bacha hua TP/SL hatao
        const fills = await ex.fetchMyTrades(symbol, p.time - 5000);
        const net = fills.reduce((a, f) => a + Number(f.info.realizedPnl) - (f.fee?.cost || 0), 0);
        state.pnl += net;
        const fee = fills.reduce((a, f) => a + (f.fee?.cost || 0), 0);
        const st = (state.stats ||= { n: 0, wins: 0, net: 0, fees: 0 });
        st.n++; st.wins += net > 0 ? 1 : 0; st.net += net; st.fees += fee;
        state.trades = [{ symbol, side: p.side, net, time: Date.now() }, ...(state.trades || [])].slice(0, 50);
        delete state.positions[symbol];
        log(`CLOSE ${symbol} P/L ${net.toFixed(2)} USDT`);
      } catch (e) { log(`Close check fail ${symbol}: ${e.message}`); }
    }

    const tickers = await ex.fetchTickers();
    const active = Object.values(tickers)
      .filter(t => ex.markets[t.symbol]?.swap && ex.markets[t.symbol]?.active &&
        t.symbol.endsWith(":USDT") && t.quoteVolume > MIN_VOLUME)
      .sort((a, b) => Math.abs(b.percentage) - Math.abs(a.percentage))
      .slice(0, SCAN);
    const scan = (await Promise.all(active.map(t => analyse(ex, t.symbol).catch(() => null)))).filter(Boolean);

    const btc = (await ex.fetchOHLCV("BTC/USDT:USDT", "5m", undefined, 20)).map(c => c[4]);
    let asked = 0;
    for (const i of scan.filter(x => x.side).sort((a, b) => b.power - a.power)) {
      if (open.size >= MAX_POSITIONS || state.pnl <= -MAX_DAILY_LOSS) break;
      if (open.has(i.symbol) || Date.now() - (state.cool[i.symbol] || 0) < 900000) continue;
      if (await db.get("paused") || asked >= 3) break; // free limit bachao
      asked++;
      try {
        const ai = await askAI(i, btc);
        if (ai.take !== true) {
          state.cool[i.symbol] = Date.now();
          log(`AI SKIP ${i.symbol}: ${ai.reason}`);
          continue;
        }
        log(`AI OK ${i.symbol}: ${ai.reason}`);
      } catch (e) { log(`AI fail: ${e.message}`); break; } // AI ke bina trade nahi
      try {
        await ex.setLeverage(1, i.symbol);
        const long = i.side === "long", dir = long ? 1 : -1, exit = long ? "sell" : "buy";
        const amt = Number(ex.amountToPrecision(i.symbol, SIZE / i.price));
        const time = Date.now();
        const o = await ex.createOrder(i.symbol, "market", long ? "buy" : "sell", amt);
        const entry = o.average || i.price;
        state.positions[i.symbol] = { side: i.side, entry, qty: amt, time };
        state.cool[i.symbol] = time;
        open.add(i.symbol);
        log(`${i.side.toUpperCase()} ${i.symbol} @ ${entry}`);
        await db.set("state", state);
        const price = x => Number(ex.priceToPrecision(i.symbol, x));
        try {
          await ex.createOrder(i.symbol, "market", exit, amt, undefined,
            { stopLossPrice: price(entry * (1 - dir * SL)), reduceOnly: true });
          await ex.createOrder(i.symbol, "market", exit, amt, undefined,
            { takeProfitPrice: price(entry * (1 + dir * TP)), reduceOnly: true });
        } catch (e) { // TP/SL nahi laga to turant band
          await ex.createOrder(i.symbol, "market", exit, amt, undefined, { reduceOnly: true });
          log(`TP/SL fail ${i.symbol}: ${e.message}`);
        }
      } catch (e) { log(`Entry fail ${i.symbol}: ${e.message}`); }
    }
    state.scan = scan.sort((a, b) => b.power - a.power).slice(0, 10);
  } catch (e) {
    log(`Error: ${e.message}`);
  } finally {
    await db.set("state", state);
    await db.del("lock");
  }
  res.json({ ok: true, v: 7, last: state.log[0] || null });
};
