const crypto = require("crypto");
const { publicId } = require("./party");
const { AppError } = require("./errors");
const { limits, newYear } = require("./config");

const DAY = 24 * 60 * 60 * 1000;
/** Weeks start on Monday, UTC. */
const weekOf = (now) => Math.floor((now / DAY + 3) / 7);

/** A Firestore collection kept in memory and saved in batches. Works without a database too. */
class Docs {
  constructor(collection) {
    this.collection = collection;
    this.cache = new Map(); // id -> { at, value: Promise }
    this.dirty = new Set();
  }

  get(id) {
    let entry = this.cache.get(id);
    if (!entry) {
      const value = this.collection
        ? this.collection.doc(id).get().then((s) => (s.exists ? s.data() : null))
        : Promise.resolve(null);
      entry = { value };
      this.cache.set(id, entry);
      value.catch(() => this.cache.delete(id));
    }
    entry.at = Date.now();
    return entry.value;
  }

  put(id, value) {
    this.cache.set(id, { at: Date.now(), value: Promise.resolve(value) });
    this.dirty.add(id);
  }

  async flush(now = Date.now()) {
    const ids = [...this.dirty];
    this.dirty.clear();
    if (this.collection) {
      await Promise.all(
        ids.map(async (id) => {
          const value = await this.get(id);
          try {
            if (value) await this.collection.doc(id).set(JSON.parse(JSON.stringify(value)));
            else await this.collection.doc(id).delete();
          } catch (e) {
            console.error(`save ${this.collection.id} failed: ${e.message}`);
            this.dirty.add(id);
          }
        })
      );
      for (const [id, { at }] of this.cache) if (now - at > 60 * 60 * 1000 && !this.dirty.has(id)) this.cache.delete(id);
    }
  }
}

/**
 * What we remember about someone between parties: their crews, their streak and how many friends
 * they brought. Stored under the public id, so the database never holds anyone's secret.
 */
class People {
  constructor(db = null) {
    this.profiles = new Docs(db ? db.collection("people") : null);
    this.crews = new Docs(db ? db.collection("crews") : null);
  }

  flush() {
    return Promise.all([this.profiles.flush(), this.crews.flush()]);
  }

  /** Makes a profile on the first visit. An empty token means push is off. */
  async hello(userId, token) {
    const uid = publicId(userId);
    let p = await this.profiles.get(uid);
    const isNew = !p;
    p ??= { uid, token: null, crews: [], friends: 0, weeks: 0, best: 0, lastWeek: 0, met: false, invitedBy: null };
    if (isNew || (token !== undefined && (token || null) !== p.token)) {
      if (token !== undefined) p.token = token || null;
      this.profiles.put(uid, p);
    }
    return p;
  }

  progress(p, now = Date.now()) {
    const alive = weekOf(now) - p.lastWeek <= 1;
    return { friends: p.friends, weeks: alive ? p.weeks : 0, best: p.best, thisWeek: p.lastWeek === weekOf(now), newYear: p.newYear || 0 };
  }

  /** Remembers who sent the link. It counts later, once they have heard a song together. */
  async invited(userId, from) {
    const p = await this.hello(userId);
    if (p.met || p.invitedBy || from === p.uid) return;
    p.invitedBy = from;
    this.profiles.put(p.uid, p);
  }

  /** This person just finished a song with others. Returns the profiles that changed. */
  async credit(uid, now = Date.now()) {
    const p = await this.profiles.get(uid);
    if (!p) return []; // the February app has no profile
    const changed = [];
    const week = weekOf(now);
    if (p.lastWeek !== week) {
      p.weeks = p.lastWeek === week - 1 ? p.weeks + 1 : 1;
      p.best = Math.max(p.best, p.weeks);
      p.lastWeek = week;
      changed.push(p);
    }
    if (now >= newYear.from && now <= newYear.to && p.newYear !== newYear.year) {
      p.newYear = newYear.year;
      if (!changed.length) changed.push(p);
    }
    if (!p.met) {
      p.met = true;
      if (!changed.length) changed.push(p);
      const friend = p.invitedBy && (await this.profiles.get(p.invitedBy));
      if (friend) {
        friend.friends += 1;
        changed.push(friend);
      }
    }
    for (const c of changed) this.profiles.put(c.uid, c);
    return changed;
  }

  // ---- Crews ----
  async crewsOf(p) {
    const all = await Promise.all(p.crews.map((id) => this.crews.get(id)));
    return all.filter(Boolean);
  }

  async makeCrew(member, name) {
    const p = await this.hello(member.userId);
    this.assertRoom(p);
    const crew = { id: crypto.randomUUID(), name, members: [], createdAt: Date.now(), calledAt: 0 };
    return this.addTo(crew, p, member);
  }

  async joinCrew(member, crewId) {
    const [p, crew] = await Promise.all([this.hello(member.userId), this.crews.get(crewId)]);
    if (!crew) throw new AppError("NOT_FOUND", "That crew is gone.");
    if (crew.members.some((m) => m.uid === p.uid)) return crew;
    this.assertRoom(p);
    if (crew.members.length >= limits.maxCrewSize) throw new AppError("TOO_MANY", "That crew is full.");
    return this.addTo(crew, p, member);
  }

  addTo(crew, p, member) {
    crew.members.push({ uid: p.uid, name: member.username, avatar: member.avatar });
    p.crews.push(crew.id);
    this.crews.put(crew.id, crew);
    this.profiles.put(p.uid, p);
    return crew;
  }

  assertRoom(p) {
    if (p.crews.length >= limits.maxCrewsPerPerson) throw new AppError("TOO_MANY", "You're in a lot of crews. Leave one first.");
  }

  async leaveCrew(userId, crewId) {
    const p = await this.hello(userId);
    if (!p.crews.includes(crewId)) return;
    p.crews = p.crews.filter((id) => id !== crewId);
    this.profiles.put(p.uid, p);
    const crew = await this.crews.get(crewId);
    if (!crew) return;
    crew.members = crew.members.filter((m) => m.uid !== p.uid);
    this.crews.put(crewId, crew.members.length ? crew : null);
  }

  async crewFor(userId, crewId) {
    const uid = publicId(userId);
    const crew = await this.crews.get(crewId);
    if (!crew?.members.some((m) => m.uid === uid)) throw new AppError("NOT_FOUND", "You're not in that crew any more.");
    return crew;
  }

  /** Someone's profile, for a person who shares a crew with them. Nobody else can call them. */
  async crewmate(userId, uid) {
    const crews = await this.crewsOf(await this.hello(userId));
    if (!crews.some((c) => c.members.some((m) => m.uid === uid))) throw new AppError("NOT_FOUND", "You can only call in people from your crews.");
    return this.profiles.get(uid);
  }

  /** Push addresses for everyone in the crew but one. Empty when they were called a moment ago. */
  async call(crew, exceptUid, now = Date.now()) {
    if (now - crew.calledAt < limits.crewCallEveryMs) return [];
    crew.calledAt = now;
    this.crews.put(crew.id, crew);
    const others = await Promise.all(crew.members.filter((m) => m.uid !== exceptUid).map((m) => this.profiles.get(m.uid)));
    return others.filter((p) => p?.token);
  }

  /** The phone behind this address uninstalled the app. */
  async forgetToken(token, uid) {
    const p = await this.profiles.get(uid);
    if (p?.token !== token) return;
    p.token = null;
    this.profiles.put(uid, p);
  }
}

module.exports = { People, weekOf };
