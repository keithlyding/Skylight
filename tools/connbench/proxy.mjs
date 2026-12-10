// TCP proxy in front of Home Assistant with fault injection, controlled over a tiny HTTP port.
// modes: pass | refuse (connections rejected at once; existing ones closed) | blackhole (connections accepted,
// nothing ever answered; existing ones frozen) | halfopen (existing connections frozen silently, new ones
// blackholed: the dead-Wi-Fi / dead-NAT case where nobody sends a FIN or RST)
import net from "node:net";
import http from "node:http";
const [,, listenPort, ctlPort, target = "8123"] = process.argv;
let mode = "pass";
const conns = new Set();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const server = net.createServer((client) => {
  if (mode === "refuse") { client.destroy(); return; }
  const c = { client, up: null, frozen: false };
  conns.add(c);
  client.on("close", () => { conns.delete(c); c.up?.destroy(); });
  client.on("error", () => {});
  if (mode === "blackhole" || mode === "halfopen") { c.frozen = true; client.pause(); return; } // accepted, never answered
  c.up = net.connect(Number(target), "127.0.0.1");
  c.up.on("error", () => client.destroy());
  c.up.on("close", () => { if (!c.frozen) client.destroy(); });
  c.up.on("data", (d) => { if (!c.frozen) client.write(d); });
  client.on("data", (d) => { if (!c.frozen) c.up.write(d); });
});
server.listen(Number(listenPort), "0.0.0.0", () => log(`proxy :${listenPort} -> :${target}`)); // (all interfaces: a hostname that stands for the screen's route must not resolve to loopback, which Home Assistant's auth refuses)
http.createServer((req, res) => {
  const m = req.url.slice(1);
  if (m === "status") { res.end(JSON.stringify({ mode, conns: conns.size })); return; }
  if (!["pass", "refuse", "blackhole", "halfopen"].includes(m)) { res.statusCode = 404; res.end("?"); return; }
  mode = m;
  if (m === "refuse") for (const c of conns) c.client.destroy();
  if (m === "blackhole" || m === "halfopen") for (const c of conns) { c.frozen = true; c.client.pause(); c.up?.pause(); }
  if (m === "pass") for (const c of conns) if (c.frozen) c.client.destroy(); // frozen sockets stay dead (as a real outage's would until the kernel gives up); fresh ones work
  log(`mode -> ${m} (${conns.size} conns)`);
  res.end(mode);
}).listen(Number(ctlPort), "127.0.0.1", () => log(`control :${ctlPort}`));
