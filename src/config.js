const bool = (v, d) => (v === undefined ? d : v === "true" || v === "1");
const list = (v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);

const HOME = "https://sync-music-api.yellowmeadow-dd4d2683.centralindia.azurecontainerapps.io";

module.exports = {
  port: Number(process.env.PORT) || 3000,
  // Public URL of the web app, e.g. https://syncmusic.app. Invite links open there when set.
  webAppUrl: (process.env.WEB_APP_URL || "").replace(/\/$/, ""),
  // Browser origins allowed to call us. Empty means any: we use no cookies, so that is safe.
  webOrigins: list(process.env.WEB_ORIGINS),
  youtubeApiKey: process.env.YOUTUBE_API_KEY || "",
  // One YouTube search costs 100 of the 10,000 free daily units, so cap what we spend.
  youtubeDailySearches: Number(process.env.YOUTUBE_DAILY_SEARCHES) || 90,
  // When set, this server only passes everything on to that address.
  // Render was our first home; it sets RENDER by itself.
  forwardTo: (process.env.FORWARD_TO ?? (process.env.RENDER ? HOME : "")).replace(/\/$/, ""),
  // Google accounts that may see the dashboard.
  adminEmails: list((process.env.ADMIN_EMAILS || "").toLowerCase()),
  relaySecret: process.env.YOUTUBE_API_KEY || "",
  persistence: bool(process.env.PERSISTENCE, true),
  playStoreUrl: "https://play.google.com/store/apps/details?id=com.eb.sync_music",

  // A song heard together in this window earns the New Year character. It is wide enough for
  // midnight in every time zone.
  newYear: { year: 2027, from: Date.UTC(2026, 11, 31, 9), to: Date.UTC(2027, 0, 1, 14) },

  limits: {
    maxScheduleMs: 7 * 24 * 60 * 60 * 1000,
    maxParties: 5000,
    maxPartiesPerUser: 5,
    maxMembers: 100,
    maxUpcoming: 100,
    maxUpcomingPerGuest: 10,
    keepPlayed: 50,
    chatHistory: 50,
    minMembersForVoteSkip: 3,
    partyIdleMs: 24 * 60 * 60 * 1000,
    kickCooldownMs: 5 * 60 * 1000,
    kicksUntilBan: 3,
    countdownMs: 3000,
    payloadBytes: 16 * 1024,
    maxCrewSize: 50,
    maxCrewsPerPerson: 20,
    crewCallEveryMs: 10 * 60 * 1000,
    hostAwayMs: 30 * 1000,
    inviteEveryMs: 10 * 60 * 1000,
    awayPushDelayMs: 5000,
    awayPushForMs: 3 * 60 * 60 * 1000,
  },
};
