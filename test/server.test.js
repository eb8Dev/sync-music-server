const test = require("node:test");
const assert = require("node:assert/strict");
const { io: connect } = require("socket.io-client");
const { createServer } = require("../src/server");

const YT = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const YT2 = "https://www.youtube.com/watch?v=9bZkp7q19f0";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const once = (s, e) =>
  new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`no ${e}`)), 2000);
    s.once(e, (d) => (clearTimeout(t), res(d)));
  });

async function withServer(run, options) {
  const { server, io, store, people } = createServer(options);
  await new Promise((r) => server.listen(0, r));
  const url = `http://localhost:${server.address().port}`;
  const sockets = [];
  const client = async () => {
    const s = connect(url, { transports: ["websocket"], forceNew: true });
    sockets.push(s);
    await once(s, "connect");
    return s;
  };
  const enter = async (s, event, data) => {
    const state = once(s, "PARTY_STATE");
    const ack = await s.emitWithAck(event, { v: 2, ...data });
    assert.equal(ack.ok, true, ack.message);
    return state;
  };
  try {
    await run({ url, client, enter, store, people });
  } finally {
    sockets.forEach((s) => s.disconnect());
    await io.close();
  }
}

test("garbage input never takes the server down", () =>
  withServer(async ({ url, client, enter }) => {
    const s = await client();
    const { id } = await enter(s, "CREATE_PARTY", { userId: "host-secret", username: "H" });
    const junk = [undefined, null, 1, "x", [], {}, { partyId: id }, { partyId: { $ne: 1 } }, { partyId: id, track: null },
      { partyId: id, message: 5 }, { partyId: id, position: "NaN" }, { partyId: id, newIndex: -1 }, { partyId: id, settings: { evil: 1, guestControls: "yes" } }];
    const events = ["CREATE_PARTY", "JOIN_PARTY", "RECONNECT_AS_HOST", "UPDATE_SETTINGS", "KICK_USER", "CHANGE_THEME", "CHANGE_INDEX", "ADD_TRACK",
      "REMOVE_TRACK", "UPVOTE_TRACK", "PLAY_NEXT", "VOTE_SKIP", "PLAY", "PAUSE", "SEEK", "TRACK_ENDED", "SEND_REACTION", "SEND_MESSAGE", "GUESS",
      "SUBMIT_TICKET", "PING", "RESYNC", "COUNTDOWN", "LEAVE_PARTY", "GET_PUBLIC_PARTIES", "INVITE"];
    const attacker = await client();
    for (const e of events) for (const j of junk) { attacker.emit(e, j); s.emit(e, j); }
    await wait(300);
    assert.equal((await fetch(`${url}/healthz`)).status, 200);
  }));

test("a guest never sees the host's secret and can't use what they do see", () =>
  withServer(async ({ client, enter }) => {
    const h = await client(), g = await client();
    const { id } = await enter(h, "CREATE_PARTY", { userId: "host-secret", username: "H" });
    const state = await enter(g, "JOIN_PARTY", { partyId: id, userId: "guest-secret", username: "G" });
    assert.ok(!JSON.stringify(state).includes("host-secret"));
    const host = state.members.find((m) => m.isHost);
    const steal = await g.emitWithAck("RECONNECT_AS_HOST", { partyId: id, userId: host.userId });
    assert.equal(steal.code, "FORBIDDEN");
    assert.equal((await g.emitWithAck("END_PARTY", { partyId: id })).code, "FORBIDDEN");
    assert.equal((await g.emitWithAck("PLAY", { partyId: id })).code, "FORBIDDEN");
  }));

test("the host turns on the DJ lights for everyone", () =>
  withServer(async ({ client, enter }) => {
    const h = await client(), g = await client();
    const { id, settings } = await enter(h, "CREATE_PARTY", { userId: "host-secret", username: "H" });
    assert.equal(settings.lights, false);
    await enter(g, "JOIN_PARTY", { partyId: id, userId: "guest-secret", username: "G" });
    assert.equal((await g.emitWithAck("UPDATE_SETTINGS", { partyId: id, settings: { lights: true } })).code, "FORBIDDEN");
    const patch = once(g, "PARTY_PATCH");
    await h.emitWithAck("UPDATE_SETTINGS", { partyId: id, settings: { lights: true } });
    assert.equal((await patch).settings.lights, true);
  }));

