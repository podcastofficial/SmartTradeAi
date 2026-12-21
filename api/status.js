const crypto = require("crypto");
const db = require("../db");

// sirf aapka Telegram account dashboard dekh sake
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

module.exports = async (req, res) => {
  if (!isOwner(req.headers["x-init-data"] || "")) return res.status(401).json({ error: "Not allowed" });
  res.setHeader("Cache-Control", "no-store");
  res.json((await db.get("state")) || { positions: {}, pnl: 0, log: [], scan: [] });
};
