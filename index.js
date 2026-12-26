const config = require("./src/config");
const { connectFirestore, messaging } = require("./src/firebase");
const { createPush } = require("./src/push");
const { createServer } = require("./src/server");

async function main() {
  if (config.forwardTo) {
    const { createRelay, relayKey } = require("./src/forward");
    createRelay(config.forwardTo, relayKey(config.relaySecret)).listen(config.port, () => console.log(`Passing everything on to ${config.forwardTo}`));
    return;
  }
  const db = config.persistence ? connectFirestore() : null;
  const { server, io, store, people, events } = createServer({ db, push: createPush(messaging()) });

  // Restore first, so nobody reconnects to "Party not found". Don't let a slow database block us.
  const restored = store.restore().catch((e) => console.error("restore failed:", e.message));
  await Promise.race([restored, new Promise((r) => setTimeout(r, 10000))]);
  io.resumeSchedules();
  store.start();
  setInterval(() => people.flush(), 5000).unref();
  setInterval(() => events.flush(), 10000).unref();
  events.forgetOld().catch((e) => console.error("forgetting old events failed:", e.message));
  server.listen(config.port, () => console.log(`Listening on ${config.port} with ${store.parties.size} parties`));

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 8000).unref();
    await Promise.all([store.stop(), people.flush(), events.flush()]); // save before clients drop
    await io.close();
    await events.flush(); // everyone who just dropped
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.on("unhandledRejection", (e) => console.error("unhandled rejection:", e));
}
main();
