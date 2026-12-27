const http = require("http");
const { createApp } = require("./http");
const { attachRealtime } = require("./realtime");
const { PartyStore } = require("./store");
const { createYouTube } = require("./youtube");
const { People } = require("./people");
const { createPush } = require("./push");
const { Events } = require("./events");
const { createStats } = require("./stats");
const { verifySignIn } = require("./firebase");
const config = require("./config");

function createServer({ db = null, youtube = createYouTube(), push = createPush(null), verify = verifySignIn, admins = config.adminEmails } = {}) {
  const events = new Events(db);
  const store = new PartyStore(db ? db.collection("active_parties") : null, events);
  const people = new People(db);
  const server = http.createServer(createApp({ store, youtube, events, stats: createStats({ db, store, youtube, events, verify, admins }) }));
  const io = attachRealtime(server, store, { db, people, push, events });
  return { server, io, store, people, events };
}
module.exports = { createServer };
