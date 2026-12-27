const express = require("express");
const helmet = require("helmet");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const config = require("./config");
const { AppError } = require("./errors");
const { relayKey } = require("./forward");
const { parseVideoId } = require("./videoId");
const schemas = require("./schemas");
const { publicId } = require("./party");

const STATUS = { SIGN_IN: 401, FORBIDDEN: 403, UNAVAILABLE: 503, PARTY_NOT_FOUND: 404, UNPLAYABLE: 422, BAD_INPUT: 400, SEARCH_LIMIT: 429, SEARCH_OFF: 503 };
const CODE = /^[A-Z0-9]{6}$/;

const page = (title, body) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
body{margin:0;min-height:100vh;display:grid;place-content:center;gap:12px;padding:24px;background:#150a26;color:#f7f2ff;font:500 17px/1.45 system-ui,sans-serif}
h1{font-size:44px;line-height:1;margin:0;max-width:11ch}p{margin:0 0 16px;color:#c3b4dc;max-width:34ch}
b{letter-spacing:.12em;color:#ffb627}a{display:block;text-align:center;padding:17px 24px;border-radius:99px;font-weight:700;text-decoration:none;background:#ffb627;color:#150a26}
a+a{background:none;color:#f7f2ff;box-shadow:inset 0 0 0 2px #4a2f74}</style></head><body>${body}</body></html>`;

function createApp({ store, youtube, events, stats }) {
  const app = express();
  const relay = relayKey(config.relaySecret);
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], styleSrc: ["'unsafe-inline'"] } } }));

  const startedAt = Date.now();
  app.get("/healthz", (req, res) => {
    res.json({
      status: "ok",
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      parties: store.parties.size,
      serverTime: Date.now(),
    });
  });

  // ---- Pages ----
  app.get("/", (req, res) => res.redirect(config.webAppUrl || config.playStoreUrl));
  app.get("/join/:code", (req, res) => {
    const code = req.params.code.toUpperCase();
    if (!CODE.test(code)) {
      return res.status(404).send(page("Sync Music", `<h1>That link is broken.</h1><p>Ask for a fresh invite.</p><a href="${config.playStoreUrl}">Get Sync Music</a>`));
    }
    const from = /^[0-9a-f]{16}$/.test(req.query.f) ? `?f=${req.query.f}` : "";
    if (config.webAppUrl) return res.redirect(`${config.webAppUrl}/j/${code}${from}`);
    res.send(
      page("Join the party", `<h1>You're invited.</h1><p>Party code <b>${code}</b></p>
<a href="intent://join/${code}${from}#Intent;scheme=syncmusic;package=com.eb.sync_music;S.browser_fallback_url=${encodeURIComponent(config.playStoreUrl)};end">Open Sync Music</a>
<a href="${config.playStoreUrl}">Get the app</a>`)
    );
  });

  // ---- API ----
  const api = express.Router();
  api.use((req, res, next) => {
    const origin = req.get("origin");
    if (!config.webOrigins.length) res.set("Access-Control-Allow-Origin", "*");
    else if (config.webOrigins.includes(origin)) res.set({ "Access-Control-Allow-Origin": origin, Vary: "Origin" });
    res.set("Cross-Origin-Resource-Policy", "cross-origin");
    next();
  });
  const limit = (perMinute) =>
    rateLimit({
      keyGenerator: (req) => (relay && req.get("x-relay-key") === relay && req.get("x-relay-client")) || ipKeyGenerator(req.ip),
      windowMs: 60000,
      limit: perMinute,
      standardHeaders: "draft-7",
      legacyHeaders: false,
      message: { code: "RATE_LIMITED", message: "Slow down a sec." },
    });

  api.get("/parties/:code", limit(30), (req, res) => {
    const party = store.get(req.params.code.toUpperCase());
    events?.log("link_opened", { party: party?.id, found: !!party });
    if (!party) throw new AppError("PARTY_NOT_FOUND", "That party is over, or the code is off.");
    res.json(store.preview(party));
  });
  api.get("/search", limit(20), async (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (q.length < 2 || q.length > 100) throw new AppError("BAD_INPUT", "Search for 2 to 100 characters.");
    try {
      const results = await youtube.search(q, { movie: req.query.for === "movie" });
      events?.log("search", { found: results.length }); // never what they typed
      res.set("Cache-Control", "public, max-age=3600").json({ results });
    } catch (e) {
      events?.log("search", { error: e.code || "INTERNAL" });
      throw e;
    }
  });
  api.get("/videos", limit(30), async (req, res) => {
    const id = parseVideoId(req.query.url);
    if (!id) throw new AppError("BAD_INPUT", "That isn't a YouTube link.");
    res.set("Cache-Control", "public, max-age=3600").json(await youtube.video(id));
  });
  // The web site's own events. Sent as plain text, so a closing page can still get them out.
  api.post("/events", limit(30), express.text({ type: () => true, limit: "24kb" }), (req, res) => {
    let json = null;
    try {
      json = JSON.parse(req.body);
    } catch {
      // Falls through to the answer below.
    }
    const parsed = schemas.TRACK.safeParse(json);
    if (!parsed.success) throw new AppError("BAD_INPUT", "Those events don't look right.");
    const { userId, app: client = "web", events: list } = parsed.data;
    const now = Date.now();
    for (const { name, ago, props } of list) events?.log(`app_${name}`, { ...props, uid: publicId(userId), client }, now - ago);
    res.status(204).end();
  });
  // ---- The private dashboard ----
  api.options("/stats", (req, res) => res.set({ "Access-Control-Allow-Headers": "authorization", "Access-Control-Max-Age": "86400" }).status(204).end());
  api.get("/stats", limit(30), async (req, res) => {
    const days = Math.min(30, Math.max(1, Math.trunc(Number(req.query.days)) || 7));
    res.set("Cache-Control", "no-store").json(await stats.get(req.get("authorization"), days));
  });
  app.use("/api/v1", api);

  app.use((req, res) => res.status(404).json({ code: "NOT_FOUND", message: "Nothing here." }));
  app.use((err, req, res, next) => {
    const known = err instanceof AppError;
    if (!known && !(err.status < 500)) console.error("request failed:", err);
    res.status(known ? STATUS[err.code] || 502 : err.status || 500).json({
      code: known ? err.code : "INTERNAL",
      message: known ? err.message : "Something broke on our side.",
    });
  });
  return app;
}

module.exports = { createApp };
