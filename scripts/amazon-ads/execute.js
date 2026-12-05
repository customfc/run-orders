/**
 * Performs a plan against the Ads API (spec §10 G7, G8 second half, G9). Only act.js calls this,
 * and only after G1 (--live, config.live, no AMZ_ADS_ACT_DISABLED) and the plan-level stops
 * (G2 breaker, G8 freshness) have passed.
 *
 * - G9: one ads_change_log row per change, written `pending` before the call and updated after;
 *   a change whose plan_key is already `done` for this run_id (the Monday) is skipped on a rerun.
 * - G8: every entity is re-read right before writing; if it no longer matches the plan's `before`
 *   it is skipped (if it already shows `after`, the earlier write landed: marked done).
 * - Phases: pauses, cuts and negatives; then placements and rebases; then enables, raises, creates.
 * - G7: after each batch, re-query until the new value shows (up to 60 s). An item error or a
 *   mismatch -> failed. Independent changes carry on. One alert email per run lists all failures.
 */

const { AD_PRODUCT } = require('../../lib/amazon-ads-api');

const PHASES = [['negative', 'pause', 'cut'], ['placement', 'rebase'], ['enable', 'raise', 'create']];
const BID_EPS = 0.005;

const str = (v) => (v == null ? null : typeof v === 'object' ? JSON.stringify(v) : String(v));
const apiBid = (t) => (t && t.bid && t.bid.bid != null ? Number(t.bid.bid) : null);
const tosOf = (c) => {
  const list = (((c || {}).optimizations || {}).bidSettings || {}).bidAdjustments;
  const pl = (list && list.placementBidAdjustments) || [];
  const hit = pl.find((x) => x.placement === 'TOP_OF_SEARCH');
  return hit ? Number(hit.percentage) : 0;
};
const kwOf = (t) => (((t || {}).targetDetails || {}).keywordTarget) || {};

function changeLog(db) {
  const ins = db.prepare(`INSERT INTO ads_change_log (ts, run_id, source, rule, entity_type, entity_id, field, before, after, status, reason, evidence_json, plan_key, kind)
    VALUES (@ts, @run_id, 'optimizer', @rule, @entity_type, @entity_id, @field, @before, @after, 'pending', NULL, @evidence_json, @plan_key, @kind)`);
  const upd = db.prepare('UPDATE ads_change_log SET status = @status, reason = @reason, read_back = @read_back, entity_id = COALESCE(@entity_id, entity_id), ts = @ts WHERE id = @id');
  return {
    pending(runId, c, ts) {
      return ins.run({
        ts, run_id: runId, rule: c.rule, entity_type: c.entityType, entity_id: c.entityId == null ? null : String(c.entityId), field: c.field,
        before: str(c.before), after: str(c.after), evidence_json: JSON.stringify(c.evidence || {}), plan_key: c.key, kind: c.kind,
      }).lastInsertRowid;
    },
    finish(id, { status, reason = null, readBack = null, entityId = null, ts }) {
      upd.run({ id, status, reason, read_back: str(readBack), entity_id: entityId == null ? null : String(entityId), ts });
    },
  };
}

