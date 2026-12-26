# Sync Music server

Express and Socket.IO. Keeps every phone and browser in a party on the same second.

    npm install
    npm run dev     # http://localhost:3000
    npm test

It runs on Azure Container Apps as `sync-music-api` in `rg-reverse-ludo-prod`, always exactly one copy, because live parties are kept in memory. To deploy:

    az acr build -r reverseludoacr -t sync-music-server:<n> .
    az containerapp update -g rg-reverse-ludo-prod -n sync-music-api --image reverseludoacr.azurecr.io/sync-music-server:<n>

The first address, `sync-music-server.onrender.com`, still deploys from `main` and only passes everything on (`src/forward.js`), for apps and links that know nothing else. To run the server itself there again, set `FORWARD_TO` to nothing on Render.

Copy `.env.example` for the settings. Without Firebase credentials, parties live in memory only.

| File | What it does |
|---|---|
| `src/party.js` | All party rules: queue order, playback clock, votes, mystery mode, recap. No I/O. |
| `src/realtime.js` | Socket commands, permissions, rate limits, state broadcasts. The protocol is described at the top. |
| `src/forward.js` | The relay on the old address. |
| `src/http.js` | Invite pages, party previews, YouTube search and lookup. |
| `src/people.js` | Between parties: crews, weekly streaks, friends brought. Saved under public ids. |
| `src/events.js` | What happens, for our statistics: `events` in batches and one line per finished party in `party_history`. Read it with `node scripts/stats.js 7`. |
| `src/push.js` | Notifications, for people who closed the app during a party, for crews, and for one person called in by a crewmate. |
| `src/store.js` | Live parties, saved to Firestore in batches. |

The February 2026 Android app speaks an older protocol. `test/server.test.js` covers it; keep that test green until those installs are gone.