test("the chat says who did what, once, and keeps the Mystery DJ's secret", () =>
  withServer(async ({ client, enter }) => {
    const h = await client(), g = await client();
    const { id } = await enter(h, "CREATE_PARTY", { userId: "host-secret", username: "Meera" });
    await enter(g, "JOIN_PARTY", { partyId: id, userId: "guest-secret", username: "Rajesh" });
    const lines = [];
    g.on("INFO", (l) => lines.push(l));
    const does = async (s, e, d) => assert.equal((await s.emitWithAck(e, { partyId: id, ...d })).ok, true, e);
    const said = async () => (await wait(1100), lines.splice(0));

    await does(g, "ADD_TRACK", { track: { url: YT, title: "Naatu Naatu | RRR | NTR, Ram Charan | T-Series" } });
    await does(h, "ADD_TRACK", { track: { url: YT2, title: "x".repeat(80) } });
    assert.deepEqual(await said(), ["Rajesh added “Naatu Naatu”", `Meera added “${"x".repeat(47)}…”`]);

    // On and off and on again, and a finger dragging along the song: one line each.
    for (const e of ["PLAY", "PAUSE", "PLAY", "PAUSE"]) await does(h, e);
    for (const position of [10, 30, 80]) await does(h, "SEEK", { position });
    await does(h, "PAUSE"); // nothing changed, nothing to say
    assert.deepEqual((await said()).sort(), ["Meera jumped to 1:20", "Meera paused the music"]);

    await does(h, "CHANGE_INDEX", { newIndex: 1 });
    await does(h, "UPDATE_SETTINGS", { settings: { lights: true, guestQueueing: true } });
    assert.deepEqual((await said()).sort(), ["Meera turned on the DJ lights", `Meera skipped to “${"x".repeat(47)}…”`].sort());

    await does(h, "UPDATE_SETTINGS", { settings: { mystery: true } });
    await said();
    await does(g, "ADD_TRACK", { track: { videoId: "aaaaaaaaaaa", title: "A guilty pleasure" } });
    assert.deepEqual(await said(), ["Someone added “A guilty pleasure”"]);
  }));

test("every sticker gets through", () =>
  withServer(async ({ client, enter }) => {
    const h = await client(), g = await client();
    const { id } = await enter(h, "CREATE_PARTY", { userId: "host-secret", username: "H" });
    await enter(g, "JOIN_PARTY", { partyId: id, userId: "guest-secret", username: "G" });
    for (const emoji of ["🔥", "❤️", "😭", "💀", "🕺", "🗣️", "💯", "🎉", "👀", "🚀", "👏", "👑"]) {
      const seen = once(g, "REACTION");
      assert.equal((await h.emitWithAck("SEND_REACTION", { partyId: id, emoji })).ok, true, emoji);
      assert.equal((await seen).emoji, emoji);
    }
  }));

