const http = require("http");
const { createApp } = require("./http");
const { attachRealtime } = require("./realtime");
const { PartyStore } = require("./store");
const { createYouTube } = require("./youtube");
const { People } = require("./people");
const { createPush } = require("./push");
const { Events } = require("./events");

function createServer({ db = null, youtube = createYouTube(), push = createPush(null) } = {}) {
  const events = new Events(db);
  const store = new PartyStore(db ? db.collection("active_parties") : null, events);
  const people = new People(db);
  const server = http.createServer(createApp({ store, youtube, events }));
  const io = attachRealtime(server, store, { db, people, push, events });
  return { server, io, store, people, events };
}
module.exports = { createServer };
