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

async function withServer(run) {
  const { server, io, store } = createServer();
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
    await run({ url, client, enter, store });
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
      "SUBMIT_TICKET", "PING", "RESYNC", "COUNTDOWN", "LEAVE_PARTY", "GET_PUBLIC_PARTIES"];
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

    const size = once(old, "PARTY_SIZE");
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
