const test = require("node:test");
const assert = require("node:assert/strict");
const { Party } = require("../src/party");
const { parseVideoId } = require("../src/videoId");
const { isoToMs, createYouTube } = require("../src/youtube");
const { Bucket } = require("../src/rateLimit");

const vid = (n) => String(n).padStart(11, "v");
function setup(names = ["ana", "ben", "cy"]) {
  const party = new Party({ id: "ABCDEF", hostUserId: "user-ana", name: "t", isPublic: false, mode: "party" }, 0);
  const people = {};
  for (const n of names) people[n] = party.join(`s-${n}`, { userId: `user-${n}`, username: n, avatar: "🎧" }).member;
  let at = 0;
  const add = (who, n, extra) => party.addTrack(people[who], { videoId: vid(n), title: `song ${n}`, ...extra }, ++at).track;
  const order = () => party.queue.map((t) => Number(t.videoId.replace(/v/g, "")));
  return { party, people, add, order };
}

test("pausing twice keeps the position", () => {
  const { party, add } = setup();
  add("ana", 1);
  party.play(1000);
  party.pause(5000);
  party.pause(60000);
  assert.equal(party.positionMs(90000), 4000);
  party.play(100000);
  assert.equal(party.positionMs(101000), 5000);
});

test("playing an empty queue is refused", () => {
  assert.throws(() => setup().party.play(), { code: "QUEUE_EMPTY" });
});

test("removing the current song starts the next one from zero", () => {
  const { party, people, add } = setup();
  const a = add("ana", 1);
  add("ana", 2);
  party.play(0);
  party.seek(50, 0);
  party.removeTrack(a.id, people.ana, 70000);
  assert.equal(party.current.title, "song 2");
  assert.equal(party.isPlaying, true);
  assert.equal(party.positionMs(70000), 0);
});

test("removing the last playing song stops cleanly", () => {
  const { party, people, add } = setup();
  const a = add("ana", 1);
  party.play(0);
  party.removeTrack(a.id, people.ana, 10);
  assert.equal(party.isPlaying, false);
  assert.equal(party.current, null);
});

test("adding a song after the queue ran out resumes the party", () => {
  const { party, people, add } = setup();
  add("ana", 1);
  party.play(0);
  party.advance(1000);
  assert.equal(party.isPlaying, false);
  const { resumes } = party.addTrack(people.ben, { videoId: vid(2), title: "b" }, 5000);
  assert.equal(resumes, true);
  assert.equal(party.current.title, "b");
  assert.equal(party.positionMs(6000), 1000);
});

test("upvotes reorder upcoming songs only", () => {
  const { party, people, add, order } = setup();
  add("ana", 1); add("ana", 2);
  const c = add("ben", 3);
  party.play(0);
  party.toggleUpvote(c.id, people.cy);
  assert.deepEqual(order(), [1, 3, 2]);
  party.toggleUpvote(c.id, people.cy);
  assert.deepEqual(order(), [1, 2, 3]);
  assert.throws(() => party.toggleUpvote(party.current.id, people.cy), { code: "NOT_FOUND" });
});

test("pass the aux gives everyone a turn", () => {
  const { party, add, order } = setup();
  for (const n of [1, 2, 3, 4]) add("ana", n);
  add("ben", 5); add("ben", 6); add("cy", 7);
  party.play(0);
  party.updateSettings({ fairQueue: true });
  // ana is on, so ben and cy go before ana's next
  assert.deepEqual(order(), [1, 5, 7, 2, 6, 3, 4]);
});

test("play next wins over votes and turns", () => {
  const { party, people, add, order } = setup();
  add("ana", 1); add("ben", 2);
  const c = add("cy", 3);
  party.play(0);
  party.toggleUpvote(party.queue[1].id, people.ana);
  party.playNext(c.id, 9);
  assert.deepEqual(order(), [1, 3, 2]);
});

