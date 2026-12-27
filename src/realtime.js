const crypto = require("crypto");
const { Server } = require("socket.io");
const config = require("./config");
const schemas = require("./schemas");
const { AppError } = require("./errors");
const { publicId } = require("./party");
const { relayKey } = require("./forward");
const { Bucket, KeyedLimiter, RULES } = require("./rateLimit");

const { limits } = config;
const LEGACY_COUNTDOWN = "##COUNTDOWN##";

/**
 * Protocol
 *  v2 clients send { v: 2 } when they create or join. Every command is acknowledged with
 *  { ok: true } or { ok: false, code, message }. State arrives as PARTY_STATE (everything) and then
 *  PARTY_PATCH (what changed, applied in one go). `rev` goes up by one per patch; on a gap the
 *  client sends RESYNC.
 *  v1 is the app released in February 2026. It gets one event per field and plain ERROR strings.
 */
/** What we keep of each command. Only what is listed: never names, chat text or party names. */
const KEEP = {
  CREATE_PARTY: (d) => ({ mode: d.mode, public: d.isPublic, crew: !!d.crewId, avatar: d.avatar, v: d.v }),
  JOIN_PARTY: (d) => ({ from: d.from, avatar: d.avatar, v: d.v }),
  RECONNECT_AS_HOST: (d) => ({ v: d.v }),
  HELLO: (d) => ({ push: d.token === undefined ? undefined : !!d.token }),
  UPDATE_SETTINGS: (d) => d.settings,
  CHANGE_THEME: (d) => ({ theme: d.themeIndex }),
  SCHEDULE: (d) => ({ inMs: d.at === null ? undefined : d.at - Date.now(), off: d.at === null || undefined }),
  ADD_TRACK: (d) => ({ video: d.track.videoId, durationMs: d.track.durationMs }),
  SEND_REACTION: (d) => ({ emoji: d.emoji }),
  SEND_MESSAGE: (d) => ({ length: d.message.length }),
  INVITE: (d) => ({ to: d.uid }),
  AWAY: (d) => ({ away: d.away }),
  SUBMIT_TICKET: (d) => ({ category: d.category }),
};
/** Sent by every phone for the same moment, or just housekeeping. Songs get their own "song" event. */
const SKIP = new Set(["TRACK_ENDED", "RESYNC", "TRACK", "GET_PUBLIC_PARTIES"]);

