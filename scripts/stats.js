// What people did lately:  node scripts/stats.js [days]
// Needs FIREBASE_SERVICE_ACCOUNT or serviceAccountKey.json, or `gcloud auth application-default login`
// with GOOGLE_CLOUD_PROJECT=sync-music-9f1f3 and GOOGLE_APPLICATION_CREDENTIALS set.
const { connectFirestore } = require("../src/firebase");
const { report } = require("../src/report");

(async () => {
  const db = connectFirestore();
  if (!db) process.exit(1);
  const days = Number(process.argv[2]) || 7;
  const from = Date.now() - days * 86400000;
  const [events, parties] = await Promise.all([
    db.collection("events").where("at", ">=", from).get(),
    db.collection("party_history").where("endedAt", ">=", from).get(),
  ]);
  console.log(`\nLast ${days} days`);
  console.table(report(events.docs.flatMap((d) => d.data().list), parties.docs.map((d) => d.data())));
  process.exit(0);
})();
