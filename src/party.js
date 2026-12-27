const crypto = require("crypto");
const { AppError } = require("./errors");
const { limits, newYear } = require("./config");

const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // no 0/O, 1/I/L
const DEFAULT_SETTINGS = {
  guestControls: false,
  guestQueueing: true,
  voteSkip: true,
  fairQueue: false,
  lights: false, // the DJ lights around the room
  mystery: false,
};
const MYSTERY_NAME = "🕵️ Mystery DJ";

const newCode = () => Array.from({ length: 6 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join("");

/**
 * A userId is a secret: whoever holds it can act as that user. Other people only ever see this
 * one-way public id.
 */
const publicId = (userId) => crypto.createHash("sha256").update(`sync:${userId}`).digest("hex").slice(0, 16);

/** All rules for one party. No sockets, timers or storage, so every rule is testable on its own. */
class Party {
  constructor({ id, hostUserId, name, isPublic, mode }, now = Date.now()) {
    Object.assign(this, { id, hostUserId, name, isPublic, mode });
    this.queue = [];
    this.currentIndex = 0;
    this.isPlaying = false;
    this.startedAt = null;
    this.elapsed = 0;
    this.ranOut = false; // reached the end of the queue while playing
    this.themeIndex = 0;
    this.settings = { ...DEFAULT_SETTINGS };
    this.kicks = {}; // userId -> { count, until }
    this.startsAt = null; // when the host wants the music to start by itself
    this.crew = null; // { id, name, members: [uid] }
    this.stats = { played: 0, listenedMs: 0, reactions: 0, emojis: {}, people: {}, top: null };
    this.createdAt = now;
    this.lastActiveAt = now;
    this.initTransient();
  }

  initTransient() {
    this.members = new Map(); // socketId -> { userId, uid, username, avatar }
    this.skipVotes = new Set(); // uids
    this.guesses = new Map(); // trackId -> Map(uid -> guessed uid)
    this.chat = [];
    this.rev = 0;
    this.countdown = null; // running start timer
    this.hostAway = false; // the host has been gone a while, so everyone has the controls
    this.away = new Map(); // uid -> { token, at, sent }: people who closed the app but didn't leave
  }

  // ---- Saving ----
  toJSON() {
    const { members, skipVotes, guesses, chat, rev, countdown, away, hostAway, ...saved } = this;
    return saved;
  }

  static restore(data) {
    const party = new Party({
      id: data.id,
      hostUserId: data.hostUserId || null,
      name: data.name || "Music Party",
      isPublic: data.isPublic === true,
      mode: data.mode === "movie" ? "movie" : "party",
    });
    const { members, votesToSkip, hostId, ...rest } = data;
    Object.assign(party, rest, {
      settings: { ...DEFAULT_SETTINGS, ...data.settings },
      stats: { ...party.stats, ...data.stats },
      kicks: data.kicks || {},
      queue: (data.queue || []).map((t) => ({ voters: [], hype: 0, ...t })),
    });
    // Keep the listening position but wait for someone to press play.
    if (party.isPlaying) party.elapsed = Math.max(0, (data.lastActiveAt || 0) - (data.startedAt || 0));
    party.isPlaying = false;
    party.initTransient();
    return party;
  }

  // ---- People ----
  isHostUser(userId) {
    return !!this.hostUserId && this.hostUserId === userId;
  }
  get hostUid() {
    return this.hostUserId ? publicId(this.hostUserId) : null;
  }
  get hostSocketId() {
    // A host who has the app closed can't tell us when a song ends, so others may.
    for (const [socketId, m] of this.members) if (this.isHostUser(m.userId) && !m.away) return socketId;
    return null;
  }
  /** The settings as they work right now. The host's own choice stays as it was. */
  get liveSettings() {
    return this.hostAway ? { ...this.settings, guestControls: true } : this.settings;
  }
  person(member) {
    return (this.stats.people[member.uid] ??= {
      name: member.username, avatar: member.avatar, added: 0, hype: 0, points: 0, messages: 0,
    });
  }

  assertCanJoin(userId, now = Date.now()) {
    const kick = this.kicks[userId];
    if (kick && kick.count >= limits.kicksUntilBan) throw new AppError("BANNED", "You can't rejoin this party.");
    if (kick && kick.until > now) {
      const min = Math.ceil((kick.until - now) / 60000);
      throw new AppError("KICK_COOLDOWN", `You can rejoin in ${min} min.`);
    }
    const already = [...this.members.values()].some((m) => m.userId === userId);
    if (!already && !this.isHostUser(userId) && this.members.size >= limits.maxMembers) {
      throw new AppError("PARTY_FULL", "This party is full.");
    }
  }

  /** Whether the host removed this person and they can't come back yet. */
  isKept(uid, now = Date.now()) {
    return Object.entries(this.kicks).some(([id, k]) => publicId(id) === uid && (k.count >= limits.kicksUntilBan || k.until > now));
  }

  /** Adds a member. Returns old socket ids of the same person, which this connection replaces. */
  join(socketId, { userId, username, avatar }) {
    const replaced = [];
    for (const [id, m] of this.members) {
      if (m.userId === userId && id !== socketId) {
        this.members.delete(id);
        replaced.push(id);
      }
    }
    const member = { userId, uid: publicId(userId), username, avatar };
    this.members.set(socketId, member);
    Object.assign(this.person(member), { name: username, avatar });
    return { member, replaced };
  }

  leave(socketId) {
    const member = this.members.get(socketId);
    if (!member) return null;
    this.members.delete(socketId);
    this.skipVotes.delete(member.uid);
    return member;
  }

  kick(socketId, now = Date.now()) {
    const target = this.members.get(socketId);
    if (!target) throw new AppError("NOT_FOUND", "They already left.");
    if (this.isHostUser(target.userId)) throw new AppError("FORBIDDEN", "You can't remove the host.");
    const count = (this.kicks[target.userId]?.count || 0) + 1;
    this.kicks[target.userId] = { count, until: now + limits.kickCooldownMs };
    return this.leave(socketId);
  }

  // ---- Playback ----
  get current() {
    return this.queue[this.currentIndex] || null;
  }
  positionMs(now = Date.now()) {
    return this.isPlaying ? Math.max(0, now - this.startedAt) : this.elapsed;
  }

  play(now = Date.now()) {
    if (this.isPlaying) return false;
    if (!this.current) throw new AppError("QUEUE_EMPTY", "Add a song first.");
    this.isPlaying = true;
    this.ranOut = false;
    this.startsAt = null;
    this.startedAt = now - this.elapsed;
    return true;
  }

  /** Sets when the first song starts, or clears it. */
  schedule(at, now = Date.now()) {
    if (at === null) {
      this.startsAt = null;
      return;
    }
    if (this.isPlaying) throw new AppError("BAD_INPUT", "The music is already on.");
    if (at < now + 5000) throw new AppError("BAD_INPUT", "Pick a time that's still to come.");
    if (at > now + limits.maxScheduleMs) throw new AppError("BAD_INPUT", "Pick a time in the next 7 days.");
    this.startsAt = at;
  }

  /** The moment has come. The song counts from the set time, even if our timer was a little late. */
  startOnTime(now = Date.now()) {
    const at = this.startsAt;
    this.startsAt = null;
    if (!at || this.isPlaying || !this.current) return false;
    this.play(now);
    if (this.elapsed === 0 && now - at < 5000) this.startedAt = at;
    return true;
  }

  pause(now = Date.now()) {
    if (!this.isPlaying) return false;
    this.elapsed = this.positionMs(now);
    this.isPlaying = false;
    return true;
  }

  seek(seconds, now = Date.now()) {
    const max = this.current?.durationMs ?? Infinity;
    this.elapsed = Math.min(seconds * 1000, max);
    this.startedAt = now - this.elapsed;
  }

  goTo(index, now = Date.now()) {
    if (index >= this.queue.length) throw new AppError("NOT_FOUND", "That song isn't in the queue.");
    const reveal = this.finishCurrent(now);
    this.currentIndex = index;
    this.startCurrent(now);
    return reveal;
  }

  startCurrent(now) {
    this.elapsed = 0;
    this.startedAt = now;
    this.startsAt = null;
    this.isPlaying = true;
    this.ranOut = false;
    this.skipVotes.clear();
  }

  /** Moves on to the next song, or stops at the end. Returns the mystery reveal, if there is one. */
  advance(now = Date.now()) {
    const reveal = this.finishCurrent(now);
    this.currentIndex = Math.min(this.currentIndex + 1, this.queue.length);
    if (this.current) {
      this.startCurrent(now);
    } else {
      this.isPlaying = false;
      this.elapsed = 0;
      this.startedAt = null;
      this.ranOut = true;
      this.skipVotes.clear();
    }
    this.prunePlayed();
    return reveal;
  }

  /**
   * A player says the song is over. The host's word counts; when the host is away anyone's does,
   * so the music never stalls. A report about an earlier song is ignored.
   */
  acceptsEnd(member, trackId, now = Date.now()) {
    const track = this.current;
    if (!track || !this.isPlaying) return false;
    if (trackId && trackId !== track.id) return false;
    if (this.isHostUser(member.userId)) return true;
    if (this.hostSocketId) return false;
    if (!trackId) return false;
    const played = this.positionMs(now);
    return track.durationMs ? played >= track.durationMs - 5000 : played >= 30000;
  }

  finishCurrent(now) {
    const track = this.current;
    if (!track) return null;
    const played = this.positionMs(now);
    if (played >= 15000) {
      this.stats.played += 1;
      this.stats.listenedMs += Math.min(played, track.durationMs ?? played);
    }
    if (track.hype > (this.stats.top?.hype || 0)) {
      const { title, videoId, hype, addedBy } = track;
      this.stats.top = { title, videoId, hype, addedBy };
    }
    if (!track.mystery) return null;
    track.mystery = false;
    const guesses = this.guesses.get(track.id) || new Map();
    this.guesses.delete(track.id);
    const winners = [];
    for (const [uid, guess] of guesses) {
      const person = this.stats.people[uid];
      if (guess === track.addedByUid && person) {
        person.points += 1;
        winners.push(person.name);
      }
    }
    return { trackId: track.id, title: track.title, addedBy: track.addedBy, uid: track.addedByUid, winners, guesses: guesses.size };
  }

  prunePlayed() {
    const extra = this.currentIndex - limits.keepPlayed;
    if (extra > 0) {
      this.queue.splice(0, extra);
      this.currentIndex -= extra;
    }
  }

  // ---- Queue ----
  addTrack(member, { videoId, title, artist, durationMs }, now = Date.now()) {
    const isHost = this.isHostUser(member.userId);
    const upcoming = this.queue.slice(this.currentIndex);
    if (upcoming.length >= limits.maxUpcoming) throw new AppError("QUEUE_FULL", "The queue is full. Let a few play first.");
    const mine = upcoming.filter((t) => t.addedByUid === member.uid).length;
    if (!isHost && mine >= limits.maxUpcomingPerGuest) {
      throw new AppError("TOO_MANY", `You already have ${mine} songs lined up. Give someone else a go.`);
    }
    if (upcoming.some((t) => t.videoId === videoId)) throw new AppError("DUPLICATE", "That one's already in the queue.");

    const track = {
      id: crypto.randomUUID(),
      videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      title,
      artist: artist || "",
      durationMs: durationMs ?? null,
      addedBy: `${member.avatar} ${member.username}`,
      addedByUid: member.uid,
      addedAt: now,
      voters: [],
      hype: 0,
      pinnedAt: null,
      mystery: this.settings.mystery,
    };
    this.queue.push(track);
    this.person(member).added += 1;
    const resumes = this.ranOut;
    if (resumes) this.startCurrent(now);
    this.sortUpcoming();
    return { track, resumes };
  }

  removeTrack(trackId, member, now = Date.now()) {
    const index = this.queue.findIndex((t) => t.id === trackId);
    if (index === -1) throw new AppError("NOT_FOUND", "That song is already gone.");
    const mine = this.queue[index].addedByUid === member.uid && index > this.currentIndex;
    if (!this.isHostUser(member.userId) && !mine) throw new AppError("FORBIDDEN", "Only the host can remove that.");
    this.queue.splice(index, 1);
    this.guesses.delete(trackId);
    if (index < this.currentIndex) {
      this.currentIndex -= 1;
    } else if (index === this.currentIndex) {
      this.elapsed = 0;
      this.skipVotes.clear();
      if (this.isPlaying && this.current) this.startedAt = now;
      else this.isPlaying = false;
    }
  }

  toggleUpvote(trackId, member) {
    const track = this.upcomingTrack(trackId);
    const at = track.voters.indexOf(member.uid);
    if (at === -1) track.voters.push(member.uid);
    else track.voters.splice(at, 1);
    this.sortUpcoming();
  }

  playNext(trackId, now = Date.now()) {
    this.upcomingTrack(trackId).pinnedAt = now;
    this.sortUpcoming();
  }

  upcomingTrack(trackId) {
    const track = this.queue.slice(this.currentIndex + 1).find((t) => t.id === trackId);
    if (!track) throw new AppError("NOT_FOUND", "That song isn't coming up any more.");
    return track;
  }

  /**
   * Pinned songs first, latest pin on top. Then by votes, or with "pass the aux" on, one song per
   * person in turn. Never touches the current song or the ones already played.
   */
  sortUpcoming() {
    const start = this.isPlaying || this.currentIndex > 0 || this.elapsed > 0 ? this.currentIndex + 1 : 0;
    const head = this.queue.slice(0, start);
    const upcoming = this.queue.slice(start);
    const pinned = upcoming.filter((t) => t.pinnedAt).sort((a, b) => b.pinnedAt - a.pinnedAt);
    const rest = upcoming
      .filter((t) => !t.pinnedAt)
      .sort((a, b) => b.voters.length - a.voters.length || a.addedAt - b.addedAt);
    this.queue = [...head, ...pinned, ...(this.settings.fairQueue ? this.takeTurns(rest) : rest)];
  }

  takeTurns(tracks) {
    const byPerson = new Map();
    for (const t of [...tracks].sort((a, b) => a.addedAt - b.addedAt)) {
      if (!byPerson.has(t.addedByUid)) byPerson.set(t.addedByUid, []);
    }
    for (const t of tracks) byPerson.get(t.addedByUid).push(t);
    // Whoever is on now goes to the back of the line.
    const onNow = this.current?.addedByUid;
    if (byPerson.has(onNow) && this.isPlaying) {
      const songs = byPerson.get(onNow);
      byPerson.delete(onNow);
      byPerson.set(onNow, songs);
    }
    const out = [];
    while (out.length < tracks.length) {
      for (const songs of byPerson.values()) if (songs.length) out.push(songs.shift());
    }
    return out;
  }

  updateSettings(patch) {
    const { fairQueue, mystery } = this.settings;
    Object.assign(this.settings, patch);
    if (this.settings.fairQueue !== fairQueue) this.sortUpcoming();
    if (this.settings.mystery !== mystery) {
      this.queue.forEach((t, i) => {
        if (i > this.currentIndex || !this.settings.mystery) t.mystery = this.settings.mystery;
      });
      if (!this.settings.mystery) this.guesses.clear();
    }
  }

  // ---- Crowd ----
  /** People looking at the party right now. */
  get present() {
    return [...this.members.values()].filter((m) => !m.away);
  }

  voteState() {
    const size = this.present.length;
    const enabled = this.settings.voteSkip && size >= limits.minMembersForVoteSkip;
    return { votes: this.skipVotes.size, required: enabled ? Math.ceil(size / 2) : 0, enabled };
  }

  /** Records a skip vote. Returns true when it tips the scales. */
  voteSkip(member) {
    if (!this.voteState().enabled) throw new AppError("VOTE_OFF", "Skip votes need at least 3 people.");
    if (!this.current) throw new AppError("QUEUE_EMPTY", "Nothing is playing.");
    this.skipVotes.add(member.uid);
    return this.skipVotes.size >= this.voteState().required;
  }

  react(member, emoji) {
    this.stats.reactions += 1;
    if (emoji in this.stats.emojis || Object.keys(this.stats.emojis).length < 40) {
      this.stats.emojis[emoji] = (this.stats.emojis[emoji] || 0) + 1;
    }
    const track = this.current;
    if (!track || !this.isPlaying) return;
    track.hype += 1;
    const dj = this.stats.people[track.addedByUid];
    if (dj && track.addedByUid !== member.uid) dj.hype += 1;
  }

  guess(member, trackId, uid) {
    const track = this.current;
    if (!track?.mystery || track.id !== trackId) throw new AppError("NOT_FOUND", "Too late, that one's over.");
    if (track.addedByUid === member.uid) throw new AppError("FORBIDDEN", "Nice try. This one's yours.");
    if (!this.guesses.has(trackId)) this.guesses.set(trackId, new Map());
    this.guesses.get(trackId).set(member.uid, uid);
  }

  recap(now = Date.now()) {
    const { played, listenedMs, reactions, emojis, people } = this.stats;
    const track = this.current;
    const live = track ? this.positionMs(now) : 0;
    const best = (key) => {
      const [p] = Object.values(people).filter((x) => x[key] > 0).sort((a, b) => b[key] - a[key]);
      return p ? { name: p.name, avatar: p.avatar, score: p[key] } : null;
    };
    const top =
      track && track.hype > (this.stats.top?.hype || 0)
        ? { title: track.title, videoId: track.videoId, hype: track.hype, addedBy: track.addedBy }
        : this.stats.top;
    const [emoji] = Object.entries(emojis).sort((a, b) => b[1] - a[1]);
    return {
      partyId: this.id,
      newYear: now >= newYear.from && now <= newYear.to ? newYear.year : null,
      name: this.name,
      songs: played + (live >= 15000 ? 1 : 0),
      minutes: Math.round((listenedMs + Math.min(live, track?.durationMs ?? live)) / 60000),
      people: Object.keys(people).length,
      reactions,
      topEmoji: emoji ? emoji[0] : null,
      topTrack: top,
      topDj: best("hype") || best("added"),
      bestGuesser: best("points"),
      crowd: Object.values(people)
        .sort((a, b) => b.hype + b.added - (a.hype + a.added))
        .slice(0, 8)
        .map(({ name, avatar }) => ({ name, avatar })),
    };
  }

  // ---- What clients see ----
  publicQueue() {
    return this.queue.map(({ mystery, addedBy, addedByUid, ...t }, i) => {
      const hidden = mystery && i >= this.currentIndex;
      return { ...t, mystery: !!hidden, addedBy: hidden ? MYSTERY_NAME : addedBy, addedByUid: hidden ? null : addedByUid };
    });
  }
  publicMembers() {
    const hostUid = this.hostUid;
    return [...this.members].map(([id, m]) => ({
      id, userId: m.uid, username: m.username, avatar: m.avatar, isHost: m.uid === hostUid, away: !!m.away,
    }));
  }
  playback(now = Date.now()) {
    return {
      isPlaying: this.isPlaying,
      startedAt: this.startedAt,
      currentIndex: this.currentIndex,
      elapsed: Math.round(this.positionMs(now)),
      serverTime: now,
    };
  }
}

module.exports = { Party, newCode, publicId, DEFAULT_SETTINGS };
