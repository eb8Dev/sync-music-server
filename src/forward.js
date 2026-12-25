const crypto = require("crypto");
const http = require("http");
const https = require("https");

/**
 * The server moved. Older apps and links still come to the first address, which passes everything
 * on to the new one, so everybody ends up in the same place.
 *
 * Both sides know the same secret, so the new server can believe the relay about who is calling.
 */
const relayKey = (secret) => (secret ? crypto.createHash("sha256").update(`relay:${secret}`).digest("hex") : null);

function createRelay(target, key) {
  const to = new URL(target);
  const client = to.protocol === "https:" ? https : http;
  const agent = new client.Agent({ keepAlive: true, maxSockets: 500 });
  const options = (req) => ({
    hostname: to.hostname,
    port: to.port || undefined,
    method: req.method,
    path: req.url,
    headers: {
      ...req.headers,
      host: to.host,
      // Render sits behind Cloudflare, which says who the caller really is and ignores what they claim.
      "x-relay-client": String(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.socket.remoteAddress).split(",").pop().trim(),
      ...(key && { "x-relay-key": key }),
    },
  });

  const server = http.createServer((req, res) => {
    const up = client.request({ ...options(req), agent }, (reply) => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    up.on("error", (e) => {
      console.error("relay failed:", e.message);
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end('{"code":"INTERNAL","message":"The party server is waking up. Try again."}');
    });
    res.on("close", () => up.destroy());
    req.pipe(up);
  });

  server.on("upgrade", (req, socket, head) => {
    const up = client.request(options(req));
    const close = () => (up.destroy(), socket.destroy());
    socket.on("error", close);
    up.on("error", close);
    up.on("response", close); // it refused to upgrade
    up.on("upgrade", (reply, far, farHead) => {
      const lines = Object.entries(reply.headers).map(([k, v]) => `${k}: ${v}`);
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join("\r\n")}\r\n\r\n`);
      if (farHead.length) socket.write(farHead);
      if (head.length) far.write(head);
      far.setNoDelay(true);
      socket.setNoDelay(true);
      far.pipe(socket).pipe(far);
      far.on("error", close);
      far.on("close", () => socket.destroy());
      socket.on("close", () => far.destroy());
    });
    up.end();
  });
  return server;
}

module.exports = { createRelay, relayKey };
