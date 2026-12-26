const { z } = require("zod");
const { parseVideoId } = require("./videoId");

// Drops control and direction-override characters, collapses blanks, caps the length by character.
const text = (max, fallback) =>
  z.preprocess((v) => {
    const s = typeof v === "string" ? v : "";
    const clean = s
      .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return Array.from(clean).slice(0, max).join("") || fallback;
  }, fallback === undefined ? z.string({ message: "Text is missing" }) : z.string());

const partyId = z.preprocess(
  (v) => (typeof v === "string" ? v.trim().toUpperCase() : v),
  z.string().regex(/^[A-Z0-9]{6}$/, "That code doesn't look right")
);
const userId = z.string().min(8).max(64).optional().catch(undefined);
const inParty = z.object({ partyId });
const uid = z.string().regex(/^[0-9a-f]{16}$/).optional().catch(undefined);
const crewId = z.string().uuid();
const id = z.string().min(1).max(64);
const avatar = (fallback) => text(4, fallback);

const track = z
  .object({
    url: z.string().max(300).optional(),
    videoId: z.string().max(20).optional(),
    title: text(200, "Untitled"),
    artist: text(100, "").optional(),
    durationMs: z.number().int().positive().max(12 * 3600 * 1000).optional().catch(undefined),
  })
  .transform((t, ctx) => {
    const videoId = parseVideoId(t.videoId || t.url);
    if (!videoId) {
      ctx.addIssue({ code: "custom", message: "That isn't a YouTube link" });
      return z.NEVER;
    }
    return { ...t, videoId };
  });

/** Which app this is: "android 2.2.0+23" or "web". */
const app = z.string().max(40).regex(/^[\w .+-]*$/).optional().catch(undefined);
const event = z.object({
  name: z.string().regex(/^[a-z0-9_]{1,40}$/),
  // Kept on the phone while it was offline, so it can be a while ago.
  ago: z.number().int().min(0).max(60 * 24 * 60 * 60 * 1000).catch(0),
  props: z.record(z.string().regex(/^[a-z][A-Za-z0-9_]{0,24}$/), z.union([z.string().max(60), z.number(), z.boolean()])).optional().catch(undefined),
});

module.exports = {
  HELLO: z.object({ userId: z.string().min(8).max(64), token: z.string().max(4096).optional(), app }),
  TRACK: z.object({ userId: z.string().min(8).max(64), app, events: z.array(event).min(1).max(50) }),
  AWAY: inParty.extend({ away: z.boolean() }),
  SAVE_CREW: inParty.extend({ name: text(40, "The crew") }),
  INVITE: inParty.extend({ uid: z.string().regex(/^[0-9a-f]{16}$/, "Pick someone to invite") }),
  LEAVE_CREW: z.object({ userId: z.string().min(8).max(64), crewId }),
  CREATE_PARTY: z.preprocess(
    (v) => v ?? {},
    z.object({
      userId,
      username: text(24, "Host"),
      avatar: avatar("👑"),
      name: text(40, "Music Party"),
      isPublic: z.boolean().catch(false),
      mode: z.enum(["party", "movie"]).catch("party"),
      crewId: crewId.optional().catch(undefined),
      v: z.number().int().catch(1),
    })
  ),
  JOIN_PARTY: z.preprocess(
    (v) => (typeof v === "string" ? { partyId: v } : v),
    z.object({
      partyId,
      userId,
      username: text(24, "Guest"),
      avatar: avatar("👤"),
      from: uid,
      v: z.number().int().catch(1),
    })
  ),
  IN_PARTY: inParty,
  UPDATE_SETTINGS: inParty.extend({
    settings: z
      .object({
        guestControls: z.boolean(),
        guestQueueing: z.boolean(),
        voteSkip: z.boolean(),
        fairQueue: z.boolean(),
        lights: z.boolean(),
        mystery: z.boolean(),
      })
      .partial(),
  }),
  KICK_USER: inParty.extend({ targetId: id }),
  CHANGE_THEME: inParty.extend({ themeIndex: z.number().int().min(0).max(4) }),
  CHANGE_INDEX: inParty.extend({ newIndex: z.number().int().min(0) }),
  ADD_TRACK: inParty.extend({ track }),
  TRACK_REF: inParty.extend({ trackId: id }),
  SCHEDULE: inParty.extend({ at: z.number().int().positive().nullable() }),
  GUESS: inParty.extend({ trackId: id, uid: id }),
  SEEK: inParty.extend({ position: z.number().min(0).max(12 * 3600) }),
  TRACK_ENDED: inParty.extend({ trackId: id.optional(), failed: z.boolean().optional() }),
  SEND_REACTION: inParty.extend({
    emoji: z.string().max(16).regex(/^[\p{Extended_Pictographic}\p{Emoji_Component}]+$/u, "Emoji only"),
  }),
  SEND_MESSAGE: inParty.extend({ message: text(300), id: id.optional().catch(undefined) }),
  SUBMIT_TICKET: z.object({
    userId,
    username: text(40, "Someone"),
    category: text(40, "Other"),
    subject: text(120),
    message: z.string().trim().min(1).max(4000),
    appVersion: text(40, "unknown"),
    platform: text(60, "unknown"),
  }),
};
