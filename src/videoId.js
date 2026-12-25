const ID = /^[A-Za-z0-9_-]{11}$/;
const HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"]);

/** Returns the 11-character id from a YouTube link or a bare id, else null. */
function parseVideoId(input) {
  if (typeof input !== "string") return null;
  const value = input.trim();
  if (ID.test(value)) return value;
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    return null;
  }
  if (!HOSTS.has(url.hostname.toLowerCase())) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  const id =
    url.hostname.toLowerCase() === "youtu.be"
      ? parts[0]
      : url.searchParams.get("v") || (["shorts", "embed", "live", "v"].includes(parts[0]) ? parts[1] : null);
  return ID.test(id || "") ? id : null;
}
module.exports = { parseVideoId };