test("mystery hides who added a song, scores guesses, then reveals", () => {
  const { party, people, add } = setup();
  party.updateSettings({ mystery: true });
  const t = add("ben", 1);
  party.play(0);
  assert.equal(party.publicQueue()[0].addedByUid, null);
  assert.ok(!JSON.stringify(party.publicQueue()).includes(people.ben.uid));
  assert.ok(!JSON.stringify(party.publicQueue()).includes("ben"));
  assert.throws(() => party.guess(people.ben, t.id, people.ana.uid), { code: "FORBIDDEN" });
  party.guess(people.ana, t.id, people.ben.uid);
  party.guess(people.cy, t.id, people.ana.uid);
  const reveal = party.advance(60000);
  assert.deepEqual(reveal.winners, ["ana"]);
  assert.equal(party.publicQueue()[0].addedBy, "🎧 ben");
  assert.equal(party.recap().bestGuesser.name, "ana");
});

test("anyone can move the queue on when the host is away, but only near the end", () => {
  const { party, people, add } = setup();
  const t = add("ana", 1, { durationMs: 200000 });
  party.play(0);
  assert.equal(party.acceptsEnd(people.ben, t.id, 199000), false);
  party.leave("s-ana");
  assert.equal(party.acceptsEnd(people.ben, t.id, 1000), false);
  assert.equal(party.acceptsEnd(people.ben, "older-song", 199000), false);
  assert.equal(party.acceptsEnd(people.ben, t.id, 199000), true);
});

test("guest limit, duplicates and kicks", () => {
  const { party, people, add } = setup();
  for (let i = 0; i < 10; i++) add("ben", i);
  assert.throws(() => add("ben", 99), { code: "TOO_MANY" });
  assert.throws(() => add("ana", 1), { code: "DUPLICATE" });
  party.kick("s-ben", 0);
  assert.throws(() => party.assertCanJoin("user-ben", 1000), { code: "KICK_COOLDOWN" });
  assert.doesNotThrow(() => party.assertCanJoin("user-ben", 6 * 60000));
  assert.throws(() => party.kick("s-ana"), { code: "FORBIDDEN" });
  assert.ok(people);
});

test("the same person on a new connection replaces the old one", () => {
  const { party } = setup();
  const { replaced } = party.join("s-new", { userId: "user-ben", username: "ben", avatar: "🎧" });
  assert.deepEqual(replaced, ["s-ben"]);
  assert.equal(party.members.size, 3);
});

test("a saved party comes back paused where it was", () => {
  const { party, add } = setup();
  add("ana", 1);
  party.play(1000);
  party.lastActiveAt = 31000;
  party.countdown = setTimeout(() => {}, 0);
  const back = Party.restore(JSON.parse(JSON.stringify(party)));
  assert.equal(back.isPlaying, false);
  assert.equal(back.positionMs(), 30000);
  assert.equal(back.members.size, 0);
  assert.equal(back.isHostUser("user-ana"), true);
});

test("restores a party saved by the old server", () => {
  const back = Party.restore({
    id: "F7328C", hostId: "x", hostUserId: "u", name: "Old", queue: [{ id: "1", url: "https://youtu.be/dQw4w9WgXcQ", title: "t", addedBy: "a" }],
    currentIndex: 0, isPlaying: false, startedAt: null, elapsed: 0, votesToSkip: [], members: {}, lastActiveAt: 1,
  });
  assert.equal(back.members.size, 0);
  assert.equal(back.publicQueue()[0].title, "t");
});

test("video links", () => {
  const id = "dQw4w9WgXcQ";
  for (const u of [id, `https://youtu.be/${id}?t=3`, `https://www.youtube.com/watch?v=${id}&list=x`, `music.youtube.com/watch?v=${id}`, `https://youtube.com/shorts/${id}`])
    assert.equal(parseVideoId(u), id, u);
  for (const u of [null, "", "hello", "https://evil.com/watch?v=" + id, "https://youtube.com.evil.com/watch?v=" + id, "javascript:alert(1)"])
    assert.equal(parseVideoId(u), null, String(u));
});

test("durations and buckets", () => {
  assert.equal(isoToMs("PT1H2M3S"), 3723000);
  assert.equal(isoToMs("P0D"), null);
  const b = new Bucket({ burst: 2, perSecond: 1 }, 0);
  assert.deepEqual([b.take(0), b.take(0), b.take(0), b.take(1000)], [true, true, false, true]);
});

