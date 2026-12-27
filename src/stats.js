const { AppError } = require("./errors");

const DAY = 24 * 60 * 60 * 1000;
const IST = 5.5 * 60 * 60 * 1000;
/** Days start at midnight in India. */
const dayOf = (at) => new Date(at + IST).toISOString().slice(0, 10);
const startOf = (day) => Date.parse(`${day}T00:00:00Z`) - IST;
const add = (map, key, n = 1) => key != null && map.set(key, (map.get(key) || 0) + n);
const addTo = (map, key, who) => key != null && who && (map.get(key) || map.set(key, new Set()).get(key)).add(who);

/** One name for each place, however its links look. */
const PLACES = [[/^(ig|instagram)$|(^|\.)instagram\.com$/, "Instagram"], [/^(fb|facebook)$|(^|\.)facebook\.com$/, "Facebook"], [/^linkedin$|(^|\.)linkedin\.com$|^lnkd\.in$/, "LinkedIn"], [/(^|\.)youtube\.com$/, "YouTube"], [/^t\.co$|^x\.com$/, "X"], [/(^|\.)google\./, "Google"]];
const placeOf = (e) => {
  const from = String(e.source || e.from || "").toLowerCase();
  return from ? PLACES.find(([like]) => like.test(from))?.[1] || from : "Opened it directly";
};

const blank = () => ({
  people: new Set(), visitors: new Set(), entered: new Set(), added: new Set(), sources: new Map(), clients: new Map(),
  stickers: new Map(), videos: new Map(), errors: new Map(), parties: 0, songs: 0, listenedMs: 0, messages: 0, searches: 0, store: 0, shares: 0,
});

/** Folds raw events into small per-day sums, so a month never has to be held in memory. */
function sumUp(events, days = new Map()) {
  for (const e of events) {
    if (e.source === "release_check" || e.name === "app_release_check") continue; // our own tests
    const day = dayOf(e.at);
    const d = days.get(day) || days.set(day, blank()).get(day);
    if (e.uid) d.people.add(e.uid);
    if (e.error) {
      add(d.errors, `${e.name.replace(/_/g, " ")}: ${e.error}`);
      continue;
    }
    if (e.client) addTo(d.clients, e.client, e.uid);
    switch (e.name) {
      case "create_party": d.parties += 1; // falls through
      case "join_party": d.entered.add(e.uid); break;
      case "add_track": d.added.add(e.uid); break;
      case "song":
        d.songs += 1;
        d.listenedMs += e.playedMs * Math.max(1, e.listeners || 0);
        add(d.videos, e.video);
        break;
      case "send_reaction": add(d.stickers, e.emoji); break;
      case "send_message": d.messages += 1; break;
      case "search": d.searches += 1; break;
      case "app_visit":
        d.visitors.add(e.uid);
        addTo(d.sources, placeOf(e), e.uid);
        break;
      case "app_play_store_opened": d.store += 1; break;
      case "app_invite_shared": case "app_recap_shared": case "app_recap_video_shared": d.shares += 1; break;
      case "app_video_error": add(d.errors, `video can't play: ${e.code}`); break;
    }
  }
  return days;
}

const union = (list) => new Set(list.flatMap((s) => [...s]));
const mergeCounts = (maps) => maps.reduce((all, m) => (m.forEach((n, k) => add(all, k, n)), all), new Map());
const mergeSets = (maps) => maps.reduce((all, m) => (m.forEach((s, k) => s.forEach((w) => addTo(all, k, w))), all), new Map());
const top = (map, n) => [...map].map(([name, v]) => ({ name, count: v.size ?? v })).sort((a, b) => b.count - a.count).slice(0, n);

