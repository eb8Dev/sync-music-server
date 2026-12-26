const { Party, newCode } = require("./party");
const { AppError } = require("./errors");
const { limits } = require("./config");

const FLUSH_MS = 5000;

/** Live parties in memory, written to Firestore in batches rather than on every tap. */
class PartyStore {
  constructor(collection = null, events = null) {
    this.events = events;
    this.collection = collection;
    this.parties = new Map();
    this.dirty = new Set();
  }

  get(id) {
    return this.parties.get(id) || null;
  }

  create(input) {
    if (this.parties.size >= limits.maxParties) throw new AppError("BUSY", "We're at capacity. Try again in a bit.");
    const mine = [...this.parties.values()].filter((p) => p.hostUserId === input.hostUserId);
    if (mine.length >= limits.maxPartiesPerUser) {
      const idle = mine.filter((p) => p.members.size === 0).sort((a, b) => a.lastActiveAt - b.lastActiveAt)[0];
      if (!idle) throw new AppError("TOO_MANY", "End one of your other parties first.");
      this.remove(idle.id, "replaced");
    }
    let id;
    do id = newCode(); while (this.parties.has(id));
    const party = new Party({ ...input, id });
    this.parties.set(id, party);
    this.touch(party);
    return party;
  }

  touch(party) {
    party.lastActiveAt = Date.now();
    this.dirty.add(party.id);
  }

  remove(id, how = "ended") {
    const party = this.parties.get(id);
    if (party) this.events?.partyOver(party, how);
    this.parties.delete(id);
    this.dirty.delete(id);
    this.collection?.doc(id).delete().catch((e) => console.error(`delete ${id} failed: ${e.message}`));
  }

  async flush() {
    if (!this.collection) return this.dirty.clear();
    const ids = [...this.dirty];
    this.dirty.clear();
    await Promise.all(
      ids.map(async (id) => {
        const party = this.parties.get(id);
        if (!party) return;
        try {
          // The JSON round trip drops undefined values, which Firestore rejects.
          await this.collection.doc(id).set(JSON.parse(JSON.stringify(party)));
          // The party may have ended while we were writing.
          if (!this.parties.has(id)) await this.collection.doc(id).delete();
        } catch (e) {
          console.error(`save ${id} failed: ${e.message}`);
          if (this.parties.has(id)) this.dirty.add(id);
        }
      })
    );
  }

  async restore() {
    if (!this.collection) return 0;
    const snapshot = await this.collection.get();
    snapshot.forEach((doc) => {
      const data = doc.data();
      if (Date.now() - Math.max(data.lastActiveAt || 0, data.startsAt || 0) > limits.partyIdleMs) {
        this.events?.partyOver(Party.restore(data), "idle");
        return void doc.ref.delete().catch(() => {});
      }
      if (!this.parties.has(data.id)) this.parties.set(data.id, Party.restore(data));
    });
    return this.parties.size;
  }

  publicList() {
    return [...this.parties.values()]
      .filter((p) => p.isPublic && p.members.size > 0)
      .sort((a, b) => b.members.size - a.members.size)
      .slice(0, 50)
      .map((p) => this.preview(p));
  }

  preview(party) {
    return {
      id: party.id,
      name: party.name,
      mode: party.mode,
      themeIndex: party.themeIndex,
      memberCount: party.members.size,
      avatars: [...party.members.values()].slice(0, 4).map((m) => m.avatar),
      isPlaying: party.isPlaying,
      nowPlaying: party.current?.title || "Nothing playing",
      videoId: party.current?.videoId || null,
    };
  }

  start() {
    this.timer = setInterval(() => this.flush(), FLUSH_MS);
    this.timer.unref();
  }
  async stop() {
    clearInterval(this.timer);
    await this.flush();
  }
}

module.exports = { PartyStore };