test("when the host is gone a while, everyone gets the controls, until they're back", async () => {
  const { limits } = require("../src/config");
  const before = limits.hostAwayMs;
  limits.hostAwayMs = 150;
  try {
    await withServer(async ({ client, enter, store }) => {
      const h = await client(), a = await client(), b = await client();
      const { id } = await enter(h, "CREATE_PARTY", { userId: "host-secret", username: "H" });
      await enter(a, "JOIN_PARTY", { partyId: id, userId: "a-secret-id", username: "A" });
      await enter(b, "JOIN_PARTY", { partyId: id, userId: "b-secret-id", username: "B" });
      await h.emitWithAck("ADD_TRACK", { partyId: id, track: { url: YT, title: "one" } });
      await h.emitWithAck("ADD_TRACK", { partyId: id, track: { url: YT2, title: "two" } });
      const controls = (s) => new Promise((r) => { const f = (p) => p.settings && (s.off("PARTY_PATCH", f), r(p.settings.guestControls)); s.on("PARTY_PATCH", f); });
      const does = async (s, e, d) => (await s.emitWithAck(e, { partyId: id, ...d })).code || "ok";

      let change = controls(a);
      await h.emitWithAck("LEAVE_PARTY", {});
      assert.equal(await does(a, "PLAY"), "FORBIDDEN", "a blink of bad signal changes nothing");
      assert.equal(await change, true);
      // The party never began, and they can still start it.
      assert.equal(await does(a, "COUNTDOWN"), "ok");
      assert.equal(await does(b, "PLAY"), "ok");
      assert.equal(await does(b, "PAUSE"), "ok");
      assert.equal(await does(a, "CHANGE_INDEX", { newIndex: 1 }), "ok");
      for (const [e, d] of [["END_PARTY"], ["UPDATE_SETTINGS", { settings: { mystery: true } }], ["KICK_USER", { targetId: b.id }]]) assert.equal(await does(a, e, d), "FORBIDDEN", e);
      assert.equal(store.get(id).settings.guestControls, false, "the host's own choice is kept");

      change = controls(a);
      const state = await enter(h, "JOIN_PARTY", { partyId: id, userId: "host-secret", username: "H" });
      assert.equal(await change, false);
      assert.ok(state);
      assert.equal(await does(a, "PLAY"), "FORBIDDEN");

      // Back within the time: nothing happens. Putting the app away counts as gone.
      await h.emitWithAck("AWAY", { partyId: id, away: true });
      await h.emitWithAck("AWAY", { partyId: id, away: false });
      await wait(220);
      assert.equal(await does(a, "PLAY"), "FORBIDDEN");
      await h.emitWithAck("AWAY", { partyId: id, away: true });
      await wait(220);
      assert.equal(await does(a, "PLAY"), "ok");
    });
  } finally {
    limits.hostAwayMs = before;
  }
});

test("outsiders can't post into a party", () =>
  withServer(async ({ client, enter }) => {
    const h = await client(), x = await client();
    const { id } = await enter(h, "CREATE_PARTY", { userId: "host-secret" });
    assert.equal((await x.emitWithAck("SEND_MESSAGE", { partyId: id, message: "spam" })).code, "NOT_IN_PARTY");
  }));

test("the invite page can't run injected code", () =>
  withServer(async ({ url }) => {
    const res = await fetch(`${url}/join/${encodeURIComponent('"><script>alert(1)</script>')}`);
    assert.equal(res.status, 404);
    assert.ok(!(await res.text()).includes("<script"));
    const ok = await fetch(`${url}/join/abc234`);
    assert.ok((await ok.text()).includes("ABC234"));
  }));

test("v2: patches are gap-free and acks carry errors", () =>
  withServer(async ({ client, enter }) => {
    const h = await client(), g = await client();
    const { id } = await enter(h, "CREATE_PARTY", { userId: "host-secret", username: "H" });
    let rev, gaps = 0;
    const seen = {};
    g.on("PARTY_STATE", (s) => (rev = s.rev));
    g.on("PARTY_PATCH", (p) => { if (p.rev !== ++rev) gaps++; Object.assign(seen, p); });
    await enter(g, "JOIN_PARTY", { partyId: id, userId: "guest-secret", username: "G" });
    assert.equal((await h.emitWithAck("PLAY", { partyId: id })).code, "QUEUE_EMPTY");
    assert.equal((await h.emitWithAck("ADD_TRACK", { partyId: id, track: { url: "https://evil.com" } })).code, "BAD_INPUT");
    assert.equal((await h.emitWithAck("ADD_TRACK", { partyId: id, track: { url: YT, title: "one" } })).ok, true);
    assert.equal((await g.emitWithAck("ADD_TRACK", { partyId: id, track: { url: YT, title: "one" } })).code, "DUPLICATE");
    assert.equal((await g.emitWithAck("ADD_TRACK", { partyId: id, track: { url: YT2, title: "two" } })).ok, true);
    await h.emitWithAck("PLAY", { partyId: id });
    await wait(50);
    assert.equal(seen.playback.isPlaying, true);
    assert.equal(seen.queue.length, 2);
    assert.equal(gaps, 0);
    const ended = once(g, "PARTY_ENDED");
    await h.emitWithAck("END_PARTY", { partyId: id });
    assert.equal((await ended).recap.people, 2);
  }));