function attachRealtime(httpServer, store, { db = null, people, push, events = null, trustProxy = true } = {}) {
  const io = new Server(httpServer, {
    cors: { origin: config.webOrigins.length ? config.webOrigins : "*" },
    maxHttpBufferSize: limits.payloadBytes,
  });

  const connectsByIp = new KeyedLimiter({ burst: 40, perSecond: 1 });
  const createsByIp = new KeyedLimiter({ burst: 10, perSecond: 1 / 30 });
  const invites = new KeyedLimiter({ burst: 1, perSecond: 1000 / limits.inviteEveryMs }); // by who calls whom
  const missesByIp = new KeyedLimiter({ burst: 15, perSecond: 1 / 10 }); // stops code guessing

  // Render's proxy appends the real client address, so only the last entry can be trusted.
  const key = relayKey(config.relaySecret);
  const ipOf = (socket) => {
    const { "x-relay-key": sent, "x-relay-client": client } = socket.handshake.headers;
    if (key && sent === key && client) return client;
    const forwarded = trustProxy && socket.handshake.headers["x-forwarded-for"];
    return forwarded ? String(forwarded).split(",").pop().trim() : socket.handshake.address;
  };

  io.use((socket, next) =>
    connectsByIp.take(ipOf(socket)) ? next() : next(new Error("Too many connections. Try again in a minute."))
  );

  // Apps since 2.2 say what they are. Older ones are told apart by how they connect: only browsers send an origin.
  const clientOf = (socket) => socket.data.app || (socket.handshake.headers.origin ? "web" : "app");

  /** Every song that stops, however it stopped, with how long it played and for how many. */
  function songOver(party, how) {
    const track = party.current;
    const playedMs = track ? Math.round(party.positionMs()) : 0;
    if (!track || playedMs < 1000) return;
    events?.log("song", { party: party.id, video: track.videoId, how, playedMs, durationMs: track.durationMs, listeners: party.present.length, by: track.addedByUid, votes: track.voters?.length });
  }

  // ---- Sending state ----
  const v1 = (id) => `${id}:v1`;
  const v2 = (id) => `${id}:v2`;
  const toAll = (party) => io.to([v1(party.id), v2(party.id)]);

  const fields = {
    queue: (p) => ({ queue: p.publicQueue() }),
    playback: (p) => ({ playback: p.playback() }),
    members: (p) => ({ members: p.publicMembers(), hostPresent: !!p.hostSocketId }),
    settings: (p) => ({ settings: p.liveSettings }),
    votes: (p) => ({ votes: { ...p.voteState(), voters: [...p.skipVotes] } }),
    theme: (p) => ({ themeIndex: p.themeIndex }),
    crew: (p) => ({ crew: p.crew }),
    startsAt: (p) => ({ startsAt: p.startsAt }),
  };
  const legacy = {
    queue: (p, room) => room.emit("QUEUE_UPDATED", p.publicQueue()),
    playback: (p, room) => room.emit("PLAYBACK_UPDATE", p.playback()),
    members: (p, room) => {
      room.emit("PARTY_SIZE", { size: p.members.size });
      room.emit("MEMBERS_LIST", p.publicMembers());
    },
    settings: (p, room) => room.emit("SETTINGS_UPDATE", p.liveSettings),
    votes: (p, room) => room.emit("VOTE_UPDATE", p.voteState()),
    theme: (p, room) => room.emit("THEME_UPDATE", { themeIndex: p.themeIndex }),
    crew: () => {},
    startsAt: () => {},
  };

  function publish(party, ...changed) {
    party.rev += 1;
    store.touch(party);
    io.to(v2(party.id)).emit("PARTY_PATCH", Object.assign({ rev: party.rev }, ...changed.map((c) => fields[c](party))));
    const room = io.to(v1(party.id));
    for (const c of changed) legacy[c](party, room);
    if (changed.includes("playback")) tellAway(party);
  }

  const info = (party, message) => toAll(party).emit("INFO", message);

  // ---- Who did what, as small lines in the chat ----
  /** Video titles run long: "Song | Film | Singer | Label" becomes “Song”. */
  const nameOf = (track) => {
    const short = track.title.split(/\s+[|•]+\s+/)[0].trim() || track.title;
    const letters = Array.from(short);
    return `“${letters.length > 48 ? `${letters.slice(0, 47).join("").trim()}…` : short}”`;
  };
  const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
  const settling = new WeakMap(); // party -> Map(kind -> timer)
  /** For things people do several times in a row: only where it ends up is worth a line. */
  function infoOnce(party, kind, message, ms = 900) {
    const timers = settling.get(party) || settling.set(party, new Map()).get(party);
    clearTimeout(timers.get(kind));
    const timer = setTimeout(() => {
      timers.delete(kind);
      if (store.get(party.id) === party) info(party, message);
    }, ms);
    timer.unref();
    timers.set(kind, timer);
  }
  const SWITCHES = {
    lights: (on) => (on ? "turned on the DJ lights" : "turned off the DJ lights"),
    mystery: (on) => (on ? "turned on Mystery DJ" : "turned off Mystery DJ"),
    fairQueue: (on) => (on ? "turned on Pass the aux: one song each, in turns" : "turned off Pass the aux"),
    voteSkip: (on) => (on ? "turned on skip votes" : "turned off skip votes"),
    guestQueueing: (on) => (on ? "let everyone add songs" : "is picking the songs now"),
    guestControls: (on) => (on ? "gave everyone the controls" : "took back the controls"),
  };

  function snapshot(party, member) {
    const isHost = party.isHostUser(member.userId);
    return {
      id: party.id,
      name: party.name,
      mode: party.mode,
      isPublic: party.isPublic,
      createdAt: party.createdAt,
      isHost,
      size: party.members.size,
      queue: party.publicQueue(),
      members: party.publicMembers(),
      settings: party.liveSettings,
      themeIndex: party.themeIndex,
      ...party.playback(),
      // v2 only; v1 ignores these
      rev: party.rev,
      you: member.uid,
      crew: party.crew,
      startsAt: party.startsAt,
      hostPresent: !!party.hostSocketId,
      playback: party.playback(),
      votes: { ...party.voteState(), voters: [...party.skipVotes] },
      chat: party.chat,
    };
  }

  // ---- People who closed the app but didn't leave ----
  const send = (uid, message) =>
    push(message).then((ok) => ok || people.forgetToken(message.token, uid)).catch((e) => console.error("push failed:", e.message));

  function stepAway(party, uid) {
    const entry = { token: null, at: Date.now(), sent: null };
    party.away.set(uid, entry);
    // A blink of bad signal isn't leaving, so wait a little before the first message.
    setTimeout(async () => {
      try {
        entry.token = (await people.profiles.get(uid))?.token || null;
      } catch (e) {
        console.error("push address failed:", e.message);
      }
      if (party.away.get(uid) === entry) tellAway(party);
    }, limits.awayPushDelayMs).unref();
  }

  /** One quiet line on their lock screen: the song and who's in. It changes with the song. */
  function tellAway(party, now = Date.now()) {
    if (!store.get(party.id)) return;
    for (const [uid, entry] of party.away) {
      if (now - entry.at > limits.awayPushForMs) {
        party.away.delete(uid);
        continue;
      }
      const song = party.isPlaying ? party.current : null;
      const key = song?.id || "waiting";
      if (!entry.token || entry.sent === key) continue;
      entry.sent = key;
      const names = party.present.filter((m) => m.uid !== uid).map((m) => m.username);
      const who = !names.length
        ? "Tap to pick it back up."
        : names.length === 1
          ? `${names[0]} is still in. Tap to hop back.`
          : `${names[0]}, ${names.length === 2 ? names[1] : `${names[1]} and ${names.length - 2} more`} are in. Tap to hop back.`;
      send(uid, { token: entry.token, title: song ? song.title : party.name, body: who, tag: `party-${party.id}`, channel: "party_live", code: party.id, quiet: true });
    }
  }

  /** A song that people heard together keeps streaks alive and counts the friends they brought. */
  function countSong(party) {
    const here = party.present;
    if (here.length < 2 || !party.current || party.positionMs() < 15000) return;
    (async () => {
      const changed = new Map();
      for (const { uid } of here) for (const p of await people.credit(uid)) changed.set(p.uid, p);
      for (const [socketId, m] of party.members) {
        if (changed.has(m.uid)) io.to(socketId).emit("PROGRESS", people.progress(changed.get(m.uid)));
      }
    })().catch((e) => console.error("progress failed:", e.message));
  }

  function endParty(party, message, how = "ended") {
    songOver(party, how);
    countSong(party);
    const recap = party.recap();
    for (const [uid, { token }] of party.away) {
      if (!token) continue;
      const body = recap.songs ? `${recap.songs} ${recap.songs === 1 ? "song" : "songs"}, ${recap.people} people. Same again soon?` : "Start another whenever you like.";
      send(uid, { token, title: `${party.name} is a wrap`, body, tag: `party-${party.id}`, channel: "party_live", quiet: true });
    }
    party.away.clear();
    clearTimeout(party.countdown);
    clearTimeout(hostTimers.get(party.id));
    hostTimers.delete(party.id);
    toAll(party).emit("PARTY_ENDED", { message, recap });
    io.in([v1(party.id), v2(party.id)]).socketsLeave([v1(party.id), v2(party.id)]);
    store.remove(party.id, how);
  }

  function reveal(party, result) {
    if (!result) return;
    toAll(party).emit("REVEAL", result);
    const who = result.winners.length ? `${result.winners.slice(0, 3).join(", ")} called it.` : "Nobody called it.";
    io.to(v1(party.id)).emit("INFO", `${result.addedBy} queued "${result.title}". ${who}`);
  }

  // ---- Starting at a set time ----
  const timers = new Map(); // party id -> timer
  function arm(party) {
    clearTimeout(timers.get(party.id));
    timers.delete(party.id);
    if (!party.startsAt) return;
    // Long timers drift, so wake up shortly before and aim again.
    const left = party.startsAt - Date.now();
    const timer = setTimeout(() => {
      if (!store.get(party.id)) return void timers.delete(party.id);
      if (party.startsAt - Date.now() > 0) return arm(party);
      timers.delete(party.id);
      const started = party.startOnTime();
      publish(party, "startsAt", "playback");
      if (!started) info(party, "It's time! Add a song to start.");
    }, Math.max(0, left > 30000 ? left - 15000 : left));
    timer.unref();
    timers.set(party.id, timer);
  }
  /** After a restart, pick up the parties that are still waiting. */
  const resumeSchedules = () => {
    for (const party of store.parties.values()) arm(party);
  };

  function startPlayback(party) {
    party.countdown = null;
    if (!store.get(party.id) || !party.current) return;
    if (party.play()) publish(party, "startsAt", "playback");
  }
  function cancelCountdown(party) {
    clearTimeout(party.countdown);
    party.countdown = null;
  }

  // ---- When the host is gone ----
  const hostTimers = new Map(); // party id -> timer
  /** Without a host nobody could pause or skip. After a while everyone can, until the host is back. */
  function watchHost(party) {
    const gone = !party.hostSocketId && party.present.length > 0;
    if (!gone) {
      clearTimeout(hostTimers.get(party.id));
      hostTimers.delete(party.id);
      if (!party.hostAway) return;
      party.hostAway = false;
      if (!store.get(party.id)) return;
      publish(party, "settings");
      if (party.hostSocketId && !party.settings.guestControls) info(party, "The host is back on the controls.");
      return;
    }
    if (party.hostAway || hostTimers.has(party.id)) return;
    const timer = setTimeout(() => {
      hostTimers.delete(party.id);
      if (!store.get(party.id) || party.hostSocketId || !party.present.length) return;
      party.hostAway = true;
      publish(party, "settings");
      events?.log("host_away", { party: party.id, people: party.present.length });
      if (!party.settings.guestControls) info(party, "The host is away, so everyone has the controls.");
    }, limits.hostAwayMs);
    timer.unref();
    hostTimers.set(party.id, timer);
  }

  // ---- Joining and leaving ----
  function enter(socket, party, input) {
    // One party per connection: joining another one leaves the first.
    if (socket.data.partyId && socket.data.partyId !== party.id) exit(socket);
    const { member, replaced } = party.join(socket.id, input);
    party.away.delete(member.uid);
    if (input.from && party.stats.people[input.from]) {
      people.invited(input.userId, input.from).catch((e) => console.error("invite failed:", e.message));
    }
    for (const id of replaced) {
      const old = io.sockets.sockets.get(id);
      if (!old) continue;
      old.leave(v1(party.id));
      old.leave(v2(party.id));
      old.data.partyId = null;
      old.emit("REPLACED");
    }
    socket.data.partyId = party.id;
    socket.data.since = Date.now();
    socket.data.v = input.v >= 2 ? 2 : 1;
    socket.leave(v1(party.id));
    socket.leave(v2(party.id));
    socket.emit("PARTY_STATE", snapshot(party, member));
    // Enter the room after the snapshot is sent, so no patch can arrive ahead of it.
    socket.join(socket.data.v === 2 ? v2(party.id) : v1(party.id));
    const returning = replaced.length > 0;
    const isHost = party.isHostUser(member.userId);
    publish(party, "members", "votes");
    if (isHost) {
      io.to(v1(party.id)).emit("HOST_UPDATE", { hostId: socket.id, hostUserId: party.hostUid });
    }
    if (!returning) socket.to([v1(party.id), v2(party.id)]).emit("INFO", `${member.username} joined`);
    watchHost(party);
    return { partyId: party.id };
  }

  function exit(socket, { dropped = false } = {}) {
    const party = store.get(socket.data.partyId);
    const partyId = socket.data.partyId;
    socket.data.partyId = null;
    if (partyId) {
      socket.leave(v1(partyId));
      socket.leave(v2(partyId));
    }
    const member = party?.leave(socket.id);
    if (!member) return;
    events?.log("left", { party: partyId, uid: member.uid, client: clientOf(socket), stayedMs: Date.now() - socket.data.since, dropped, people: party.present.length });
    if (dropped && !party.away.has(member.uid)) stepAway(party, member.uid);
    else if (!dropped) party.away.delete(member.uid);
    publish(party, "members", "votes");
    info(party, party.isHostUser(member.userId) ? `${member.username} (host) stepped out. The music keeps going.` : `${member.username} left`);
    // Someone leaving can tip a skip vote that was one short.
    const vote = party.voteState();
    if (vote.enabled && vote.votes >= vote.required && party.current) skipByVote(party);
    watchHost(party);
  }

  function skipByVote(party) {
    songOver(party, "voted_off");
    countSong(party);
    const result = party.advance();
    publish(party, "queue", "playback", "votes");
    reveal(party, result);
    info(party, "Skipped. The people have spoken.");
  }

  function findParty(socket, partyId) {
    const party = store.get(partyId);
    if (party) return party;
    if (!missesByIp.take(ipOf(socket))) throw new AppError("RATE_LIMITED", "Too many tries. Wait a minute.");
    throw new AppError("PARTY_NOT_FOUND", "Party not found");
  }

  const livePartyOf = (crewId) => [...store.parties.values()].find((p) => p.crew?.id === crewId && p.present.length > 0);

  io.on("connection", (socket) => {
    const buckets = Object.fromEntries(Object.entries(RULES).map(([k, rule]) => [k, new Bucket(rule)]));

    /**
     * Registers a command. `role`: "any" needs no party, "member" needs to be in it, "host" is the
     * host, "control" is the host or anyone when guest controls are on.
     */
    function command(event, { schema, bucket, role = "member", quiet = false }, run) {
      socket.on(event, async (...args) => {
        const ack = typeof args.at(-1) === "function" ? args.pop() : null;
        let data, party, member;
        const track = (error) => {
          if (!events || SKIP.has(event) || error === "RATE_LIMITED") return;
          const uid = member?.uid || (data?.userId && publicId(data.userId));
          events.log(event.toLowerCase(), { ...(data && KEEP[event]?.(data)), uid, party: party?.id || socket.data.partyId, client: clientOf(socket), error });
        };
        try {
          if (!buckets[bucket].take()) throw new AppError("RATE_LIMITED", "Slow down a sec.");
          if (schema) {
            const parsed = schema.safeParse(args[0]);
            if (!parsed.success) throw new AppError("BAD_INPUT", parsed.error.issues[0].message);
            data = parsed.data;
          }
          if (role !== "any") {
            party = findParty(socket, data.partyId);
            member = party.members.get(socket.id);
            if (!member) throw new AppError("NOT_IN_PARTY", "Join the party first.");
            const isHost = party.isHostUser(member.userId);
            if (role === "host" && !isHost) throw new AppError("FORBIDDEN", "Only the host can do that.");
            if (role === "control" && !isHost && !party.liveSettings.guestControls) {
              throw new AppError("FORBIDDEN", "The host is on the controls.");
            }
          }
          const result = await run({ party, member, data });
          track();
          ack?.({ ok: true, ...result });
        } catch (e) {
          const known = e instanceof AppError;
          if (!known) console.error(`${event} failed:`, e);
          const code = known ? e.code : "INTERNAL";
          track(code);
          const message = known ? e.message : "Something broke on our side. Try again.";
          if (ack) ack({ ok: false, code, message });
          else if (!quiet) socket.emit(event === "SUBMIT_TICKET" ? "TICKET_ERROR" : "ERROR", message);
        }
      });
    }

    // ---- Session ----
    command("CREATE_PARTY", { schema: schemas.CREATE_PARTY, bucket: "session", role: "any" }, async ({ data }) => {
      const crew = data.crewId && data.userId ? await people.crewFor(data.userId, data.crewId) : null;
      const live = crew && livePartyOf(crew.id);
      if (live) {
        live.assertCanJoin(data.userId);
        return enter(socket, live, data);
      }
      if (!createsByIp.take(ipOf(socket))) throw new AppError("RATE_LIMITED", "Too many new parties. Wait a minute.");
      const userId = data.userId || crypto.randomUUID();
      const party = store.create({ hostUserId: userId, name: data.name, isPublic: data.isPublic, mode: data.mode });
      if (crew) {
        party.crew = { id: crew.id, name: crew.name, members: crew.members.map((m) => m.uid) };
        const uid = publicId(userId);
        const others = await people.call(crew, uid);
        for (const p of others) {
          send(p.uid, { token: p.token, title: `${data.username} started ${crew.name}`, body: "Tap to get in.", tag: `party-${party.id}`, channel: "crew", code: party.id });
        }
      }
      return enter(socket, party, { ...data, userId });
    });

    const join = ({ data }) => {
      const party = findParty(socket, data.partyId);
      const userId = data.userId || crypto.randomUUID();
      party.assertCanJoin(userId);
      return enter(socket, party, { ...data, userId });
    };
    command("JOIN_PARTY", { schema: schemas.JOIN_PARTY, bucket: "session", role: "any" }, join);
    command("RECONNECT_AS_HOST", { schema: schemas.JOIN_PARTY, bucket: "session", role: "any" }, (ctx) => {
      if (!findParty(socket, ctx.data.partyId).isHostUser(ctx.data.userId)) {
        throw new AppError("FORBIDDEN", "You are not authorized to be the host.");
      }
      return join(ctx);
    });
    command("LEAVE_PARTY", { bucket: "session", role: "any" }, () => exit(socket));
    command("RESYNC", { schema: schemas.IN_PARTY, bucket: "read" }, ({ party, member }) => {
      socket.emit("PARTY_STATE", snapshot(party, member));
    });
    command("GET_PUBLIC_PARTIES", { bucket: "read", role: "any", quiet: true }, () => {
      const parties = store.publicList();
      socket.emit("PUBLIC_PARTIES_LIST", parties);
      return { parties };
    });
    command("END_PARTY", { schema: schemas.IN_PARTY, bucket: "control", role: "host" }, ({ party }) =>
      endParty(party, "The host has ended the party.")
    );

    // ---- Host tools ----
    command("UPDATE_SETTINGS", { schema: schemas.UPDATE_SETTINGS, bucket: "control", role: "host" }, ({ party, member, data }) => {
      const before = { ...party.settings };
      party.updateSettings(data.settings);
      publish(party, "settings", "queue", "votes");
      for (const [key, on] of Object.entries(data.settings)) if (before[key] !== on) infoOnce(party, key, `${member.username} ${SWITCHES[key](on)}`);
    });
    command("CHANGE_THEME", { schema: schemas.CHANGE_THEME, bucket: "control", role: "host" }, ({ party, data }) => {
      party.themeIndex = data.themeIndex;
      publish(party, "theme");
    });
    command("KICK_USER", { schema: schemas.KICK_USER, bucket: "control", role: "host" }, ({ party, data }) => {
      const kicked = party.kick(data.targetId);
      party.away.delete(kicked.uid);
      const target = io.sockets.sockets.get(data.targetId);
      if (target) {
        target.emit("KICKED", "The host removed you from the party.");
        target.leave(v1(party.id));
        target.leave(v2(party.id));
        target.data.partyId = null;
      }
      publish(party, "members", "votes");
      info(party, `${kicked.username} was removed`);
    });

    // ---- Playback ----
    command("SCHEDULE", { schema: schemas.SCHEDULE, bucket: "control", role: "host" }, ({ party, member, data }) => {
      cancelCountdown(party);
      party.schedule(data.at);
      arm(party);
      publish(party, "startsAt");
      infoOnce(party, "time", `${member.username} ${data.at ? "set a time for the music to start" : "called off the start time"}`);
    });
    command("COUNTDOWN", { schema: schemas.IN_PARTY, bucket: "control", role: "control" }, ({ party, member }) => {
      if (!party.current) throw new AppError("QUEUE_EMPTY", "Add a song first.");
      if (party.isPlaying || party.countdown) return;
      io.to(v2(party.id)).emit("COUNTDOWN", { ms: limits.countdownMs });
      party.countdown = setTimeout(startPlayback, limits.countdownMs, party);
      info(party, `${member.username} started the music`);
    });
    command("PLAY", { schema: schemas.IN_PARTY, bucket: "control", role: "control" }, ({ party, member }) => {
      cancelCountdown(party);
      const changed = party.play();
      publish(party, "startsAt", "playback");
      if (changed) infoOnce(party, "play", `${member.username} pressed play`);
    });
    command("PAUSE", { schema: schemas.IN_PARTY, bucket: "control", role: "control" }, ({ party, member }) => {
      cancelCountdown(party);
      const changed = party.pause();
      publish(party, "playback");
      if (changed) infoOnce(party, "play", `${member.username} paused the music`);
    });
    command("SEEK", { schema: schemas.SEEK, bucket: "control", role: "control" }, ({ party, member, data }) => {
      party.seek(data.position);
      publish(party, "playback");
      infoOnce(party, "seek", `${member.username} jumped to ${clock(party.positionMs())}`);
    });
    command("CHANGE_INDEX", { schema: schemas.CHANGE_INDEX, bucket: "control", role: "control" }, ({ party, member, data }) => {
      cancelCountdown(party);
      const back = data.newIndex < party.currentIndex;
      if (data.newIndex < party.queue.length) {
        songOver(party, "skipped");
        countSong(party);
      }
      const result = party.goTo(data.newIndex);
      publish(party, "queue", "playback", "votes");
      reveal(party, result);
      infoOnce(party, "skip", `${member.username} ${back ? "went back to" : "skipped to"} ${nameOf(party.current)}`);
    });
    command("TRACK_ENDED", { schema: schemas.TRACK_ENDED, bucket: "control", quiet: true }, ({ party, member, data }) => {
      if (!party.acceptsEnd(member, data.trackId)) return;
      songOver(party, data.failed ? "cannot_play" : "finished");
      if (!data.failed) countSong(party);
      const result = party.advance();
      publish(party, "queue", "playback", "votes");
      reveal(party, result);
      if (data.failed) info(party, "That video can't play here, so we skipped it.");
    });

    // ---- Queue ----
    command("ADD_TRACK", { schema: schemas.ADD_TRACK, bucket: "queue" }, ({ party, member, data }) => {
      if (!party.isHostUser(member.userId) && !party.settings.guestQueueing) {
        throw new AppError("FORBIDDEN", "The host turned off adding songs.");
      }
      const { resumes } = party.addTrack(member, data.track);
      publish(party, "queue", ...(resumes ? ["playback"] : []));
      info(party, `${party.settings.mystery ? "Someone" : member.username} added ${nameOf(data.track)}`);
    });
    command("REMOVE_TRACK", { schema: schemas.TRACK_REF, bucket: "queue" }, ({ party, member, data }) => {
      if (party.current?.id === data.trackId) songOver(party, "removed");
      const gone = party.queue.find((t) => t.id === data.trackId);
      party.removeTrack(data.trackId, member);
      publish(party, "queue", "playback", "votes");
      // Taking back your own mystery song would give you away.
      if (gone) info(party, `${gone.mystery ? "Someone" : member.username} removed ${nameOf(gone)}`);
    });
    command("UPVOTE_TRACK", { schema: schemas.TRACK_REF, bucket: "queue" }, ({ party, member, data }) => {
      party.toggleUpvote(data.trackId, member);
      publish(party, "queue");
      const track = party.queue.find((t) => t.id === data.trackId);
      if (track?.voters.includes(member.uid)) infoOnce(party, `vote ${member.uid} ${track.id}`, `${member.username} voted for ${nameOf(track)}`);
    });
    command("PLAY_NEXT", { schema: schemas.TRACK_REF, bucket: "queue", role: "host" }, ({ party, member, data }) => {
      party.playNext(data.trackId);
      publish(party, "queue");
      const track = party.queue.find((t) => t.id === data.trackId);
      if (track) info(party, `${member.username} put ${nameOf(track)} next`);
    });

    // ---- Crowd ----
    command("VOTE_SKIP", { schema: schemas.IN_PARTY, bucket: "control" }, ({ party, member }) => {
      if (party.voteSkip(member)) skipByVote(party);
      else {
        publish(party, "votes");
        const { votes, required } = party.voteState();
        info(party, `${member.username} wants to skip. ${required - votes} more to go`);
      }
    });
    command("GUESS", { schema: schemas.GUESS, bucket: "control" }, ({ party, member, data }) =>
      party.guess(member, data.trackId, data.uid)
    );
    command("SEND_REACTION", { schema: schemas.SEND_REACTION, bucket: "reaction", quiet: true }, ({ party, member, data }) => {
      party.react(member, data.emoji);
      // The sender already drew their own.
      socket.to([v1(party.id), v2(party.id)]).emit("REACTION", { emoji: data.emoji, senderId: socket.id, uid: member.uid });
    });
    command("SEND_MESSAGE", { schema: schemas.SEND_MESSAGE, bucket: "chat" }, ({ party, member, data }) => {
      const message = {
        id: data.id || crypto.randomUUID(),
        senderId: socket.id,
        uid: member.uid,
        name: member.username,
        avatar: member.avatar,
        username: `${member.avatar} ${member.username}`,
        text: data.message,
        timestamp: Date.now(),
      };
      // The February app starts its countdown with a magic chat message. Keep it away from v2.
      if (data.message === LEGACY_COUNTDOWN) return void io.to(v1(party.id)).emit("CHAT_MESSAGE", message);
      party.person(member).messages += 1;
      party.chat = [...party.chat, message].slice(-limits.chatHistory);
      toAll(party).emit("CHAT_MESSAGE", message);
    });

    // ---- You, between parties ----
    command("HELLO", { schema: schemas.HELLO, bucket: "read", role: "any" }, async ({ data }) => {
      if (data.app) socket.data.app = data.app;
      const p = await people.hello(data.userId, data.token);
      const crews = await people.crewsOf(p);
      return {
        progress: people.progress(p),
        crews: crews.map((c) => ({ id: c.id, name: c.name, members: c.members, live: livePartyOf(c.id)?.id || null })),
      };
    });
    // Things only the app itself sees, like opening a screen or sharing the recap.
    command("TRACK", { schema: schemas.TRACK, bucket: "read", role: "any", quiet: true }, ({ data }) => {
      if (data.app) socket.data.app = data.app;
      const uid = publicId(data.userId);
      const now = Date.now();
      for (const { name, ago, props } of data.events) events?.log(`app_${name}`, { ...props, uid, party: props?.party ?? socket.data.partyId, client: clientOf(socket) }, now - ago);
    });
    command("AWAY", { schema: schemas.AWAY, bucket: "read" }, ({ party, member, data }) => {
      if (!!member.away === data.away) return;
      member.away = data.away;
      if (data.away) {
        party.skipVotes.delete(member.uid);
        stepAway(party, member.uid);
      } else party.away.delete(member.uid);
      publish(party, "members", "votes");
      watchHost(party);
    });
    command("SAVE_CREW", { schema: schemas.SAVE_CREW, bucket: "session" }, async ({ party, member, data }) => {
      if (party.crew) throw new AppError("DUPLICATE", "This party already has a crew. Join it.");
      party.crew = { id: "", name: data.name, members: [] }; // nobody else can make one meanwhile
      try {
        const crew = await people.makeCrew(member, data.name);
        party.crew = { id: crew.id, name: crew.name, members: [member.uid] };
      } catch (e) {
        party.crew = null;
        throw e;
      }
      publish(party, "crew");
      io.to(v2(party.id)).emit("INFO", `${member.username} made this a crew: ${party.crew.name}. Join it from the people list.`);
    });
    command("JOIN_CREW", { schema: schemas.IN_PARTY, bucket: "session" }, async ({ party, member }) => {
      if (!party.crew?.id) throw new AppError("NOT_FOUND", "There's no crew here yet.");
      const crew = await people.joinCrew(member, party.crew.id);
      party.crew = { id: crew.id, name: crew.name, members: crew.members.map((m) => m.uid) };
      publish(party, "crew");
    });
    command("INVITE", { schema: schemas.INVITE, bucket: "session" }, async ({ party, member, data: { uid } }) => {
      if (party.present.some((m) => m.uid === uid)) throw new AppError("DUPLICATE", "They're already here.");
      if (party.isKept(uid)) throw new AppError("FORBIDDEN", "The host removed them from this party.");
      const p = await people.crewmate(member.userId, uid);
      if (!p?.token) throw new AppError("UNREACHABLE", "Their notifications are off. Send them the link instead.");
      if (!invites.take(`${member.uid}>${uid}`)) throw new AppError("RATE_LIMITED", "You just called them. Give it 10 minutes.");
      const song = party.isPlaying && party.current;
      send(uid, {
        token: p.token,
        title: `${member.username} wants you in the party`,
        body: song ? `On now: ${song.title}. Tap to get in.` : "Tap to get in.",
        tag: `party-${party.id}`,
        channel: "crew",
        code: party.id,
      });
    });
    command("LEAVE_CREW", { schema: schemas.LEAVE_CREW, bucket: "session", role: "any" }, async ({ data }) => {
      await people.leaveCrew(data.userId, data.crewId);
      const party = livePartyOf(data.crewId);
      if (!party) return;
      const uid = publicId(data.userId);
      party.crew = { ...party.crew, members: party.crew.members.filter((m) => m !== uid) };
      publish(party, "crew");
    });

    // ---- Everything else ----
    command("SUBMIT_TICKET", { schema: schemas.SUBMIT_TICKET, bucket: "ticket", role: "any" }, async ({ data }) => {
      if (!db) throw new AppError("UNAVAILABLE", "Support is offline right now. Email us instead.");
      const id = crypto.randomUUID();
      const ticket = JSON.parse(JSON.stringify({ ...data, id, createdAt: Date.now(), status: "open" }));
      await db.collection("support_tickets").doc(id).set(ticket);
      socket.emit("TICKET_SUBMITTED", { ticketId: id, message: "Got it. Thanks for telling us." });
      return { ticketId: id };
    });
    socket.on("PING", (clientTime, ack) => {
      if (!buckets.read.take()) return;
      const reply = { clientTime, serverTime: Date.now() };
      typeof ack === "function" ? ack(reply) : socket.emit("PONG", reply);
    });

    socket.on("disconnect", () => exit(socket, { dropped: true }));
  });

  // ---- Heartbeat ----
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const party of store.parties.values()) {
      if (party.isPlaying && party.members.size) {
        toAll(party).volatile.emit("SYNC", { ...party.playback(now), trackId: party.current?.id });
      }
      if (now - Math.max(party.lastActiveAt, party.startsAt || 0) > limits.partyIdleMs) endParty(party, "This party went quiet, so we closed it.", "idle");
    }
    for (const limiter of [connectsByIp, createsByIp, missesByIp, invites]) limiter.sweep(now);
  }, 5000);
  heartbeat.unref();
  io.engine.on("close", () => clearInterval(heartbeat));

  io.resumeSchedules = resumeSchedules;
  return io;
}

module.exports = { attachRealtime };
