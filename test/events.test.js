const test = require("node:test");
const assert = require("node:assert/strict");
const { io: connect } = require("socket.io-client");
const { createServer } = require("../src/server");
const { Events } = require("../src/events");
const { report } = require("../src/report");

const once = (s, e) => new Promise((r) => s.once(e, r));
const uuid = (n) => `${n}-secret-id`;

/** Just enough of Firestore to write to. */
function fakeDb({ failFirst = 0 } = {}) {
  const saved = {};
  let failures = failFirst;
  const collection = (name) => ({
    doc: (id) => ({
      get: async () => ({ exists: false }),
      set: async (v) => {
        if (name === "events" && failures-- > 0) throw new Error("no network");
        (saved[name] ??= {})[id] = v;
      },
      delete: async () => {},
    }),
    get: async () => ({ forEach() {} }),
  });
  return { db: { collection }, saved, events: () => Object.values(saved.events || {}).flatMap((b) => b.list) };
}

async function partyFor(run) {
  const fake = fakeDb();
  const { server, io, store, events } = createServer({ db: fake.db });
  await new Promise((r) => server.listen(0, r));
  const url = `http://localhost:${server.address().port}`;
  const sockets = [];
  const client = async (extra) => {
    const s = connect(url, { transports: ["websocket"], forceNew: true, ...extra });
    sockets.push(s);
    await once(s, "connect");
    return s;
  };
  try {
    await run({ url, client, store, events, fake });
  } finally {
    sockets.forEach((s) => s.disconnect());
    await io.close();
  }
}

test("a whole party is recorded, and nothing private with it", () =>
  partyFor(async ({ url, client, store, events, fake }) => {
    const h = await client();
    const g = await client({ extraHeaders: { origin: "https://sync-music-web.vercel.app" } });
    await h.emitWithAck("HELLO", { userId: uuid("host"), token: "push-address", app: "android 2.2.0+23" });
    const state = once(h, "PARTY_STATE");
    await h.emitWithAck("CREATE_PARTY", { v: 2, userId: uuid("host"), username: "Meera", name: "Roof party" });
    const { id, you } = await state;
    await fetch(`${url}/api/v1/parties/${id}`);
    await g.emitWithAck("JOIN_PARTY", { v: 2, partyId: id, userId: uuid("guest"), username: "Dev", from: you });
    await h.emitWithAck("ADD_TRACK", { partyId: id, track: { videoId: "dQw4w9WgXcQ", title: "A secret song" } });
    await h.emitWithAck("UPDATE_SETTINGS", { partyId: id, settings: { lights: true } });
    await h.emitWithAck("PLAY", { partyId: id });
    store.get(id).startedAt -= 61000;
    await g.emitWithAck("SEND_MESSAGE", { partyId: id, message: "meet me at nine" });
    await g.emitWithAck("SEND_REACTION", { partyId: id, emoji: "🔥" });
    assert.equal((await g.emitWithAck("END_PARTY", { partyId: id })).code, "FORBIDDEN");
    await g.emitWithAck("TRACK", { userId: uuid("guest"), app: "web", events: [{ name: "recap_shared", ago: 5000, props: { video: true } }] });
    const post = (body) => fetch(`${url}/api/v1/events`, { method: "POST", body });
    assert.equal((await post(JSON.stringify({ userId: uuid("guest"), app: "web", events: [{ name: "visit", ago: 0, props: { from: "instagram.com" } }] }))).status, 204);
    for (const bad of ["", "nope", "{}", JSON.stringify({ userId: uuid("guest"), events: [{ name: "Bad Name!", ago: 0 }] })]) assert.equal((await post(bad)).status, 400);
    await g.emitWithAck("LEAVE_PARTY", {});
    await h.emitWithAck("END_PARTY", { partyId: id });
    await events.flush();

    const all = fake.events();
    const find = (name) => all.filter((e) => e.name === name);
    for (const name of ["hello", "create_party", "link_opened", "join_party", "add_track", "update_settings", "play", "send_message", "send_reaction", "left", "song", "party_over", "app_recap_shared", "app_visit"]) {
      assert.equal(find(name).length, 1, name);
    }
    assert.equal(find("hello")[0].client, "android 2.2.0+23");
    assert.equal(find("join_party")[0].client, "web");
    assert.equal(find("join_party")[0].from, you);
    assert.ok(find("song")[0].playedMs >= 61000);
    assert.equal(find("song")[0].how, "ended");
    assert.ok(find("left")[0].stayedMs >= 0);
    assert.equal(find("end_party").filter((e) => e.error).length, 1, "failures count too");
    assert.ok(Date.now() - find("app_recap_shared")[0].at >= 5000);
    const [line] = Object.values(fake.saved.party_history);
    assert.deepEqual([line.peopleCount, line.songs, line.minutes, line.messages, line.reactions, line.how], [2, 1, 1, 1, 1, "ended"]);

    const text = JSON.stringify([fake.saved.events, fake.saved.party_history]);
    for (const secret of ["secret", "Meera", "Dev", "Roof", "nine", "push-address", "127.0.0.1"]) assert.ok(!text.includes(secret), secret);

    const r = report(all, [line]);
    assert.deepEqual([r.People, r["Parties started"], r["Songs played"], r["DJ lights turned on"], r["Joined from someone's link"]], [2, 1, 1, 1, 1]);
  }));

test("events wait when the database is down, and are saved once it's back", async () => {
  const fake = fakeDb({ failFirst: 1 });
  const events = new Events(fake.db);
  for (let i = 0; i < 3; i++) events.log("play", { n: i });
  await events.flush();
  assert.equal(fake.events().length, 0);
  events.log("pause");
  await events.flush();
  assert.deepEqual(fake.events().map((e) => e.name), ["play", "play", "play", "pause"]);
  await events.flush();
  assert.equal(fake.events().length, 4, "and only once");
});