test("leaving is noticed, and the party goes on without the host", () =>
  withServer(async ({ client, enter }) => {
    const h = await client(), g = await client();
    const { id } = await enter(h, "CREATE_PARTY", { userId: "host-secret" });
    await enter(g, "JOIN_PARTY", { partyId: id, userId: "guest-secret" });
    const patch = once(g, "PARTY_PATCH");
    await h.emitWithAck("LEAVE_PARTY");
    const p = await patch;
    assert.equal(p.members.length, 1);
    assert.equal(p.hostPresent, false);
    const back = await enter(h, "JOIN_PARTY", { partyId: id, userId: "host-secret" });
    assert.equal(back.isHost, true);
  }));

test("a kicked guest can't come straight back", () =>
  withServer(async ({ client, enter }) => {
    const h = await client(), g = await client();
    const { id } = await enter(h, "CREATE_PARTY", { userId: "host-secret" });
    await enter(g, "JOIN_PARTY", { partyId: id, userId: "guest-secret" });
    const kicked = once(g, "KICKED");
    await h.emitWithAck("KICK_USER", { partyId: id, targetId: g.id });
    await kicked;
    assert.equal((await g.emitWithAck("JOIN_PARTY", { partyId: id, userId: "guest-secret" })).code, "KICK_COOLDOWN");
  }));

test("spamming chat is throttled", () =>
  withServer(async ({ client, enter }) => {
    const h = await client();
    const { id } = await enter(h, "CREATE_PARTY", { userId: "host-secret" });
    const acks = await Promise.all(Array.from({ length: 20 }, () => h.emitWithAck("SEND_MESSAGE", { partyId: id, message: "hi" })));
    assert.ok(acks.filter((a) => a.code === "RATE_LIMITED").length >= 12);
  }));

test("v1: the February app still works, in the same room as v2", () =>
  withServer(async ({ client, enter }) => {
    const old = await client(), g = await client();
    const created = once(old, "PARTY_STATE");
    old.emit("CREATE_PARTY", { userId: "old-host-id", username: "eb", avatar: "🎧", name: null, isPublic: false, mode: "party" });
    const state = await created;
    for (const key of ["id", "isHost", "queue", "members", "size", "currentIndex", "isPlaying", "themeIndex", "settings", "serverTime"]) assert.ok(key in state, key);
    assert.equal(state.isHost, true);

    // The old app decides who is host by comparing socket ids.
    const update = once(old, "HOST_UPDATE");
    old.emit("RECONNECT_AS_HOST", { userId: "old-host-id", partyId: state.id, username: "eb", avatar: "🎧" });
    assert.equal((await update).hostId, old.id);

    const size = new Promise((r) => old.on("PARTY_SIZE", (d) => d.size === 2 && r(d)));
    await enter(g, "JOIN_PARTY", { partyId: state.id, userId: "guest-secret", username: "G" });
    assert.equal((await size).size, 2);

    const queue = once(old, "QUEUE_UPDATED");
    old.emit("ADD_TRACK", { partyId: state.id, track: { url: YT, title: "one", addedBy: "🎧 eb" } });
    const [track] = await queue;
    assert.equal(track.url, YT);
    assert.equal(track.addedBy, "🎧 eb");

    const playing = once(old, "PLAYBACK_UPDATE"), patched = once(g, "PARTY_PATCH");
    old.emit("PLAY", { partyId: state.id });
    assert.equal((await playing).isPlaying, true);
    assert.equal((await patched).playback.isPlaying, true);

    let leaked = false;
    g.on("CHAT_MESSAGE", () => (leaked = true));
    old.emit("SEND_MESSAGE", { partyId: state.id, message: "##COUNTDOWN##", username: "🎧 eb" });
    await once(old, "CHAT_MESSAGE");
    await wait(50);
    assert.equal(leaked, false);

    const end = once(old, "PLAYBACK_UPDATE");
    old.emit("TRACK_ENDED", { partyId: state.id });
    assert.equal((await end).currentIndex, 1);

    const error = once(old, "ERROR");
    old.emit("JOIN_PARTY", { partyId: "ZZZZZZ", userId: "old-host-id" });
    assert.equal(await error, "Party not found");
  }));

