const http = require("http");
const { createApp } = require("./http");
const { attachRealtime } = require("./realtime");
const { PartyStore } = require("./store");
const { createYouTube } = require("./youtube");

function createServer({ db = null, youtube = createYouTube() } = {}) {
  const store = new PartyStore(db ? db.collection("active_parties") : null);
  const server = http.createServer(createApp({ store, youtube }));
  const io = attachRealtime(server, store, { db });
  return { server, io, store };
}
module.exports = { createServer };
