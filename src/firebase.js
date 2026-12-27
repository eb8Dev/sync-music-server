const fs = require("fs");
const path = require("path");
const admin = require("firebase-admin");

/** Returns Firestore, or null when no credentials are set (parties then live in memory only). */
function connectFirestore() {
  const keyFile = path.join(__dirname, "..", "serviceAccountKey.json");
  try {
    const json = process.env.FIREBASE_SERVICE_ACCOUNT || (fs.existsSync(keyFile) && fs.readFileSync(keyFile, "utf8"));
    if (json) admin.initializeApp({ credential: admin.credential.cert(JSON.parse(json)) });
    else if (process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.K_SERVICE) admin.initializeApp();
    else {
      console.warn("No Firebase credentials: parties are lost on restart and support tickets are off.");
      return null;
    }
    return admin.firestore();
  } catch (e) {
    console.error("Firebase failed to start, running in memory only:", e.message);
    return null;
  }
}

const messaging = () => (admin.apps.length ? admin.messaging() : null);

/** Checks a sign-in token from the dashboard. */
const verifySignIn = (token) => (admin.apps.length ? admin.auth().verifyIdToken(token) : Promise.reject(new Error("Firebase is off")));

module.exports = { connectFirestore, messaging, verifySignIn };
