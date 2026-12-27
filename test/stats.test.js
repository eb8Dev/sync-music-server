const test = require("node:test");
const assert = require("node:assert/strict");
const { createServer } = require("../src/server");
const { sumUp, overview, dayOf } = require("../src/stats");

const now = Date.parse("2026-12-28T12:00:00+05:30");
const yesterday = now - 24 * 3600 * 1000;
const EVENTS = [
  { name: "app_visit", uid: "a", from: "m.facebook.com", at: yesterday },
  { name: "app_visit", uid: "b", source: "instagram", from: "l.instagram.com", at: now },
  { name: "create_party", uid: "a", client: "web", at: now },
  { name: "join_party", uid: "c", client: "android 2.2.0+23", at: now },
  { name: "join_party", uid: "d", error: "PARTY_FULL", at: now },
  { name: "add_track", uid: "a", at: now },
  { name: "song", video: "dQw4w9WgXcQ", playedMs: 3600000, listeners: 2, at: now },
  { name: "send_reaction", uid: "c", emoji: "🔥", at: now },
];

test("days start at midnight in India", () => {
  assert.equal(dayOf(Date.parse("2026-12-27T18:29:59Z")), "2026-12-27");
  assert.equal(dayOf(Date.parse("2026-12-27T18:30:00Z")), "2026-12-28");
});

test("the overview adds up", () => {
  const o = overview([sumUp(EVENTS)], [{ people: ["a", "c"] }, { people: ["b"] }], [], { from: "2026-12-26", now });
  assert.deepEqual(o.days.map((d) => [d.day, d.people, d.parties]), [["2026-12-26", 0, 0], ["2026-12-27", 1, 0], ["2026-12-28", 4, 1]]);
  assert.deepEqual(o.steps.map((s) => s.count), [4, 2, 1, 2, 1]);
  assert.deepEqual(o.sources, [{ name: "Facebook", count: 1, joined: 1 }, { name: "Instagram", count: 1, joined: 0 }]);
  assert.equal(o.totals.hours, 2);
  assert.deepEqual(o.errors, [{ name: "join party: PARTY_FULL", count: 1 }]);
});

test("only the owner's verified account sees the numbers", async () => {
  const snapshot = (list) => ({ forEach: (f) => list.forEach((v) => f({ data: () => v })) });
  const query = (list) => ({ where: () => query(list), get: async () => snapshot(list), doc: () => ({ set: async () => {}, delete: async () => {} }) });
  const db = { collection: (n) => query(n === "party_history" ? [{ people: ["a", "c"] }] : n === "events" ? [{ list: EVENTS.map((e) => ({ ...e, at: Date.now() })) }] : []) };
  const accounts = { owner: { email: "Owner@example.com", email_verified: true }, fake: { email: "owner@example.com", email_verified: false }, other: { email: "x@example.com", email_verified: true } };
  const verify = async (t) => accounts[t] || Promise.reject(new Error("bad token"));
  for (const [admins, expected] of [[["owner@example.com"], 200], [[], 403]]) {
    const youtube = { video: async () => ({ title: "A song" }), usage: () => ({ used: 3, limit: 90 }) };
    const { server, io } = createServer({ db, verify, admins, youtube });
    await new Promise((r) => server.listen(0, r));
    const get = (token) => fetch(`http://localhost:${server.address().port}/api/v1/stats?days=1`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    assert.equal((await get()).status, 401);
    assert.equal((await get("nonsense")).status, 401);
    assert.equal((await get("fake")).status, 403);
    assert.equal((await get("other")).status, 403);
    const res = await get("owner");
    assert.equal(res.status, expected);
    if (expected === 200) {
      const body = await res.json();
      assert.equal(body.totals.people, 4);
      assert.deepEqual(body.videos, [{ name: "dQw4w9WgXcQ", count: 1, title: "A song" }]);
      assert.deepEqual([body.search, body.now], [{ used: 3, limit: 90 }, []]);
    }
    await io.close();
  }
});
