const test = require("node:test");
const assert = require("node:assert");
const { readyToShipStart } = require("./fba-inbound-plans");

test("same-day ready date is never in the past (the midnight-UTC bug)", () => {
  const now = new Date("2026-12-21T09:20:00Z");
  const start = readyToShipStart(0, now);
  assert.strictEqual(start, "2026-12-21T11:00:00Z");
  assert.ok(Date.parse(start) - now.getTime() >= 60 * 60 * 1000);
});

test("same-day just before UTC midnight rolls into the next day", () => {
  assert.strictEqual(readyToShipStart(0, new Date("2026-12-21T23:30:00Z")), "2026-12-22T01:00:00Z");
});

test("future days keep the midnight-UTC start Amazon has accepted", () => {
  assert.strictEqual(readyToShipStart(1, new Date("2026-12-21T09:20:00Z")), "2026-12-22T00:00:00Z");
  assert.strictEqual(readyToShipStart(3, new Date("2026-12-30T20:00:00Z")), "2027-01-02T00:00:00Z");
});

test("a next-day midnight under an hour away falls back to the soonest hour", () => {
  assert.strictEqual(readyToShipStart(1, new Date("2026-12-21T23:30:00Z")), "2026-12-22T01:00:00Z");
});
