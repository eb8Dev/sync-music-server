const config = require("./src/config");
const { connectFirestore } = require("./src/firebase");
const { createServer } = require("./src/server");

async function main() {
  const { server, io, store } = createServer({ db: config.persistence ? connectFirestore() : null });

  // Restore first, so nobody reconnects to "Party not found". Don't let a slow database block us.
  const restored = store.restore().catch((e) => console.error("restore failed:", e.message));
  await Promise.race([restored, new Promise((r) => setTimeout(r, 10000))]);
  store.start();
  server.listen(config.port, () => console.log(`Listening on ${config.port} with ${store.parties.size} parties`));

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 8000).unref();
    await store.stop(); // save before clients drop
    await io.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.on("unhandledRejection", (e) => console.error("unhandled rejection:", e));
}
main();
