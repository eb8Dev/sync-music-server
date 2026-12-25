# Sync Music server

Express and Socket.IO. Keeps every phone and browser in a party on the same second.

    npm install
    npm run dev     # http://localhost:3000
    npm test

Copy `.env.example` for the settings. Without Firebase credentials, parties live in memory only.

| File | What it does |
|---|---|
| `src/party.js` | All party rules: queue order, playback clock, votes, mystery mode, recap. No I/O. |
| `src/realtime.js` | Socket commands, permissions, rate limits, state broadcasts. The protocol is described at the top. |
| `src/http.js` | Invite pages, party previews, YouTube search and lookup. |
| `src/people.js` | Between parties: crews, weekly streaks, friends brought. Saved under public ids. |
| `src/push.js` | Notifications, for people who closed the app during a party and for crews. |
| `src/store.js` | Live parties, saved to Firestore in batches. |

The February 2026 Android app speaks an older protocol. `test/server.test.js` covers it; keep that test green until those installs are gone.
