// Connection-fault bench: real Home Assistant (:8123) behind the fault proxy, real Chromium on the panel.
// usage: node bench.mjs <scenario> [portBase]  (see README.md): a status line every 5 s and screenshots at each step.
import { spawn } from "node:child_process";
import { chromium } from "playwright";
import fs from "node:fs";
import os from "node:os";

const [,, name, base = "20000"] = process.argv;
const PORT = Number(base), CTL = PORT + 1;
// BENCH_HOST=name: the screen reaches Home Assistant by a hostname (a line in /etc/hosts this bench adds and
// removes, which needs root): "dns-down" steps then stand for the house's DNS (Pi-hole) being dead. Open
// connections survive that, as in real life; only new ones fail to resolve. Without it the screen uses the IP.
const HOST = process.env.BENCH_HOST ? `${process.env.BENCH_HOST}-${PORT}.bench` : "127.0.0.1";
// The name must resolve to a non-loopback address of this machine (Home Assistant's auth refuses a client id
// whose name resolves to loopback): the first one found, or BENCH_HOST_IP.
const HOST_IP = process.env.BENCH_HOST_IP || Object.values(os.networkInterfaces()).flat().find((a) => a.family === "IPv4" && !a.internal)?.address || "127.0.0.1";
const HERE = new URL(".", import.meta.url).pathname;
const OUT = `${process.env.BENCH_OUT || `${HERE}out`}/${name}`;
fs.mkdirSync(OUT, { recursive: true });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const stamp = () => `${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s`;
const say = (...a) => { const l = `${stamp()} ${a.join(" ")}`; console.log(l); fs.appendFileSync(`${OUT}/log.txt`, l + "\n"); };
const dns = (up) => { // (a lock file: several benches may edit /etc/hosts at once)
  const lock = "/tmp/connbench-hosts.lock"; const t = Date.now();
  for (;;) { try { fs.writeFileSync(lock, String(process.pid), { flag: "wx" }); break; } catch (e) { if (Date.now() - t > 5000) { try { fs.unlinkSync(lock); } catch (e2) { /* gone */ } } } }
  try {
    const hosts = fs.readFileSync("/etc/hosts", "utf8").split("\n").filter((l) => !l.endsWith(` ${HOST}`));
    if (up) hosts.push(`${HOST_IP} ${HOST}`);
    fs.writeFileSync("/etc/hosts", hosts.join("\n").replace(/\n*$/, "\n"));
  } finally { try { fs.unlinkSync(lock); } catch (e) { /* gone */ } }
};
const ctl = async (m) => {
  if (m === "dns-down" || m === "dns-up") { if (HOST === "127.0.0.1") { say(`>>> ${m} ignored: the screen uses the IP (set BENCH_HOST)`); return; } dns(m === "dns-up"); say(`>>> DNS: ${m === "dns-up" ? "answers again" : "dead (Pi-hole down)"}`); return; }
  await fetch(`http://127.0.0.1:${CTL}/${m}`); say(`>>> network: ${m}`);
};
process.on("exit", () => { if (HOST !== "127.0.0.1") dns(false); });
if (HOST !== "127.0.0.1") dns(true);