/** `sums` is a list of maps from sumUp; `parties` the finished ones; `live` the ones on now. */
function overview(sums, parties, live, { from, now = Date.now() }) {
  const days = [];
  for (let t = startOf(from); t <= now; t += DAY) {
    const day = dayOf(t);
    const parts = sums.map((s) => s.get(day)).filter(Boolean);
    days.push({ day, parts });
  }
  const all = days.flatMap((d) => d.parts);
  const sum = (parts, key) => parts.reduce((n, p) => n + p[key], 0);
  const people = union(all.map((p) => p.people));
  const entered = union(all.map((p) => p.entered));
  const together = new Set([...parties, ...live].filter((p) => p.people.length > 1).flatMap((p) => p.people));
  const seenOn = new Map();
  days.forEach((d) => union(d.parts.map((p) => p.people)).forEach((u) => add(seenOn, u)));
  return {
    days: days.map(({ day, parts }) => ({
      day,
      people: union(parts.map((p) => p.people)).size,
      visitors: union(parts.map((p) => p.visitors)).size,
      parties: sum(parts, "parties"),
      songs: sum(parts, "songs"),
      hours: Math.round(sum(parts, "listenedMs") / 360000) / 10,
    })),
    totals: {
      people: people.size, returning: [...seenOn.values()].filter((n) => n > 1).length, visitors: union(all.map((p) => p.visitors)).size,
      parties: sum(all, "parties"), songs: sum(all, "songs"), hours: Math.round(sum(all, "listenedMs") / 360000) / 10,
      messages: sum(all, "messages"), stickers: all.reduce((n, p) => n + [...p.stickers.values()].reduce((a, b) => a + b, 0), 0),
      store: sum(all, "store"), shares: sum(all, "shares"),
    },
    steps: [
      { name: "Came by", count: people.size },
      { name: "Got into a party", count: entered.size },
      { name: "Added a song", count: union(all.map((p) => p.added)).size },
      { name: "Were there with a friend", count: [...together].filter((u) => people.has(u)).length },
      { name: "Came back another day", count: [...seenOn.values()].filter((n) => n > 1).length },
    ],
    sources: [...mergeSets(all.map((p) => p.sources))]
      .map(([name, who]) => ({ name, count: who.size, joined: [...who].filter((u) => entered.has(u)).length }))
      .sort((a, b) => b.count - a.count).slice(0, 12),
    videos: top(mergeCounts(all.map((p) => p.videos)), 8),
    stickers: top(mergeCounts(all.map((p) => p.stickers)), 12),
    apps: top(mergeSets(all.map((p) => p.clients)), 8),
    errors: top(mergeCounts(all.map((p) => p.errors)), 8),
    searchesToday: days.at(-1) ? sum(days.at(-1).parts, "searches") : 0,
  };
}

/**
 * The private dashboard's numbers. `verify` turns a Google sign-in token into its account; only the
 * addresses in `admins` get an answer, and nobody does when that list is empty.
 */
function createStats({ db, store, youtube, events, verify, admins = [] }) {
  const finished = new Map(); // day -> summed events of a day that is over
  let recent = null;

  async function check(header) {
    const token = /^Bearer (.+)$/.exec(header || "")?.[1];
    if (!token) throw new AppError("SIGN_IN", "Sign in first.");
    const who = await verify(token).catch(() => null);
    if (!who) throw new AppError("SIGN_IN", "Sign in again.");
    if (!who.email_verified || !admins.includes(String(who.email).toLowerCase())) throw new AppError("FORBIDDEN", "This account can't see the numbers.");
  }

  async function sumsOf(day, today) {
    if (finished.has(day)) return finished.get(day);
    const snapshot = await db.collection("events").where("at", ">=", startOf(day)).where("at", "<", startOf(day) + DAY).get();
    const sums = new Map();
    snapshot.forEach((doc) => sumUp(doc.data().list, sums));
    if (day < today) finished.set(day, sums);
    return sums;
  }

  async function read(count, now) {
    await events.flush();
    const today = dayOf(now);
    const list = Array.from({ length: count }, (_, i) => dayOf(now - i * DAY));
    const from = list.at(-1);
    const [sums, history] = await Promise.all([
      Promise.all(list.map((day) => sumsOf(day, today))),
      db.collection("party_history").where("endedAt", ">=", startOf(from)).get(),
    ]);
    const parties = [];
    history.forEach((doc) => parties.push(doc.data()));
    const live = [...store.parties.values()].map((p) => ({ people: Object.keys(p.stats.people) }));
    const result = overview(sums, parties, live, { from, now });
    const titles = await Promise.all(result.videos.map((v) => youtube.video(v.name).then((x) => x.title, () => null)));
    result.videos = result.videos.map((v, i) => ({ ...v, title: titles[i] }));
    return result;
  }

  return {
    async get(header, count, now = Date.now()) {
      await check(header);
      if (!db) throw new AppError("UNAVAILABLE", "There is no database here.");
      if (!recent || recent.count !== count || now - recent.at > 30000) {
        const value = read(count, now);
        recent = { count, at: now, value };
        value.catch(() => (recent = null));
      }
      return {
        ...(await recent.value),
        search: youtube.usage?.(),
        now: [...store.parties.values()].filter((p) => p.present.length).map((p) => ({ people: p.present.length, playing: p.isPlaying, minutes: Math.round((now - p.createdAt) / 60000), songs: p.stats.played })),
      };
    },
  };
}

module.exports = { createStats, sumUp, overview, dayOf };