const uuid = (n) => `${n}-secret-id`;
async function pushes(run) {
  const sent = [];
  const { limits } = require("../src/config");
  const delay = limits.awayPushDelayMs;
  limits.awayPushDelayMs = 20;
  try {
    await withServer((ctx) => run({ ...ctx, sent }), { push: async (m) => (sent.push(m), m.token !== "dead") });
  } finally {
    limits.awayPushDelayMs = delay;
  }
}

test("closing the app sends one quiet line that follows the songs, and coming back stops it", () =>
  pushes(async ({ client, enter, sent }) => {
    const h = await client(), g = await client();
    const { id } = await enter(h, "CREATE_PARTY", { userId: uuid("host"), username: "Meera", name: "Roof" });
    await g.emitWithAck("HELLO", { userId: uuid("guest"), token: "phone" });
    await enter(g, "JOIN_PARTY", { partyId: id, userId: uuid("guest"), username: "Dev" });
    for (const [url, title] of [[YT, "one"], [YT2, "two"]]) await h.emitWithAck("ADD_TRACK", { partyId: id, track: { url, title } });
    await h.emitWithAck("PLAY", { partyId: id });
    const seen = once(h, "PARTY_PATCH");
    assert.equal((await g.emitWithAck("AWAY", { partyId: id, away: true })).ok, true);
    assert.equal((await seen).members.find((m) => m.username === "Dev").away, true);
    await wait(60);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].title, "one");
    assert.match(sent[0].body, /Meera is still in/);
    g.disconnect(); // the phone froze the app
    await wait(60);
    assert.equal(sent.length, 1, "no second message for the same song");
    await h.emitWithAck("CHANGE_INDEX", { partyId: id, newIndex: 1 });
    await wait(20);
    assert.deepEqual(sent.map((m) => m.title), ["one", "two"]);
    assert.equal(sent[1].tag, sent[0].tag);
    // In the background the app reconnects by itself, and says it's away before anything else.
    const quiet = await client();
    await enter(quiet, "JOIN_PARTY", { partyId: id, userId: uuid("guest"), username: "Dev" });
    await quiet.emitWithAck("AWAY", { partyId: id, away: true });
    await wait(60);
    assert.deepEqual(sent.map((m) => m.title), ["one", "two", "two"]);
    const back = await client();
    await enter(back, "JOIN_PARTY", { partyId: id, userId: uuid("guest"), username: "Dev" });
    await h.emitWithAck("CHANGE_INDEX", { partyId: id, newIndex: 0 });
    await wait(30);
    assert.equal(sent.length, 3);
  }));

test("leaving on purpose sends nothing, dropping off does, and the end is announced", () =>
  pushes(async ({ client, enter, sent }) => {
    const h = await client(), a = await client(), b = await client();
    const { id } = await enter(h, "CREATE_PARTY", { userId: uuid("host"), username: "H", name: "Roof" });
    for (const [s, n] of [[a, "aaa"], [b, "bbb"]]) {
      await s.emitWithAck("HELLO", { userId: uuid(n), token: n });
      await enter(s, "JOIN_PARTY", { partyId: id, userId: uuid(n), username: n });
    }
    await a.emitWithAck("LEAVE_PARTY", {});
    a.disconnect();
    b.disconnect();
    await wait(80);
    assert.deepEqual(sent.map((m) => m.token), ["bbb"]);
    await h.emitWithAck("END_PARTY", { partyId: id });
    await wait(20);
    assert.deepEqual(sent.map((m) => m.token), ["bbb", "bbb"]);
    assert.match(sent[1].title, /wrap/);
  }));