async function executePlan({ plan, db, client, runId, now = () => new Date(), sendAlert = async () => {}, readBackOpts = {}, log = () => {} }) {
  const ts = () => now().toISOString();
  const cl = changeLog(db);
  const results = [];
  const doneKeys = new Set(db.prepare("SELECT plan_key FROM ads_change_log WHERE run_id = ? AND source = 'optimizer' AND status = 'done'").all(runId).map((r) => r.plan_key));
  const todo = plan.changes.filter((c) => {
    if (doneKeys.has(c.key)) { results.push({ key: c.key, status: 'done', reason: 'done earlier this week (G9)', change: c }); return false; }
    return true;
  });
  const rows = new Map(todo.map((c) => [c.key, cl.pending(runId, c, ts())]));
  const finish = (c, status, extra = {}) => {
    cl.finish(rows.get(c.key), { status, ts: ts(), ...extra });
    results.push({ key: c.key, status, reason: extra.reason || null, readBack: extra.readBack == null ? null : extra.readBack, change: c });
  };

  // ── G8 re-read
  const tIds = [...new Set(todo.filter((c) => c.entityType === 'target' && c.entityId).map((c) => String(c.entityId)))];
  const aIds = [...new Set(todo.filter((c) => c.entityType === 'ad').map((c) => String(c.entityId)))];
  const cIds = [...new Set(todo.filter((c) => c.entityType === 'campaign').map((c) => String(c.entityId)))];
  const curT = new Map((tIds.length ? await client.queryByIds('targets', tIds) : []).map((t) => [String(t.targetId), t]));
  const curA = new Map((aIds.length ? await client.queryByIds('ads', aIds) : []).map((a) => [String(a.adId), a]));
  const curC = new Map((cIds.length ? await client.queryByIds('campaigns', cIds) : []).map((c) => [String(c.campaignId), c]));
  const agIds = [...new Set([...curT.values()].filter((t) => apiBid(t) == null && t.adGroupId).map((t) => String(t.adGroupId)))];
  const agDefault = new Map((agIds.length ? await client.queryByIds('adGroups', agIds) : []).map((g) => [String(g.adGroupId), g.bid && g.bid.defaultBid != null ? Number(g.bid.defaultBid) : null]));
  const effBid = (t) => (apiBid(t) != null ? apiBid(t) : agDefault.get(String(t.adGroupId)) ?? null);
  const createKeys = new Set();
  const creates = todo.filter((c) => c.field === 'create');
  if (creates.length) {
    const existing = await client.query('targets', { adGroupIdFilter: { include: [...new Set(creates.map((c) => String(c.adGroupId)))].slice(0, 100) } });
    for (const t of existing) {
      const k = kwOf(t);
      if (t.state === 'ENABLED' && k.keyword) createKeys.add(`${t.adGroupId}|${String(k.keyword).toLowerCase()}|${k.matchType}|${!!t.negative}`);
    }
  }

  const ready = [];
  for (const c of todo) {
    let cur;
    let now_;
    if (c.field === 'create') {
      const k = `${c.adGroupId}|${String(c.create.keyword).toLowerCase()}|${c.create.matchType}|${!!c.create.negative}`;
      if (createKeys.has(k)) { finish(c, 'done', { reason: 'already exists (enabled)' }); continue; }
      ready.push(c); continue;
    }
    if (c.entityType === 'target') { cur = curT.get(String(c.entityId)); now_ = cur ? (c.field === 'bid' ? effBid(cur) : cur.state) : undefined; }
    else if (c.entityType === 'ad') { cur = curA.get(String(c.entityId)); now_ = cur ? cur.state : undefined; }
    else { cur = curC.get(String(c.entityId)); now_ = cur ? tosOf(cur) : undefined; }
    if (!cur) { finish(c, 'skipped', { reason: 'G8 entity not found on re-read' }); continue; }
    const want = c.field === 'placement' ? c.after.TOP_OF_SEARCH : c.after;
    const was = c.field === 'placement' ? c.before.TOP_OF_SEARCH : c.before;
    const same = (a, b) => (c.field === 'bid' ? Math.abs(Number(a) - Number(b)) < BID_EPS : String(a) === String(b));
    if (same(now_, want)) { finish(c, 'done', { reason: 'already shows the new value', readBack: now_ }); continue; }
    if (!same(now_, was)) { finish(c, 'skipped', { reason: `G8 changed since plan: now ${now_}, plan expected ${was}`, readBack: now_ }); continue; }
    ready.push({ ...c, _cur: cur });
  }

  const failures = [];
  for (const kinds of PHASES) {
    const batch = ready.filter((c) => kinds.includes(c.kind));
    if (!batch.length) continue;
    // targets: merge every field of the same target into one update item
    const tChanges = batch.filter((c) => c.entityType === 'target' && c.field !== 'create');
    const tItems = new Map();
    for (const c of tChanges) {
      const it = tItems.get(c.entityId) || { targetId: String(c.entityId) };
      if (c.field === 'state') it.state = c.after;
      if (c.field === 'bid') it.bid = { bid: Number(c.after) };
      tItems.set(c.entityId, it);
    }
    await writeAndVerify({
      client, resource: 'targets', op: 'update', items: [...tItems.values()], changesFor: (it) => tChanges.filter((c) => String(c.entityId) === it.targetId),
      expect: (it) => (t) => !!t && (it.state == null || t.state === it.state) && (it.bid == null || Math.abs(effBid(t) - it.bid.bid) < BID_EPS),
      idOf: (it) => it.targetId, finish, failures, readBackOpts, readValue: (t) => (t ? { state: t.state, bid: effBid(t) } : null),
    });
    const aChanges = batch.filter((c) => c.entityType === 'ad');
    await writeAndVerify({
      client, resource: 'ads', op: 'update', items: aChanges.map((c) => ({ adId: String(c.entityId), state: c.after })), changesFor: (it) => aChanges.filter((c) => String(c.entityId) === it.adId),
      expect: (it) => (a) => !!a && a.state === it.state, idOf: (it) => it.adId, finish, failures, readBackOpts, readValue: (a) => (a ? a.state : null),
    });
    const cChanges = batch.filter((c) => c.entityType === 'campaign');
    await writeAndVerify({
      client, resource: 'campaigns', op: 'update',
      items: cChanges.map((c) => {
        // Send the full placement list: existing adjustments kept, TOP_OF_SEARCH replaced.
        const list = ((((c._cur || {}).optimizations || {}).bidSettings || {}).bidAdjustments || {}).placementBidAdjustments || [];
        const others = list.filter((x) => x.placement !== 'TOP_OF_SEARCH').map((x) => ({ placement: x.placement, percentage: Number(x.percentage) }));
        return { campaignId: String(c.entityId), optimizations: { bidSettings: { bidAdjustments: { placementBidAdjustments: [...others, { placement: 'TOP_OF_SEARCH', percentage: c.after.TOP_OF_SEARCH }] } } } };
      }),
      changesFor: (it) => cChanges.filter((c) => String(c.entityId) === it.campaignId),
      expect: (it) => (camp) => !!camp && tosOf(camp) === it.optimizations.bidSettings.bidAdjustments.placementBidAdjustments.find((x) => x.placement === 'TOP_OF_SEARCH').percentage,
      idOf: (it) => it.campaignId, finish, failures, readBackOpts, readValue: (camp) => (camp ? { TOP_OF_SEARCH: tosOf(camp) } : null),
    });
    const crChanges = batch.filter((c) => c.field === 'create');
    if (crChanges.length) {
      const items = crChanges.map((c) => {
        const it = {
          adGroupId: String(c.create.adGroupId), adProduct: AD_PRODUCT, negative: !!c.create.negative, state: 'ENABLED', targetType: 'KEYWORD',
          targetDetails: { keywordTarget: { keyword: c.create.keyword, matchType: c.create.matchType } },
        };
        if (!c.create.negative && c.create.bid) it.bid = { bid: Number(c.create.bid) };
        return it;
      });
      let res;
      try { res = await client.create('targets', items); } catch (e) { res = items.map(() => ({ ok: false, errors: [{ code: e.code || 'ERROR', message: e.message }] })); }
      const okIds = [];
      res.forEach((r, i) => {
        const c = crChanges[i];
        if (!r.ok || !r.item || !r.item.targetId) {
          const reason = `item error: ${(r.errors || []).map((e) => `${e.code}: ${e.message}`).join('; ') || 'no target id returned'}`;
          finish(c, 'failed', { reason }); failures.push({ label: c.label, reason });
        } else okIds.push([String(r.item.targetId), c]);
      });
      if (okIds.length) {
        const rb = await client.readBack('targets', okIds.map((x) => x[0]), (id, t) => !!t && t.state === 'ENABLED', readBackOpts);
        for (const [id, c] of okIds) {
          const hit = rb.items.get(id);
          if (rb.ok.includes(id)) finish(c, 'done', { entityId: id, readBack: { targetId: id, state: hit.state, bid: apiBid(hit) } });
          else { const reason = 'G7 read-back mismatch after 60 s'; finish(c, 'failed', { entityId: id, reason, readBack: hit ? { state: hit.state } : null }); failures.push({ label: c.label, reason }); }
        }
      }
    }
  }

  if (failures.length) {
    const text = [`The Amazon ads optimizer could not complete ${failures.length} change(s) on ${runId}:`, '', ...failures.map((f) => `- ${f.label}: ${f.reason}`), '', 'Everything else in the plan went ahead. Details: ads_change_log, data/amazon-ads/out/.'].join('\n');
    try { await sendAlert({ subject: `Amazon ads: ${failures.length} change(s) failed (${runId})`, text }); } catch (e) { log(`[amazon-ads] alert email failed: ${e.message}`); }
  }
  return { results, failures };
}