// Scenarios: [mode, seconds] steps; "tap-reload" taps the banner's Reload; "ha-reload" presses the kiosk's F5.
const S = {
  // HA restarts (connections refused for ~40 s, then back)
  "ha-restart": [["refuse", 40], ["pass", 60]],
  // HA (or the whole network) down for 7 minutes: the watchdog must not reload while HEAD fails; recovery after
  "ha-down-7min": [["refuse", 420], ["pass", 90]],
  // the kiosk's Wi-Fi dies silently: packets vanish, no FIN/RST (half-open sockets); back after 6 min
  "wifi-halfopen-6min": [["halfopen", 360], ["pass", 120]],
  // new connections hang (black hole) rather than being refused, then HA goes down hard, then back
  "blackhole-then-refuse": [["blackhole", 150], ["refuse", 120], ["pass", 90]],
  // flapping: six short outages, then a long half-open one
  "flap": [["refuse", 20], ["pass", 25], ["refuse", 20], ["pass", 25], ["refuse", 20], ["pass", 25], ["halfopen", 90], ["pass", 90]],
  // the banner's Reload button pressed under each kind of outage
  "reload-refused": [["refuse", 15], "tap-reload", ["refuse", 60], ["pass", 60]],
  "reload-blackhole": [["blackhole", 75], "tap-reload", ["blackhole", 120], ["pass", 90]],
  "reload-halfopen": [["halfopen", 75], "tap-reload", ["halfopen", 120], ["pass", 90]],
  // the Reload button pressed while Home Assistant answers (the socket alone is stuck)
  "reload-while-up": [["refuse", 15], ["pass", 2], "tap-reload", ["pass", 30]],
  // outage from the very first load (kiosk boots before HA is up)
  "boot-before-ha": ["pre-refuse", ["refuse", 60], ["pass", 90]],
  // the house DNS (Pi-hole) dies for a while; Home Assistant restarts meanwhile (new connections need a lookup);
  // the network is back long before DNS is. Run with BENCH_HOST=ha (screen uses a name) and without (the IP).
  "pihole-down": [["dns-down", 90], ["refuse", 30], ["pass", 120], ["dns-up", 60]],
  // DNS dies at the same time as the network (the tower rebooting: Pi-hole, Tailscale and HA all on it)
  "tower-reboot": [["dns-down", 0], ["refuse", 120], ["dns-up", 0], ["pass", 90]],
  // the tower's LAN side blocked (a firewall or Tailscale netfilter change) while HA stays up for Tailscale
  // peers: from the screen that is a black hole, then back
  "tower-lan-blocked": [["blackhole", 240], ["pass", 120]],
};
const steps = S[name]; if (!steps) { console.error("scenarios: " + Object.keys(S).join(" ")); process.exit(2); }

const proxy = spawn("node", [`${HERE}proxy.mjs`, String(PORT), String(CTL)], { stdio: ["ignore", fs.openSync(`${OUT}/proxy.txt`, "w"), "inherit"] });
await wait(500);
if (steps[0] === "pre-refuse") { await ctl("refuse"); steps.shift(); }

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ["--no-sandbox", "--proxy-server=direct://", "--proxy-bypass-list=*"] }); // (never a system proxy: the bench's names must reach the fault proxy directly)
const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true });
const page = await context.newPage();
let loads = 0, navs = 0; const errs = [];
page.on("load", () => { loads++; say(`[page load #${loads}] ${page.url()}`); });
page.on("framenavigated", (f) => { if (f === page.mainFrame()) { navs++; say(`[navigated] ${f.url()}`); } });
page.on("console", (m) => { if (m.type() === "error" || /Websocket died|reconnect/i.test(m.text())) say(`[console.${m.type()}] ${m.text().slice(0, 160)}`); });
page.on("pageerror", (e) => { errs.push(String(e)); say(`[pageerror] ${String(e).slice(0, 200)}`); });
const cdp = await context.newCDPSession(page);
const tap = async (x, y) => { await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] }); await wait(60); await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); };

say(`open http://${HOST}:${PORT}/skylight`);
try { await page.goto(`http://${HOST}:${PORT}/skylight`, { waitUntil: "commit", timeout: 30000 }); } catch (e) { say(`goto: ${String(e).split("\n")[0]}`); }