test("a crew: save it, others choose to join, one tap calls them all in", () =>
  pushes(async ({ client, enter, sent, people }) => {
    const h = await client(), g = await client(), o = await client();
    for (const [s, n] of [[h, "host"], [g, "guest"], [o, "other"]]) await s.emitWithAck("HELLO", { userId: uuid(n), token: n });
    const { id } = await enter(h, "CREATE_PARTY", { userId: uuid("host"), username: "Meera" });
    await enter(g, "JOIN_PARTY", { partyId: id, userId: uuid("guest"), username: "Dev" });
    await enter(o, "JOIN_PARTY", { partyId: id, userId: uuid("other"), username: "Ela" });
    assert.equal((await h.emitWithAck("SAVE_CREW", { partyId: id, name: "Block C" })).ok, true);
    assert.equal((await g.emitWithAck("SAVE_CREW", { partyId: id, name: "Mine" })).ok, false);
    assert.equal((await g.emitWithAck("JOIN_CREW", { partyId: id })).ok, true);
    const mine = await g.emitWithAck("HELLO", { userId: uuid("guest") });
    assert.deepEqual(mine.crews.map((c) => [c.name, c.members.length, c.live]), [["Block C", 2, id]]);
    assert.ok(!JSON.stringify(mine).includes("secret"), "no secrets in a crew");
    assert.deepEqual((await o.emitWithAck("HELLO", { userId: uuid("other") })).crews, [], "nobody is added without asking");
    await h.emitWithAck("END_PARTY", { partyId: id });

    const crewId = mine.crews[0].id;
    assert.equal((await o.emitWithAck("CREATE_PARTY", { v: 2, userId: uuid("other"), username: "Ela", crewId })).ok, false);
    const next = await enter(h, "CREATE_PARTY", { userId: uuid("host"), username: "Meera", name: "Block C", crewId });
    await wait(20);
    assert.deepEqual(sent.map((m) => [m.token, m.code]), [["guest", next.id]]);
    // Tapping start while it's already on takes you there instead of making a second party.
    assert.equal((await enter(g, "CREATE_PARTY", { userId: uuid("guest"), username: "Dev", crewId })).id, next.id);
    await g.emitWithAck("LEAVE_CREW", { userId: uuid("guest"), crewId });
    assert.equal((await people.crews.get(crewId)).members.length, 1);
    await h.emitWithAck("LEAVE_CREW", { userId: uuid("host"), crewId });
    assert.equal(await people.crews.get(crewId), null);
  }));

