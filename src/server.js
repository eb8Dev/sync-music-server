const http = require("http");
const { createApp } = require("./http");
const { attachRealtime } = require("./realtime");
const { PartyStore } = require("./store");
const { createYouTube } = require("./youtube");
const { People } = require("./people");
const { createPush } = require("./push");

function createServer({ db = null, youtube = createYouTube(), push = createPush(null) } = {}) {
  const store = new PartyStore(db ? db.collection("active_parties") : null);
  const people = new People(db);
  const server = http.createServer(createApp({ store, youtube }));
  const io = attachRealtime(server, store, { db, people, push });
  return { server, io, store, people };
}
module.exports = { createServer };