let diagSeen = 0;
async function status(tag = "") {
  let st;
  try {
    st = await Promise.race([new Promise((_, rej) => setTimeout(() => rej(new Error("evaluate hung 10 s (a navigation is pending?)")), 10000)), page.evaluate(() => {
      const ha = document.querySelector("home-assistant");
      const el = document.querySelector("home-assistant")?.shadowRoot?.querySelector("home-assistant-main")?.shadowRoot?.querySelector("skylight-panel") || document.querySelector("skylight-panel");
      const deep = (n) => n?.shadowRoot || n;
      const haText = (deep(ha)?.querySelector("notification-manager") ? deep(deep(ha).querySelector("notification-manager")).textContent : "").replace(/\s+/g, " ").trim().slice(0, 80);
      const init = document.querySelector("ha-init-page") || deep(ha)?.querySelector("ha-init-page");
      const initText = init ? (init.shadowRoot || init).textContent.replace(/\s+/g, " ").trim().slice(0, 100) : "";
      const diag = JSON.parse(localStorage.getItem("skylight.diag.cur") || "null");
      return {
        panel: !!el, connected: el?._hass?.connection?.connected ?? ha?.hass?.connected ?? null, socketState: el?._hass?.connection?.socket?.readyState,
        lostFor: el?._lostAt ? Math.round((Date.now() - el._lostAt) / 1000) : null,
        banner: el?.shadowRoot?.querySelector(".connbar")?.textContent?.replace(/\s+/g, " ").trim().slice(0, 90) || "",
        haToast: haText, init: initText, online: navigator.onLine, title: document.title, bodyLen: document.body?.innerText?.length || 0,
        diag: diag ? diag.log.map((e) => `${new Date(e.t).toISOString().slice(11, 19)} ${e.type}${e.detail ? " " + e.detail : ""}${e.n ? " ×" + e.n : ""}`) : [],
      };
    })]);
  } catch (e) { say(`${tag} [page not scriptable: ${String(e).split("\n")[0].slice(0, 120)}] url=${page.url()}`); return null; }
  const fresh = st.diag.slice(diagSeen); diagSeen = st.diag.length;
  say(`${tag} panel=${st.panel} conn=${st.connected} ws=${st.socketState} lost=${st.lostFor ?? "-"} online=${st.online} banner="${st.banner}" ha="${st.haToast}" init="${st.init}" ${fresh.length ? "diag: " + fresh.join(" | ") : ""}`);
  return st;
}
async function shot(n) { try { await page.screenshot({ path: `${OUT}/${n}.png` }); } catch (e) { say(`shot failed: ${String(e).split("\n")[0]}`); } }

// wait for the panel (up to 60 s) unless the network is down from the start
for (let i = 0; i < 12; i++) { const st = await status("start"); if (st?.panel && st.connected) break; await wait(5000); }
await shot("00-start");
let n = 0;
for (const step of steps) {
  n++;
  if (step === "tap-reload") {
    const c = await page.evaluate(() => { const el = document.querySelector("home-assistant")?.shadowRoot?.querySelector("home-assistant-main")?.shadowRoot?.querySelector("skylight-panel"); const b = el?.shadowRoot?.querySelector('[data-action="reload-page"]'); if (!b) return null; const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }).catch(() => null);
    if (!c) { say("tap-reload: no Reload button on screen"); continue; }
    say(`>>> tap Reload @${c.map(Math.round)}`); await tap(c[0], c[1]);
    for (let k = 0; k < 6; k++) { await wait(2500); await status(`after-tap+${(k + 1) * 2.5}s`); }
    await shot(`${String(n).padStart(2, "0")}-after-reload-tap`);
    continue;
  }
  const [mode, secs] = step;
  await ctl(mode);
  if (!secs) continue;
  const end = Date.now() + secs * 1000;
  let k = 0;
  while (Date.now() < end) { await wait(Math.min(5000, end - Date.now())); await status(`${mode}+${Math.round((secs * 1000 - (end - Date.now())) / 1000)}s`); if (++k === 3) await shot(`${String(n).padStart(2, "0")}-${mode}-early`); }
  await shot(`${String(n).padStart(2, "0")}-${mode}-end`);
}
const fin = await status("final");
say(`DONE loads=${loads} navs=${navs} pageerrors=${errs.length} recovered=${fin ? fin.panel && fin.connected && !fin.banner : "unknown"}`);
await browser.close(); proxy.kill();
