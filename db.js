const { neon } = require("@neondatabase/serverless");
const sql = () => neon(process.env.DATABASE_URL || process.env.POSTGRES_URL);
let ready;
const init = () => (ready ||= sql()`CREATE TABLE IF NOT EXISTS kv
  (key text PRIMARY KEY, value jsonb, expires timestamptz)`);

module.exports = {
  async get(key) {
    await init();
    const rows = await sql()`SELECT value FROM kv WHERE key = ${key}`;
    return rows[0]?.value ?? null;
  },
  async set(key, value, opt = {}) {
    await init();
    const exp = opt.ex ? new Date(Date.now() + opt.ex * 1000).toISOString() : null;
    const rows = await sql()`INSERT INTO kv VALUES (${key}, ${JSON.stringify(value)}::jsonb, ${exp})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires = EXCLUDED.expires
      WHERE NOT ${!!opt.nx} OR kv.expires < now() RETURNING key`;
    return rows.length ? "OK" : null;
  },
  async del(key) {
    await init();
    await sql()`DELETE FROM kv WHERE key = ${key}`;
  },
};
