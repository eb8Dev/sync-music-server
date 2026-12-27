const config = require("./config");
const { AppError } = require("./errors");

/** Small least-recently-used cache with expiry. */
class Cache {
  constructor(max, ttlMs) {
    Object.assign(this, { max, ttlMs, map: new Map() });
  }
  get(key) {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    this.map.delete(key);
    if (hit.expires < Date.now()) return undefined;
    this.map.set(key, hit);
    return hit.value;
  }
  set(key, value) {
    this.map.set(key, { value, expires: Date.now() + this.ttlMs });
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }
}

const isoToMs = (iso) => {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso || "");
  if (!m) return null;
  const [d, h, min, s] = m.slice(1).map((n) => Number(n) || 0);
  return (((d * 24 + h) * 60 + min) * 60 + s) * 1000 || null;
};
const isLive = (item) => ![undefined, "none"].includes(item.snippet.liveBroadcastContent);
const MUSIC = "10"; // YouTube's category
/** Shorts and other clips. Shorts can be three minutes long, but then they nearly always say so. */
const isClip = ({ title, durationMs }) => !!durationMs && (durationMs < 60000 || (durationMs <= 181000 && /#\s?(yt|youtube)?shorts?\b/i.test(title)));
const unescape = (s) =>
  s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e]);

function createYouTube({ apiKey = config.youtubeApiKey, dailySearches = config.youtubeDailySearches, fetchImpl = fetch } = {}) {
  const searches = new Cache(1000, 24 * 3600 * 1000);
  const videos = new Cache(5000, 24 * 3600 * 1000);
  const pending = new Map();
  let day = "";
  let spent = 0;

  const get = async (url) => {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw Object.assign(new Error(`YouTube answered ${res.status}`), { status: res.status });
    return res.json();
  };
  const api = (path, params) =>
    get(`https://www.googleapis.com/youtube/v3/${path}?${new URLSearchParams({ ...params, key: apiKey })}`);

  const quotaDay = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" }); // when Google resets quota
  function spend() {
    const today = quotaDay();
    if (day !== today) [day, spent] = [today, 0];
    if (spent >= dailySearches) throw new AppError("SEARCH_LIMIT", "Search is maxed out for today. Paste a YouTube link instead.");
    spent += 1;
  }

  /** One page of results with their length. YouTube charges the same for 50 as for 5. */
  async function find(q, extra = {}) {
    spend();
    const found = await api("search", {
      part: "snippet", type: "video", videoEmbeddable: "true", videoSyndicated: "true", safeSearch: "moderate", maxResults: "50", q, ...extra,
    });
    // A live stream has no shared position, so it can never be in sync.
    const items = found.items.filter((i) => !isLive(i));
    const ids = items.map((i) => i.id.videoId);
    const details = ids.length ? await api("videos", { part: "contentDetails", id: ids.join(",") }) : { items: [] };
    const more = new Map(details.items.map((i) => [i.id, i]));
    return items
      .map((i) => {
        const d = more.get(i.id.videoId);
        return {
          videoId: i.id.videoId,
          title: unescape(i.snippet.title),
          artist: unescape(i.snippet.channelTitle),
          durationMs: isoToMs(d?.contentDetails?.duration),
        };
      })
      .filter((v) => !isClip(v));
  }

  /** Songs, from YouTube's Music category. A movie party wants trailers and clips too, so it gets everything. */
  async function runSearch(q, movie) {
    let found = await find(q, movie ? {} : { videoCategoryId: MUSIC });
    if (!movie && found.length < 4) {
      // Hardly any music by that name. Widen it, and settle for what we have if that fails.
      const rest = await find(q).catch(() => []);
      found = [...found, ...rest.filter((m) => !found.some((f) => f.videoId === m.videoId))];
    }
    return found.slice(0, 12);
  }

  return {
    enabled: !!apiKey,
    /** Paid searches today, since this server started. */
    usage: () => ({ used: day === quotaDay() ? spent : 0, limit: dailySearches }),

    async search(query, { movie = false } = {}) {
      const q = query.toLowerCase().replace(/\s+/g, " ").trim();
      if (!apiKey) throw new AppError("SEARCH_OFF", "Search isn't available here. Paste a YouTube link instead.");
      const key = `${movie ? "movie" : "music"} ${q}`;
      const hit = searches.get(key);
      if (hit) return hit;
      // People typing the same thing at once share one paid request.
      if (!pending.has(key)) {
        pending.set(key, runSearch(q, movie).then((r) => (searches.set(key, r), r)).finally(() => pending.delete(key)));
      }
      try {
        return await pending.get(key);
      } catch (e) {
        if (e instanceof AppError) throw e;
        console.error("search failed:", e.message);
        throw new AppError("SEARCH_FAILED", "Search is having a moment. Paste a YouTube link instead.");
      }
    },

    /** Title and channel for one video. Uses oEmbed, which is free and refuses videos that can't be embedded. */
    async video(videoId) {
      const hit = videos.get(videoId);
      if (hit) return hit;
      try {
        const url = `https://www.youtube.com/watch?v=${videoId}`;
        const v = await get(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`);
        if (apiKey) {
          const { items } = await api("videos", { part: "snippet", id: videoId }).catch(() => ({ items: [] }));
          if (items.some(isLive)) throw new AppError("UNPLAYABLE", "Live streams can't be kept in sync. Pick a normal video.");
        }
        const video = { videoId, title: v.title, artist: v.author_name, durationMs: null };
        videos.set(videoId, video);
        return video;
      } catch (e) {
        if (e instanceof AppError) throw e;
        if (e.status >= 400 && e.status < 500) throw new AppError("UNPLAYABLE", "That video is private or can't be played outside YouTube.");
        throw new AppError("LOOKUP_FAILED", "Couldn't reach YouTube. Try again.");
      }
    },
  };
}

module.exports = { createYouTube, isoToMs };