test("calling one person in: only crewmates, only when they're out, and not over and over", () =>
  pushes(async ({ client, enter, sent }) => {
    const h = await client(), g = await client(), o = await client(), q = await client();
    for (const [s, n] of [[h, "host"], [g, "guest"], [o, "other"]]) await s.emitWithAck("HELLO", { userId: uuid(n), token: n });
    await q.emitWithAck("HELLO", { userId: uuid("quiet"), token: "" });
    const party = await enter(h, "CREATE_PARTY", { userId: uuid("host"), username: "Meera" });
    const { id } = party;
    const guest = await enter(g, "JOIN_PARTY", { partyId: id, userId: uuid("guest"), username: "Dev" });
    const other = await enter(o, "JOIN_PARTY", { partyId: id, userId: uuid("other"), username: "Ela" });
    const quiet = await enter(q, "JOIN_PARTY", { partyId: id, userId: uuid("quiet"), username: "Quinn" });
    await h.emitWithAck("SAVE_CREW", { partyId: id, name: "Block C" });
    await g.emitWithAck("JOIN_CREW", { partyId: id });
    await q.emitWithAck("JOIN_CREW", { partyId: id });
    const call = async (s, uid) => (await s.emitWithAck("INVITE", { partyId: id, uid })).code || "ok";

    assert.equal(await call(h, guest.you), "DUPLICATE", "they're in the room");
    for (const s of [g, o, q]) await s.emitWithAck("LEAVE_PARTY", {});
    assert.equal(await call(h, other.you), "NOT_FOUND", "not in a crew together");
    assert.equal(await call(h, quiet.you), "UNREACHABLE");
    assert.equal(await call(g, party.you), "NOT_IN_PARTY");
    assert.equal(await call(h, "nonsense"), "BAD_INPUT");
    assert.equal(await call(h, guest.you), "ok");
    assert.equal(await call(h, guest.you), "RATE_LIMITED");
    await wait(20);
    const calls = sent.filter((m) => m.channel === "crew");
    assert.deepEqual(calls.map((m) => [m.token, m.title, m.code]), [["guest", "Meera wants you in the party", id]]);
  }));

test("nobody can call back someone the host removed", () =>
  pushes(async ({ client, enter, sent }) => {
    const h = await client(), g = await client();
    for (const [s, n] of [[h, "host"], [g, "guest"]]) await s.emitWithAck("HELLO", { userId: uuid(n), token: n });
    const { id } = await enter(h, "CREATE_PARTY", { userId: uuid("host"), username: "H" });
    const guest = await enter(g, "JOIN_PARTY", { partyId: id, userId: uuid("guest"), username: "G" });
    await h.emitWithAck("SAVE_CREW", { partyId: id, name: "Block C" });
    await g.emitWithAck("JOIN_CREW", { partyId: id });
    await h.emitWithAck("KICK_USER", { partyId: id, targetId: guest.members.find((m) => m.userId === guest.you).id });
    assert.equal((await h.emitWithAck("INVITE", { partyId: id, uid: guest.you })).code, "FORBIDDEN");
    assert.deepEqual(sent.filter((m) => m.channel === "crew"), []);
  }));

test("a friend counts once, after a song together", () =>
  withServer(async ({ client, enter, store }) => {
    const h = await client(), g = await client();
    await h.emitWithAck("HELLO", { userId: uuid("host") });
    const party = await enter(h, "CREATE_PARTY", { userId: uuid("host"), username: "H" });
    await g.emitWithAck("HELLO", { userId: uuid("guest") });
    await enter(g, "JOIN_PARTY", { partyId: party.id, userId: uuid("guest"), username: "G", from: party.you });
    await h.emitWithAck("ADD_TRACK", { partyId: party.id, track: { url: YT, title: "one" } });
    const listen = async () => {
      await h.emitWithAck("PLAY", { partyId: party.id });
      store.get(party.id).startedAt -= 20000;
      await h.emitWithAck("CHANGE_INDEX", { partyId: party.id, newIndex: 0 });
    };
    assert.equal((await h.emitWithAck("HELLO", { userId: uuid("host") })).progress.friends, 0);
    const told = once(h, "PROGRESS");
    await listen();
    assert.equal((await told).weeks, 1);
    await listen();
    await wait(30);
    const { progress } = await h.emitWithAck("HELLO", { userId: uuid("host") });
    assert.deepEqual(progress, { friends: 1, weeks: 1, best: 1, thisWeek: true, newYear: 0 });
  }));

test("streaks go up week by week, and a missed week starts over", async () => {
  const { People } = require("../src/people");
  const people = new People();
  const WEEK = 7 * 24 * 3600 * 1000, start = Date.UTC(2026, 11, 7);
  const { uid } = await people.hello(uuid("me"));
  for (const w of [0, 0, 1, 2]) await people.credit(uid, start + w * WEEK);
  let p = await people.hello(uuid("me"));
  assert.equal(people.progress(p, start + 3 * WEEK).weeks, 3);
  assert.equal(people.progress(p, start + 4 * WEEK).weeks, 0);
  await people.credit(uid, start + 5 * WEEK);
  assert.deepEqual([p.weeks, p.best], [1, 3]);
});

