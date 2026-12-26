const crypto = require("crypto");

const MAX_WAITING = 20000;
const PER_DOC = 400;
const KEEP_MS = 425 * 24 * 60 * 60 * 1000; // 14 months, as the privacy policy says
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

/**
 * What happens in the app and on the web site, so we can see what people enjoy.
 *
 *  events/{id}         a batch of events: { day, at, list: [{ at, name, uid, party, client, ... }] }
 *  party_history/{id}  one summary for every party that ended
 *
 * People are their public id, never the secret one. Never log names, chat text, search words, party
 * names or IP addresses. The privacy policy (legal/privacy.md in the web repository) describes this;
 * change it first if this changes. scripts/stats.js reads it back.
 */
class Events {
  constructor(db = null) {
    this.batches = db ? db.collection("events") : null;
    this.history = db ? db.collection("party_history") : null;
    this.waiting = [];
    this.parties = new Map();
    this.lost = 0;
  }

  log(name, props = {}, at = Date.now()) {
    if (this.waiting.length >= MAX_WAITING) return void (this.lost += 1);
    const clean = Object.fromEntries(Object.entries(props).filter(([, v]) => v !== undefined && v !== null));
    this.waiting.push({ ...clean, name, at });
  }

  /** One line for a party that is over, however it ended. */
  partyOver(party, how, now = Date.now()) {
    const recap = party.recap(now);
    const { stats } = party;
    const line = {
      party: party.id,
      how,
      host: party.hostUid,
      createdAt: party.createdAt,
      endedAt: now,
      // An empty party waits around for a day, so measure to the last thing anyone did.
      lengthMs: Math.max(0, party.lastActiveAt - party.createdAt),
      mode: party.mode,
      public: !!party.isPublic,
      crew: party.crew?.id || null,
      people: Object.keys(stats.people),
      peopleCount: recap.people,
      songs: recap.songs,
      minutes: recap.minutes,
      reactions: recap.reactions,
      emojis: { ...stats.emojis },
      messages: Object.values(stats.people).reduce((n, p) => n + (p.messages || 0), 0),
      topVideo: recap.topTrack?.videoId || null,
      settings: { ...party.settings },
    };
    this.parties.set(`${party.id}-${party.createdAt}`, line);
    this.log("party_over", { party: party.id, uid: line.host, how, lengthMs: line.lengthMs, people: line.peopleCount, songs: line.songs });
  }

  async flush() {
    if (!this.batches) {
      this.waiting = this.waiting.slice(-PER_DOC); // no database: keep a few for tests and debugging
      return;
    }
    const list = this.waiting.splice(0);
    const parties = [...this.parties];
    this.parties.clear();
    const jobs = [];
    for (let i = 0; i < list.length; i += PER_DOC) {
      const part = list.slice(i, i + PER_DOC);
      jobs.push(
        this.batches.doc(crypto.randomUUID()).set({ day: dayOf(part[0].at), at: part[0].at, list: part }).catch((e) => {
          console.error(`save events failed: ${e.message}`);
          this.waiting.unshift(...part);
        })
      );
    }
    for (const [id, line] of parties) {
      jobs.push(
        this.history.doc(id).set(JSON.parse(JSON.stringify(line))).catch((e) => {
          console.error(`save party history failed: ${e.message}`);
          if (!this.parties.has(id)) this.parties.set(id, line);
        })
      );
    }
    await Promise.all(jobs);
    if (this.lost) {
      console.error(`${this.lost} events didn't fit and are gone`);
      this.lost = 0;
    }
  }

  /** Deletes what is older than we promise to keep. */
  async forgetOld(now = Date.now()) {
    if (!this.batches) return;
    for (const [collection, field] of [[this.batches, "at"], [this.history, "endedAt"]]) {
      const old = await collection.where(field, "<", now - KEEP_MS).limit(300).get();
      await Promise.all(old.docs.map((d) => d.ref.delete()));
    }
  }
}

module.exports = { Events };
