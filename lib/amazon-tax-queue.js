// A shipment whose finance data arrives late must survive the ShipStation
// lookback, a restart, or another pass. Keep the tax allocation once computed
// so future boxes or changed inputs cannot reassign tax on lines already sent.
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

function openAmazonTaxQueue(filename = path.join(__dirname, '..', 'data', 'amazon-tax-queue.sqlite')) {
  if (filename !== ':memory:') {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.closeSync(fs.openSync(filename, 'a', 0o600));
  }
  const db = new Database(filename);
  try {
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS amazon_tax_work (
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        order_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        pending INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (kind, id)
      );
      CREATE INDEX IF NOT EXISTS amazon_tax_by_order ON amazon_tax_work (kind, order_id);
      CREATE TABLE IF NOT EXISTS amazon_fbm_tax_plans (order_id TEXT PRIMARY KEY, payload TEXT NOT NULL);
    `);
  } catch (err) {
    db.close();
    throw err;
  }
  const enqueue = db.prepare('INSERT OR IGNORE INTO amazon_tax_work (kind, id, order_id, payload) VALUES (?, ?, ?, ?)');
  const pending = db.prepare('SELECT payload FROM amazon_tax_work WHERE kind = ? AND pending = 1 ORDER BY rowid');
  const forOrder = db.prepare("SELECT payload FROM amazon_tax_work WHERE kind = 'fbm' AND order_id = ? ORDER BY rowid");
  const done = db.prepare(`
    UPDATE amazon_tax_work SET pending = 0, payload = json_remove(payload, '$.shipTo')
    WHERE kind = ? AND id = ?
  `);
  const readPlan = db.prepare('SELECT payload FROM amazon_fbm_tax_plans WHERE order_id = ?');
  const savePlan = db.prepare('INSERT OR IGNORE INTO amazon_fbm_tax_plans (order_id, payload) VALUES (?, ?)');
  const read = (rows) => rows.map((row) => JSON.parse(row.payload));
  return {
    enqueue: db.transaction((kind, entries) => {
      for (const { id, orderId, payload } of entries) enqueue.run(kind, id, orderId, JSON.stringify(payload));
    }),
    pending: (kind) => read(pending.all(kind)),
    boxes: (orderId) => read(forOrder.all(orderId)),
    done: (kind, id) => done.run(kind, id),
    plan(orderId, value) {
      if (value) savePlan.run(orderId, JSON.stringify(value));
      const row = readPlan.get(orderId);
      return row && JSON.parse(row.payload);
    },
    close: () => db.close(),
  };
}

module.exports = { openAmazonTaxQueue };