test("a party starts by itself at the set time, from the first second", () =>
  withServer(async ({ client, enter, store }) => {
    const h = await client(), g = await client();
    const { id } = await enter(h, "CREATE_PARTY", { userId: uuid("host"), username: "H" });
    await enter(g, "JOIN_PARTY", { partyId: id, userId: uuid("guest"), username: "G" });
    await h.emitWithAck("ADD_TRACK", { partyId: id, track: { url: YT, title: "one" } });
    const at = Date.now() + 5400;
    assert.equal((await g.emitWithAck("SCHEDULE", { partyId: id, at })).ok, false, "only the host");
    assert.equal((await h.emitWithAck("SCHEDULE", { partyId: id, at: Date.now() - 1 })).ok, false);
    const told = once(g, "PARTY_PATCH");
    assert.equal((await h.emitWithAck("SCHEDULE", { partyId: id, at })).ok, true);
    assert.equal((await told).startsAt, at);
    const patch = await new Promise((r) => g.on("PARTY_PATCH", (p) => p.playback?.isPlaying && r(p)));
    assert.equal(patch.playback.startedAt, at);
    assert.equal(patch.startsAt, null);
    assert.ok(Date.now() - at < 500, "on time");
    assert.equal(store.get(id).startsAt, null);
  }));

test("a set time survives a restart, and starting early clears it", () => {
  const { Party } = require("../src/party");
  const now = Date.now();
  const p = new Party({ id: "AAAAAA", hostUserId: "h", name: "x", isPublic: false, mode: "party" });
  const me = p.join("s", { userId: "h", username: "H", avatar: "🎧" }).member;
  p.addTrack(me, { videoId: "dQw4w9WgXcQ", title: "one" });
  p.schedule(now + 60000, now);
  const back = Party.restore(JSON.parse(JSON.stringify(p)));
  assert.equal(back.startsAt, now + 60000);
  back.play(now);
  assert.equal(back.startsAt, null);
  assert.equal(p.startOnTime(now + 60200), true);
  assert.equal(p.positionMs(now + 60200), 200);
});

test("the New Year character needs a song together around midnight", async () => {
  const { People } = require("../src/people");
  const { newYear } = require("../src/config");
  const people = new People();
  const { uid } = await people.hello(uuid("me"));
  await people.credit(uid, newYear.from - 1);
  assert.equal(people.progress(await people.hello(uuid("me"))).newYear, 0);
  const changed = await people.credit(uid, Date.UTC(2026, 11, 31, 18, 30)); // midnight in India
  assert.equal(changed.length, 1);
  assert.equal(people.progress(changed[0]).newYear, 2027);
});

test("the old address passes pages, sockets and the caller's address on to the new one", () =>
  withServer(async ({ url, store }) => {
    const { createRelay } = require("../src/forward");
    const relay = createRelay(url, null);
    await new Promise((r) => relay.listen(0, r));
    const old = `http://localhost:${relay.address().port}`;
    const s = connect(old, { transports: ["websocket"], forceNew: true, autoConnect: false });
    try {
      assert.equal((await fetch(`${old}/healthz`)).status, 200);
      assert.equal((await fetch(`${old}/join/ABCDEF`, { redirect: "manual" })).status, 200);
      s.connect();
      await once(s, "connect");
      const ack = await s.emitWithAck("CREATE_PARTY", { v: 2, userId: uuid("host"), username: "H" });
      assert.equal(ack.ok, true);
      assert.ok(store.get(ack.partyId), "the party lives on the new server");
      const gone = once(s, "disconnect");
      s.io.engine.close();
      await gone;
      await wait(50);
      assert.equal(store.get(ack.partyId).members.size, 0, "leaving is noticed too");
    } finally {
      s.disconnect();
      relay.closeAllConnections();
      relay.close();
    }
  }));