test("search shares one request, caches it and respects the daily cap", async () => {
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    const body = url.includes("/search?")
      ? { items: [{ id: { videoId: vid(1) }, snippet: { title: "Tom &amp; Jerry", channelTitle: "c" } }] }
      : { items: [{ id: vid(1), contentDetails: { duration: "PT3M" } }] };
    return { ok: true, json: async () => body };
  };
  const yt = createYouTube({ apiKey: "k", dailySearches: 1, fetchImpl });
  const [a] = await Promise.all([yt.search("Hello"), yt.search(" hello ")]);
  await yt.search("hello");
  assert.equal(calls, 2);
  assert.deepEqual(a[0], { videoId: vid(1), title: "Tom & Jerry", artist: "c", durationMs: 180000 });
  await assert.rejects(yt.search("other"), { code: "SEARCH_LIMIT" });
});

test("search finds songs, leaves clips out, and widens only when there is little music", async () => {
  const vid = (n) => String(n).repeat(11);
  const all = {
    1: ["bangles set", "PT6S"], 2: ["my day #shorts", "PT2M50S"], 3: ["a trailer", "PT2M"], 4: ["Bangles, full song", "PT4M"],
    5: ["a short song", "PT1M40S"], 6: ["#YoutubeShorts dance", "PT1M10S"], 7: ["hour of hits", "PT1H"], 8: ["another song", "PT3M"],
  };
  const calls = [];
  const yt = (music) => createYouTube({
    apiKey: "k",
    fetchImpl: async (url) => {
      const u = new URL(url), isSearch = u.pathname.endsWith("/search");
      if (isSearch) calls.push(u.searchParams.get("videoCategoryId"));
      const ids = isSearch ? (u.searchParams.has("videoCategoryId") ? music : [1, 2, 3, 4]) : u.searchParams.get("id").split(",").map((i) => i[0]);
      return { ok: true, json: async () => ({ items: ids.map((n) => isSearch
        ? { id: { videoId: vid(n) }, snippet: { title: all[n][0], channelTitle: "c" } }
        : { id: vid(n), contentDetails: { duration: all[n][1] } }) }) };
    },
  });
  const ids = (r) => r.map((v) => v.videoId[0]).join("");
  assert.equal(ids(await yt([4, 5, 6, 7, 8]).search("bangles")), "4578");
  assert.deepEqual(calls.splice(0), ["10"], "one paid search is enough");
  assert.equal(ids(await yt([4, 6]).search("bangles")), "43");
  assert.deepEqual(calls.splice(0), ["10", null]);
  const one = yt([4, 5, 7, 8]);
  assert.equal(ids(await one.search("bangles", { movie: true })), "34");
  assert.equal(ids(await one.search("bangles")), "4578", "the two kinds are kept apart");
});

test("live streams stay out of search and can't be pasted either", async () => {
  const vid = (n) => String(n).repeat(11);
  const item = (n, live) => ({ id: { videoId: vid(n) }, snippet: { title: `t${n}`, channelTitle: "c", liveBroadcastContent: live } });
  const fetchImpl = async (url) => {
    const live = { items: [{ snippet: { liveBroadcastContent: "live" } }] };
    const body = url.includes("oembed") ? { title: "t", author_name: "c" }
      : url.includes("/search?") ? { items: [item(1, "live"), item(2, "none"), item(3, "upcoming")] }
      : url.includes("part=snippet") ? (url.includes(vid(1)) ? live : { items: [{ snippet: { liveBroadcastContent: "none" } }] })
      : { items: [] };
    return { ok: true, json: async () => body };
  };
  const yt = createYouTube({ apiKey: "k", fetchImpl });
  assert.deepEqual((await yt.search("lofi")).map((r) => r.videoId), [vid(2)]);
  await assert.rejects(yt.video(vid(1)), { code: "UNPLAYABLE" });
  assert.equal((await yt.video(vid(2))).title, "t");
});
