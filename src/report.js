const top = (counts, n = 5) => [...counts].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} (${v})`).join(", ");
const count = (list, key) => list.reduce((m, e) => (e[key] == null ? m : m.set(e[key], (m.get(e[key]) || 0) + 1)), new Map());
const middle = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] || 0;
const minutes = (ms) => Math.round(ms / 6000) / 10;

/** The numbers worth knowing, from raw events and finished parties. */
function report(events, parties) {
  const of = (name) => events.filter((e) => e.name === name && !e.error);
  const people = (list) => new Set(list.map((e) => e.uid).filter(Boolean));
  const days = new Map();
  for (const e of events) if (e.uid) days.set(e.uid, (days.get(e.uid) || new Set()).add(new Date(e.at).toDateString()));
  const songs = of("song");
  const shared = parties.filter((p) => p.peopleCount > 1);
  return {
    "People": people(events).size,
    "People who came back another day": [...days.values()].filter((d) => d.size > 1).length,
    "Parties started": of("create_party").length,
    "Parties finished": parties.length,
    "Parties with 2 or more people": shared.length,
    "Typical party, minutes": minutes(middle(shared.map((p) => p.lengthMs))),
    "Typical stay, minutes": minutes(middle(of("left").map((e) => e.stayedMs))),
    "Most people in one party": Math.max(0, ...parties.map((p) => p.peopleCount)),
    "Songs played": songs.length,
    "Hours of music, all listeners": Math.round(songs.reduce((n, s) => n + s.playedMs * Math.max(1, s.listeners), 0) / 360000) / 10,
    "Songs skipped or voted off": songs.filter((s) => ["skipped", "voted_off"].includes(s.how)).length,
    "Top videos": top(count(songs, "video")),
    "Stickers": of("send_reaction").length,
    "Top stickers": top(count(of("send_reaction"), "emoji")),
    "Chat messages": of("send_message").length,
    "Invite links opened": of("link_opened").length,
    "Joined from someone's link": of("join_party").filter((e) => e.from).length,
    "Crewmates called in": of("invite").length,
    "DJ lights turned on": of("update_settings").filter((e) => e.lights).length,
    "Apps": top(count(of("hello"), "client")),
    "Visitors came from": top(count(of("app_visit").map((e) => ({ from: e.source || e.from || "direct" })), "from")),
    "Errors": top(count(events, "error")),
  };
}
module.exports = { report };