async function writeAndVerify({ client, resource, op, items, changesFor, expect, idOf, finish, failures, readBackOpts, readValue }) {
  if (!items.length) return;
  let res;
  try { res = await client[op](resource, items); } catch (e) { res = items.map(() => ({ ok: false, errors: [{ code: e.code || 'ERROR', message: e.message }] })); }
  const okItems = [];
  res.forEach((r, i) => {
    if (r.ok) { okItems.push(items[i]); return; }
    const reason = `item error: ${(r.errors || []).map((e) => `${e.code}: ${e.message}`).join('; ')}`;
    for (const c of changesFor(items[i])) { finish(c, 'failed', { reason }); failures.push({ label: c.label, reason }); }
  });
  if (!okItems.length) return;
  const byId = new Map(okItems.map((it) => [idOf(it), it]));
  const rb = await client.readBack(resource, [...byId.keys()], (id, cur) => expect(byId.get(String(id)))(cur), readBackOpts);
  for (const [id, it] of byId) {
    const cur = rb.items.get(String(id));
    if (rb.ok.includes(id)) for (const c of changesFor(it)) finish(c, 'done', { readBack: readValue(cur) });
    else {
      const reason = 'G7 read-back mismatch after 60 s';
      for (const c of changesFor(it)) { finish(c, 'failed', { reason, readBack: readValue(cur) }); failures.push({ label: c.label, reason }); }
    }
  }
}

module.exports = { executePlan, PHASES };
