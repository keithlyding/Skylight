// End-to-end tests: the real skylight-panel.js in Chromium against a fake Home Assistant (fake_ha.html).
//
//   npm install --no-save playwright   (once)
//   node tests/e2e/run.mjs             (all scenarios)   node tests/e2e/run.mjs pin lists   (some)
//
// Uses Playwright's Chromium, or the browser at $CHROMIUM_PATH. Exits non-zero if any scenario fails.
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { fuzz } from "./fuzz.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND = path.resolve(HERE, "../../custom_components/skylight/frontend");

function serve() {
  const srv = http.createServer((req, res) => {
    const url = req.url.split("?")[0].replace(/^\/skylight_static\//, "/"); // (the panel's files, as Home Assistant serves them)
    const file = url === "/" ? path.join(HERE, "fake_ha.html") : url.startsWith("/e2e/") ? path.join(HERE, path.basename(url)) : path.join(FRONTEND, path.normalize(url).replace(/^(\.\.[/\\])+/, ""));
    if (!file.startsWith(HERE) && !file.startsWith(FRONTEND)) { res.writeHead(403); return res.end(); }
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": /\.m?js$/.test(file) ? "text/javascript" : /\.png$/.test(file) ? "image/png" : "text/html" });
    res.end(fs.readFileSync(file));
  });
  return new Promise((ok) => srv.listen(0, () => ok(srv)));
}

class Fail extends Error {}
const check = (cond, msg) => { if (!cond) throw new Fail(msg); };
const eq = (got, want, msg) => check(JSON.stringify(got) === JSON.stringify(want), `${msg}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

// Open the panel. `at` fixes the clock; `setup` runs in the page before the first render settles.
async function open(browser, base, { width = 1300, height = 912, at = null, setup = null, ctx = {} } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, acceptDownloads: true, ...ctx });
  // The radar map's sites (Windy, RainViewer) answer with a stand-in page: the tests mustn't depend on a live third
  // party, which CI could reach and this sandbox couldn't (and whose own errors CI counted as the panel's).
  await context.route(/^https:\/\/(embed\.windy\.com|www\.rainviewer\.com)\//, (r) => r.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>radar</title><p>radar map</p>" }));
  await context.addInitScript(() => { try { if (!localStorage.getItem("skylight.setupTab")) localStorage.setItem("skylight.setupTab", "all"); if (!localStorage.getItem("skylight.dailyReload")) localStorage.setItem("skylight.dailyReload", "0"); } catch (e) { /* storage off */ } }); // scenarios see every Setup card; no 4:30 AM reload mid-test
  const page = await context.newPage();
  page.errors = [];
  page._clockInstalled = !!at;
  page.on("pageerror", (e) => { page.errors.push(e.message); if ((process.env.E2E_STACKS || process.env.CI) && page.errors.length === 1) console.log(`      first page error: ${String(e.stack || e.message).split("\n").slice(0, 4).join(" | ")}`); }); // E2E_STACKS=1 (or CI) prints the first error's stack
  if (at) await page.clock.install({ time: new Date(at) });
  await page.goto(base);
  await (at ? page.clock.runFor(1500) : page.waitForTimeout(1200));
  await page.evaluate(() => { el.ui.alertPop = null; el.render(); });
  if (setup) { await page.evaluate(setup); await wait(page, 300); }
  page.S = (sel) => page.locator("skylight-panel").locator(sel);
  page.tab = async (t) => { await page.S(`.tab[data-tab="${t}"]`).click(); await wait(page, 300); };
  return page;
}
const wait = (page, ms) => (page._clockInstalled ? page.clock.runFor(ms) : page.waitForTimeout(ms));
const text = async (loc) => (await loc.allTextContents()).map((t) => t.replace(/\s+/g, " ").trim());

const SCENARIOS = {
  async smoke(browser, base) {
    for (const [w, h] of [[1300, 912], [390, 760]]) {
      const p = await open(browser, base, { width: w, height: h, ctx: w < 600 ? { isMobile: true, hasTouch: true } : {} });
      for (const t of ["home", "weather", "calendar", "chores", "meals", "lists", "settings", "team"]) {
        await p.evaluate((t) => { el.ui.tab = t; el.render(); }, t);
        await p.waitForTimeout(250);
        const over = await p.evaluate(() => document.documentElement.scrollWidth);
        check(over <= w, `${t} at ${w}px scrolls sideways (${over}px)`);
      }
      eq(p.errors, [], `page errors at ${w}px`);
      await p.context().close();
    }
  },

  async orientation(browser, base) {
    // Phones upright and on their side, an iPad upright: every menu button on screen, nothing scrolls sideways,
    // and Skylight fills the panel area Home Assistant gives it (not the whole screen).
    for (const [name, w, h, side] of [["portrait", 390, 844, false], ["landscape", 844, 390, true], ["ipad", 820, 1180, false]]) {
      const p = await open(browser, base, { width: w, height: h, ctx: { isMobile: true, hasTouch: true } });
      await p.evaluate(() => { el.panel = {}; el.render(); }); // like HA: a container without a fixed height
      for (const t of ["home", "calendar", "meals", "lists", "settings"]) {
        await p.evaluate((t) => { el.ui.tab = t; el.render(); }, t); await p.waitForTimeout(150);
        const m = await p.evaluate(() => {
          const tabs = [...el.shadowRoot.querySelectorAll(".rail .tab")].map((t) => t.getBoundingClientRect());
          const rail = el.shadowRoot.querySelector(".rail").getBoundingClientRect();
          return { vis: tabs.filter((b) => b.top >= 0 && b.bottom <= innerHeight + 1 && b.left >= 0 && b.right <= innerWidth + 1).length, n: tabs.length,
            sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, railLeft: rail.left, railWide: rail.width > innerWidth / 2 };
        });
        eq(m.vis, m.n, `${name}/${t}: all menu buttons visible`);
        check(m.sw <= w && m.sh <= h, `${name}/${t}: page overflows (${m.sw}x${m.sh})`);
        eq(!m.railWide, side || w > 900, `${name}/${t}: side menu vs bottom bar`);
      }
      if (name !== "ipad") eq(await p.evaluate(() => el.calView), "3day", `${name}: calendar limited to 3 days`);
      eq(p.errors, [], `${name}: page errors`);
      await p.context().close();
    }
  },

  async phonebar(browser, base) {
    // Regression (v1.36.2): in the HA iPhone app the panel can start below the top of the screen;
    // the bottom bar must still be fully on screen (it used to be pushed off by a 100dvh-tall app).
    const p = await open(browser, base, { width: 390, height: 844, ctx: { isMobile: true, hasTouch: true } });
    await p.evaluate(() => { document.body.style.margin = "0"; document.body.style.paddingTop = "60px"; el.panel = {}; window.dispatchEvent(new Event("resize")); });
    await p.waitForTimeout(400);
    const m = await p.evaluate(() => {
      const tabs = [...el.shadowRoot.querySelectorAll(".rail .tab")].map((t) => t.getBoundingClientRect());
      return { bottom: Math.max(...tabs.map((b) => b.bottom)), h: innerHeight, n: tabs.length };
    });
    check(m.n > 0 && m.bottom <= m.h + 1, `bottom bar on screen (${m.bottom} > ${m.h})`);
    // "Setup" fits on a phone, also with the PIN lock badge
    const label = () => p.evaluate(() => { const s = el.shadowRoot.querySelector('.tab[data-tab="settings"] span'); return [s.textContent.trim(), s.scrollWidth <= s.clientWidth + 1]; });
    eq(await label(), ["Setup", true], "settings label on phone");
    await p.evaluate(() => { el.data.security = { ...(el.data.security || {}), pin_set: true }; el.render(); }); await p.waitForTimeout(200);
    const [txt, fits] = await label();
    check(txt.startsWith("Setup") && fits, `label with lock fits (${txt})`);
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async nosideways(browser, base) {
    // On a phone nothing may stick out past the right edge, except inside strips made to scroll sideways
    // (the 24-hour forecast, the member chips, ...). Checks every tab and the main dialogs at 360 px wide.
    const w = 360;
    const p = await open(browser, base, { width: w, height: 780, ctx: { isMobile: true, hasTouch: true } });
    const wide = () => p.evaluate((w) => {
      const scroller = (e) => { for (let x = e.parentElement; x; x = x.parentElement) { if (/(auto|scroll)/.test(getComputedStyle(x).overflowX) && x.clientWidth < w - 2) return true; } return false; };
      return [...el.shadowRoot.querySelectorAll(".app *, #dialog *")].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && (b.right > w + 1 || b.left < -1) && !scroller(e) && !e.closest(".festive"); }) // (the garland corners hang past the edge on purpose, clipped)
        .slice(0, 3).map((e) => `${e.tagName.toLowerCase()}.${[...e.classList].join(".")} "${(e.textContent || "").trim().slice(0, 30)}"`);
    }, w);
    for (const t of ["home", "weather", "calendar", "chores", "meals", "lists", "settings"]) {
      await p.evaluate((t) => { el.ui.tab = t; el.render(); }, t); await p.waitForTimeout(500);
      eq(await wide(), [], `${t}: nothing sticks out sideways`);
    }
    const dialogs = { event: () => el.openEventDialog(null, "2026-10-05"), member: () => el.openMemberDialog(el.members[0]),
      chore: () => el.openChoreDialog(null), occasion: () => el.openOccasionDialog(), list: () => el.openListDialog(),
      meal: () => el.openMealDialog("2026-10-05", "dinner") };
    for (const [name, fn] of Object.entries(dialogs)) {
      await p.evaluate(`(${fn.toString()})()`); await p.waitForTimeout(300);
      eq(await wide(), [], `${name} dialog: nothing sticks out sideways`);
      await p.evaluate(() => el.closeDialog());
    }
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async notch(browser, base) {
    // iPhone app with the panel starting below the status bar (47 px): the app fits the space below it,
    // with the tab bar on screen (it no longer tries to reach up behind the status bar; see v1.42.1).
    const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Home Assistant/2025.1";
    for (const covered of [false, true]) {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 797 }, isMobile: true, hasTouch: true, userAgent: UA });
      const p = await ctx.newPage(); p.errors = []; p.on("pageerror", (e) => p.errors.push(e.message));
      await p.addInitScript((covered) => {
        addEventListener("DOMContentLoaded", () => {
          document.body.style.margin = "0"; document.body.style.paddingTop = "47px";
          if (covered) { const bar = document.createElement("div"); bar.style.cssText = "position:fixed;top:0;left:0;right:0;height:47px;background:#000;z-index:99999"; document.body.appendChild(bar); }
        });
      }, covered);
      await p.goto(base); await p.waitForTimeout(300);
      await p.evaluate(() => { el.ui.alertPop = null; el.render(); window.dispatchEvent(new Event("resize")); }); await p.waitForTimeout(800);
      const m = await p.evaluate(() => {
        const app = el.shadowRoot.querySelector(".app").getBoundingClientRect();
        const chips = el.shadowRoot.querySelector("header").getBoundingClientRect();
        const first = el.shadowRoot.querySelector("header .members, header .weather")?.getBoundingClientRect();
        const tabs = [...el.shadowRoot.querySelectorAll(".rail .tab")].map((t) => t.getBoundingClientRect().bottom);
        return { appTop: Math.round(app.top), contentTop: Math.round(first?.top ?? chips.top), barBottom: Math.max(...tabs), h: innerHeight };
      });
      eq(m.appTop, 47, "app starts where the panel starts");
      check(m.contentTop >= 47, `header content below the status bar (${m.contentTop})`);
      check(m.barBottom <= m.h + 1, `bottom bar on screen (${m.barBottom} > ${m.h})`);
      eq(p.errors, [], "page errors");
      await ctx.close();
    }
  },

  async eventfit(browser, base) {
    // No event's text is cut off inside its box (e.g. 1-hour events on short screens): text that
    // doesn't fit on two lines goes to one line, and the time is dropped if even that doesn't fit.
    for (const [w, h, mobile] of [[1300, 912, false], [1000, 560, false], [844, 390, true], [390, 844, true]]) {
      const p = await open(browser, base, { width: w, height: h, ctx: mobile ? { isMobile: true, hasTouch: true } : {} });
      for (const view of ["day", "3day"]) {
        await p.evaluate((v) => { el.ui.tab = "calendar"; el.ui.view = v; el.render(); }, view); await p.waitForTimeout(400);
        const bad = await p.evaluate(() => [...el.shadowRoot.querySelectorAll(".tg-ev")].filter((e) => [...e.children].some((c) => c.offsetParent && c.scrollHeight > c.clientHeight + 1))
          .map((e) => `${e.querySelector("b").textContent} (${e.clientHeight}px)`));
        eq(bad, [], `${w}x${h} ${view}: event text fits`);
      }
      eq(p.errors, [], "page errors");
      await p.context().close();
    }
  },

  async navtabs(browser, base) {
    // 7 tabs: Progress lives on the Chores screen, Photos in Setup.
    const p = await open(browser, base, { width: 390, height: 844, ctx: { isMobile: true, hasTouch: true } });
    eq(await text(p.S(".rail .tab span")), ["Today", "Weather", "Calendar", "Chores", "Meals", "Lists", "Setup"], "tabs");
    await p.tab("chores");
    await p.S('[data-action="chores-mode"][data-mode="progress"]').click(); await p.waitForTimeout(300);
    check((await p.S(".progress").count()) === 1, "Progress opens from Chores");
    check(await p.S('.tab[data-tab="chores"]').evaluate((e) => e.classList.contains("active")), "Chores tab stays highlighted");
    await p.S('[data-action="chores-mode"][data-mode="day"]').click(); await p.waitForTimeout(300);
    check((await p.S(".chores").count()) === 1, "back to Chores");
    await p.S('[data-action="chores-mode"][data-mode="progress"]').click(); await p.waitForTimeout(200);
    await p.tab("home"); await p.tab("chores");
    check((await p.S(".chores").count()) === 1, "Chores tab opens on the day view again");
    await p.tab("settings");
    check((await p.S(".photosec h2").textContent()) === "Photos", "Photos section in Setup");
    check((await p.S('.photosec [data-action="start-saver"]').count()) === 1, "slideshow button there");
    const bar = await p.evaluate(() => { const t = el.shadowRoot.querySelector(".rail .tab"); const r = t.getBoundingClientRect(); return { w: r.width, font: parseFloat(getComputedStyle(t).fontSize) }; });
    check(bar.w >= 50 && bar.font >= 11, `bigger tab buttons (${JSON.stringify(bar)})`);
    await p.screenshot({ path: process.env.SHOT || "/dev/null" }).catch(() => {});
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async navfill(browser, base) {
    // The nav buttons fill the side menu / bottom bar on every device and never get smaller than before.
    for (const [w, h, mobile, minIcon, minLabel] of [[1366, 768, false, 32, 12], [1920, 1080, false, 32, 12], [390, 844, true, 26, 11.5], [844, 390, true, 24, 10.5]]) {
      const p = await open(browser, base, { width: w, height: h, ctx: mobile ? { isMobile: true, hasTouch: true } : {} });
      const r = await p.evaluate(() => {
        const rail = el.shadowRoot.querySelector(".rail"), tabs = [...rail.querySelectorAll(".tab")];
        const rr = rail.getBoundingClientRect(), z = tabs.at(-1).getBoundingClientRect(), vertical = rr.height > rr.width;
        const sizes = tabs.map((t) => t.getBoundingClientRect()[vertical ? "height" : "width"]);
        return { gap: Math.round(vertical ? rr.bottom - z.bottom : rr.right - z.right), even: Math.max(...sizes) - Math.min(...sizes) < 2,
          icon: parseFloat(getComputedStyle(tabs[0].querySelector("ha-icon")).fontSize), label: parseFloat(getComputedStyle(tabs[0].querySelector("span")).fontSize),
          scroll: rail.scrollHeight > rail.clientHeight + 1 || rail.scrollWidth > rail.clientWidth + 1 };
      });
      check(r.gap <= 20 && r.even && !r.scroll, `${w}x${h}: buttons fill the menu evenly ${JSON.stringify(r)}`);
      check(r.icon >= minIcon - 0.1 && r.label >= minLabel - 0.1, `${w}x${h}: buttons not smaller than before ${JSON.stringify(r)}`);
      await p.context().close();
    }
  },

  async nobounce(browser, base) {
    // iPhone: an up/down drag starting on the header or tab bar is cancelled (no page bounce); sideways
    // drags there and up/down drags on the content are left alone.
    const p = await open(browser, base, { width: 390, height: 844, ctx: { isMobile: true, hasTouch: true } });
    const drag = (sel, dx, dy) => p.evaluate(([sel, dx, dy]) => {
      const t0 = el.shadowRoot.querySelector(sel); const r = t0.getBoundingClientRect();
      const x = r.left + 20, y = r.top + r.height / 2;
      const mk = (type, X, Y) => new TouchEvent(type, { bubbles: true, cancelable: true, composed: true,
        touches: [new Touch({ identifier: 1, target: t0, clientX: X, clientY: Y })] });
      t0.dispatchEvent(mk("touchstart", x, y));
      const mv = mk("touchmove", x + dx, y + dy); t0.dispatchEvent(mv);
      return mv.defaultPrevented;
    }, [sel, dx, dy]);
    eq(await drag(".rail .tab", 0, -40), true, "vertical drag on the tab bar cancelled");
    eq(await drag("header", 0, 40), true, "vertical drag on the header cancelled");
    eq(await drag("header .members", -60, 5), false, "sideways drag on the member chips allowed");
    eq(await drag(".content", 0, -40), false, "content still scrolls");
    // Only the header and tab bar have a blocking touch listener, so scrolling content never waits on the app.
    const cdp = await p.context().newCDPSession(p);
    const { result } = await cdp.send("Runtime.evaluate", { expression: "el.shadowRoot" });
    const { listeners } = await cdp.send("DOMDebugger.getEventListeners", { objectId: result.objectId, depth: 0 });
    eq(listeners.filter((l) => l.type === "touchmove" && !l.passive).length, 0, "no blocking touchmove listener on the whole app");
    eq(p.errors, [], "page errors");
    await p.context().close();
    // Phone on its side: bigger side-menu buttons, all 7 on screen without scrolling.
    const q = await open(browser, base, { width: 844, height: 390, ctx: { isMobile: true, hasTouch: true } });
    const m = await q.evaluate(() => { const rail = el.shadowRoot.querySelector(".rail"); const t = rail.querySelector(".tab");
      return { font: parseFloat(getComputedStyle(t).fontSize), w: t.getBoundingClientRect().width, fits: rail.scrollHeight <= rail.clientHeight + 1 }; });
    check(m.font >= 10.5 && m.w >= 64 && m.fits, `landscape side menu: ${JSON.stringify(m)}`);
    await q.context().close();
  },

  async saving(browser, base) {
    // A slow save shows "Saving…" on a grayed-out button, and a second tap doesn't save twice.
    const p = await open(browser, base);
    await p.evaluate(() => el.openEventDialog(null, "2026-10-05")); await p.waitForTimeout(300);
    await p.S("#ev-title").fill("Haircut");
    const before = await p.evaluate(() => window.calls.filter((c) => c.type === "skylight/calendar/event/create").length);
    await p.evaluate(() => { window.SLOW = 1500; });
    const btn = p.S('[data-action="save-event"]');
    await btn.click(); await p.waitForTimeout(200);
    eq(await btn.textContent(), "Saving…", "button says Saving…");
    eq(await btn.isDisabled(), true, "button grayed out");
    await btn.evaluate((b) => { b.disabled = false; b.click(); }); // even a forced second tap is ignored
    await p.waitForTimeout(2200);
    await p.evaluate(() => { window.SLOW = 0; });
    eq(await p.evaluate(() => window.calls.filter((c) => c.type === "skylight/calendar/event/create").length), before + 1, "saved once");
    eq(await p.S(".dialog").count(), 0, "dialog closed after saving");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async alldaybars(browser, base) {
    // A multi-day all-day event is one bar across its days, not a copy per day; overlapping ones stack.
    const p = await open(browser, base, { width: 1300, height: 912 });
    await p.evaluate(() => {
      // The 7-day view shows the whole week (first day on the left), so place the events from the week's start.
      const ymd = (n) => { const d = el.weekStart(new Date()); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
      const cal = "calendar.family";
      window.EVS[cal].push({ summary: "Fall Break", start: { date: ymd(0) }, end: { date: ymd(3) }, uid: "fb" },
                          { summary: "Stay at Holiday Inn", start: { date: ymd(1) }, end: { date: ymd(3) }, uid: "hi" });
      el.ui.tab = "calendar"; el.ui.view = "7day"; el.ui.anchor = new Date(); el._eventsKey = ""; el._loadEvents();
    });
    await p.waitForTimeout(800);
    const week = await p.evaluate(() => {
      const ws = el.weekStart(new Date()); const want = `${ws.getFullYear()}-${String(ws.getMonth() + 1).padStart(2, "0")}-${String(ws.getDate()).padStart(2, "0")}`;
      const heads = [...el.shadowRoot.querySelectorAll(".tg-dh[data-date]")].map((h) => h.dataset.date);
      return { first: heads[0], n: heads.length, want };
    });
    eq([week.first, week.n], [week.want, 7], "7-day calendar shows the whole week starting on its first day, whatever today is");
    const bars = await p.evaluate(() => {
      const col = el.shadowRoot.querySelector(".tg-adbg").getBoundingClientRect().width;
      return [...el.shadowRoot.querySelectorAll(".tg-adbar")].filter((b) => /Fall Break|Holiday Inn/.test(b.textContent))
        .map((b) => ({ t: b.textContent.trim().replace(/^↳\s*/, ""), days: Math.round(b.getBoundingClientRect().width / col), top: Math.round(b.getBoundingClientRect().top) }));
    });
    eq(bars.map((b) => [b.t, b.days]), [["Fall Break", 3], ["Stay at Holiday Inn", 2]], "one bar per event, as wide as its days");
    check(bars[0].top !== bars[1].top, "overlapping bars on separate rows");
    if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT, clip: { x: 0, y: 150, width: 1300, height: 260 } });
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async homelog(browser, base) {
    // Progress shows a maintenance log for Household profiles: when each task was done, at what time, by whom.
    const p = await open(browser, base, { setup: () => {
      D.members.push({ id: "h", name: "House", color: "#777777", avatar: "🏠", calendars: [], role: "home" });
      D.chores.push({ id: "ff", member_id: "h", title: "Furnace filter", icon: "🔧", repeat: "daily", completions: ["2026-08-01"] });
      push();
    } });
    await p.tab("chores");
    await p.S('.ccol:has(.cname:text("House")) [data-action="toggle-chore"]').first().click(); await p.waitForTimeout(500);
    await p.S('[data-action="chores-mode"][data-mode="progress"]').click(); await p.waitForTimeout(500);
    const log = await p.S(".homelog").textContent();
    check(log.includes("Furnace filter") && log.includes("Last done"), "maintenance log lists the task");
    check(/\d{1,2}:\d{2}/.test(log) && log.includes("Test User"), `time and who are shown: ${log.replace(/\s+/g, " ").slice(0, 200)}`);
    check(log.includes("History (2)"), "history includes the older, date-only check-off");
    if (process.env.SHOT) { await p.S(".hlhist summary").first().click(); await p.S(".homelog").screenshot({ path: process.env.SHOT }); }
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async keyboardshift(browser, base) {
    // iPhone keyboard: after typing in a dialog the page can be left scrolled up. Closing the dialog
    // (or the keyboard) puts it back, so the tab bar is at the bottom again with no gap.
    const p = await open(browser, base, { width: 390, height: 844, ctx: { isMobile: true, hasTouch: true } });
    await p.evaluate(() => el.openEventDialog(null, "2026-10-05")); await p.waitForTimeout(300);
    await p.S("#ev-title").fill("Haircut");
    await p.evaluate(() => { document.body.style.paddingBottom = "300px"; window.scrollTo(0, 250); }); // what iOS does
    check(await p.evaluate(() => window.scrollY) > 0, "page scrolled up (simulated keyboard)");
    await p.evaluate(() => el.closeDialog()); await p.waitForTimeout(500);
    eq(await p.evaluate(() => window.scrollY), 0, "page back in place after the dialog closes");
    const m = await p.evaluate(() => ({ bottom: Math.max(...[...el.shadowRoot.querySelectorAll(".rail .tab")].map((t) => t.getBoundingClientRect().bottom)), h: innerHeight }));
    check(m.bottom <= m.h + 1 && m.bottom > m.h - 60, `tab bar at the bottom (${m.bottom} of ${m.h})`);
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async touchforms(browser, base) {
    // Touch screens: dialogs don't pop the keyboard on their own; time boxes open a list (no keyboard)
    // on every tap; ⌨ switches a time box to typing.
    const p = await open(browser, base, { width: 390, height: 844, ctx: { isMobile: true, hasTouch: true } });
    check(await p.evaluate(() => matchMedia("(pointer: coarse)").matches), "emulating a touch screen");
    await p.evaluate(() => el.openEventDialog(null, "2026-10-05", 9)); await p.waitForTimeout(300);
    eq(await p.evaluate(() => el.shadowRoot.activeElement?.id || null), null, "no text box focused when the dialog opens");
    const start = p.S("#ev-start");
    eq(await start.evaluate((e) => e.readOnly), true, "time box is tap-for-list");
    await start.tap(); await p.waitForTimeout(200);
    check(await p.S("#ev-start + .ttype + .tlist").isVisible(), "tap opens the list");
    await p.S('#ev-start ~ .tlist [data-h="10"][data-m="30"]').tap(); await p.waitForTimeout(200);
    eq(await start.inputValue(), "10:30 AM", "picked from the list");
    await start.tap(); await p.waitForTimeout(200);
    check(await p.S("#ev-start ~ .tlist").isVisible(), "a second tap opens the list again");
    await p.S('[data-action="time-type"][data-for="ev-start"]').tap(); await p.waitForTimeout(200);
    eq(await start.evaluate((e) => [e.readOnly, el.shadowRoot.activeElement === e]), [false, true], "⌨ switches to typing");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async reminders(browser, base) {
    // Reminder set in the event editor is stored for the event; Setup lists phones; this screen pops it up.
    const p = await open(browser, base, { setup: () => { (window.hass.services ||= {}).notify = { mobile_app_alex: {}, mobile_app_kids: {}, send_message: {} }; } });
    await p.evaluate(() => el.openEventDialog(null, "2026-10-05", 16)); await p.waitForTimeout(300);
    await p.S("#ev-title").fill("Dentist");
    await p.S("#ev-remind").selectOption("30");
    await p.S('[data-action="save-event"]').click(); await p.waitForTimeout(800);
    const meta = await p.evaluate(() => Object.values(D.event_meta || {})[0]);
    check(meta && meta.summary === "Dentist" && meta.remind === "30" && /^2026-10-05T16:00:00[+-]\d\d:\d\d$/.test(meta.start), `reminder stored: ${JSON.stringify(meta)}`);
    await p.tab("settings");
    eq(await text(p.S(".reminders .remrow b")), ["📱 Alex", "📱 Kids", "🖥️ Pop up reminders here"], "phones listed (only mobile apps) plus this screen");
    await p.S('.reminders select[data-service="mobile_app_kids"]').selectOption("members"); await p.waitForTimeout(300);
    await p.S('.reminders input[data-service="mobile_app_kids"][data-member="z"]').evaluate((e) => e.click()); await p.waitForTimeout(300);
    eq(await p.evaluate(() => D.settings.reminder_phones.mobile_app_kids), { mode: "members", members: ["z"] }, "kids' phone: only Sam's events");
    await p.evaluate(() => window.remCb({ summary: "Dentist", message: "Today at 4:00 PM", members: [] })); await p.waitForTimeout(300);
    check((await p.S(".remcard").textContent()).includes("Dentist"), "this screen pops up the reminder");
    await p.S('[data-action="reminder-dismiss"]').click(); await p.waitForTimeout(200);
    eq(await p.S(".remcard").count(), 0, "dismissed");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async checkboxrow(browser, base) {
    // Tapping empty space to the right of "All day" must not toggle it; tapping the box or its text does.
    for (const [w, h, mobile] of [[1300, 912, false], [390, 844, true]]) {
      const p = await open(browser, base, { width: w, height: h, ctx: mobile ? { isMobile: true, hasTouch: true } : {} });
      await p.evaluate(() => el.openEventDialog(null, "2026-10-05", 9)); await p.waitForTimeout(300);
      const box = p.S("#ev-allday");
      const before = await box.isChecked();
      const dlg = await p.S(".dialog").boundingBox(), row = await p.S("label.check:has(#ev-allday)").boundingBox();
      await p.mouse.click(dlg.x + dlg.width - 30, row.y + row.height / 2); await p.waitForTimeout(200);
      eq(await box.isChecked(), before, `${w}px: empty space on the row doesn't toggle All day`);
      check(row.width < dlg.width * 0.6, `${w}px: the clickable label is just the box and its text (${Math.round(row.width)}px)`);
      await p.S("label.check:has(#ev-allday)").click({ position: { x: row.width - 5, y: row.height / 2 } }); await p.waitForTimeout(200);
      eq(await box.isChecked(), !before, `${w}px: tapping the words still toggles it`);
      await p.context().close();
    }
  },

  async screenscheme(browser, base) {
    // Light/dark is per screen: the default follows the device; a choice is saved on that device only.
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: "dark" });
    const p = await ctx.newPage(); p.errors = []; p.on("pageerror", (e) => p.errors.push(e.message));
    await p.goto(base); await p.waitForTimeout(1200);
    await p.evaluate(() => { el.ui.alertPop = null; el.render(); });
    eq(await p.evaluate(() => el.dataset.scheme), "dark", "default: follows this device (in Dark Mode)");
    await p.evaluate(() => { el.ui.tab = "settings"; el.ui.setupTab = "screens"; el.render(); }); await p.waitForTimeout(300);
    check((await p.locator("skylight-panel").locator('select[data-key="dark_mode"]').count()) === 0, "no family-wide dark mode any more");
    await p.locator("skylight-panel").locator('select[data-change="screen-scheme"]').selectOption("light"); await p.waitForTimeout(300);
    eq(await p.evaluate(() => el.dataset.scheme), "light", "this screen: always light");
    eq(await p.evaluate(() => "dark_mode" in D.settings || "screenScheme" in D.settings), false, "nothing saved for the family");
    await p.reload(); await p.waitForTimeout(1200);
    eq(await p.evaluate(() => el.dataset.scheme), "light", "remembered on this device");
    eq(p.errors, [], "page errors");
    await ctx.close();
  },


  async photopeople(browser, base) {
    // Names on photos: first names (the default), full names or none, chosen in Setup.
    const p = await open(browser, base);
    const people = ["Alex Rivera", "Jordan Rivera", "Sam Lee", "Ava Rivera", "Leo Rivera"];
    const cap = (list = people) => p.evaluate((l) => el._photoCaption({ taken: "2025-07-04", place: "Paris, France", people: l }), list);
    check((await cap()).includes("👥 Alex, Jordan, Sam, Ava +1"), `first names by default (first four, then +N): ${await cap()}`);
    check((await cap(["Sam Lee", "Sam Ortiz", "Ava Rivera"])).includes("👥 Sam Lee, Sam Ortiz, Ava"), "two with the same first name keep their full names");
    check((await cap(["Leo"])).includes("👥 Leo"), "a one-word name stays as it is");
    await p.evaluate(() => { D.settings.photo_people = true; push(); }); await p.waitForTimeout(200);
    check((await cap()).includes("👥 Alex, Jordan"), "the old 'on' means first names");
    await p.evaluate(() => { el.ui.tab = "settings"; el.ui.setupTab = "photos"; el.render(); }); await p.waitForTimeout(300);
    const sel = p.locator("skylight-panel").locator('select[data-key="photo_people"]');
    eq(await sel.inputValue(), "first", "Setup shows First names");
    await sel.selectOption("full"); await p.waitForTimeout(300);
    eq(await p.evaluate(() => D.settings.photo_people), "full", "saved");
    check((await cap()).includes("👥 Alex Rivera, Jordan Rivera, Sam Lee, Ava Rivera +1"), "full names");
    await sel.selectOption("off"); await p.waitForTimeout(300);
    check(!(await cap()).includes("👥"), "off: no names");
    await p.evaluate(() => { D.settings.photo_people = false; push(); }); await p.waitForTimeout(200);
    check(!(await cap()).includes("👥"), "the old 'off' still means off");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  // Screensaver burn-in guard: the clock, caption and verse change places from photo to photo and get a nudge.
  async saver_burnin_guard(browser, base) {
    const p = await open(browser, base, { width: 1536, height: 864 });
    await p.evaluate(() => {
      el.ui.saver = true;
      el.$saver.innerHTML = `<div class="saver"><div class="saver-clock"><div id="sv-time">3:39 PM</div><div id="sv-date">Saturday</div></div>
        <div class="saver-cap" id="sv-cap"><span>📍 Beach</span></div><div class="saver-verse" id="sv-verse"><p>Verse text</p><small>Ref</small></div></div>`;
    });
    const pos = async (idx) => p.evaluate((idx) => {
      el._slideIdx = idx; el._saverShuffle();
      const r = (sel) => { const b = el.shadowRoot.querySelector(sel).getBoundingClientRect(); return [Math.round(b.left), Math.round(b.top)]; };
      const sv = el.shadowRoot.querySelector(".saver");
      return { lay: [...sv.classList].find((c) => c.startsWith("lay-")), sx: sv.style.getPropertyValue("--sx"), verse: r(".saver-verse"), clock: r(".saver-clock"), cap: r(".saver-cap") };
    }, idx);
    const a = await pos(0), b = await pos(1), c = await pos(2), d = await pos(3);
    eq([a.lay, b.lay, c.lay, d.lay], ["lay-0", "lay-1", "lay-2", "lay-3"], "four arrangements in turn");
    check(/^-?\d+px$/.test(a.sx) && /^-?\d+px$/.test(b.sx), `a pixel nudge is set (${a.sx}, ${b.sx})`);
    check(a.verse[1] < 200 && b.verse[1] > 500, `verse moves top → bottom (${a.verse[1]} → ${b.verse[1]})`);
    check(a.clock[1] > 500 && b.clock[1] < 200, `clock moves bottom → top (${a.clock[1]} → ${b.clock[1]})`);
    check(a.clock[0] < 300 && c.clock[0] > 900, `clock swaps left → right (${a.clock[0]} → ${c.clock[0]})`);
    check(a.cap[0] > 900 && c.cap[0] < 300, `caption swaps right → left (${a.cap[0]} → ${c.cap[0]})`);
    // nothing overlaps in any arrangement
    for (const [name, x] of [["lay-0", a], ["lay-1", b], ["lay-2", c], ["lay-3", d]]) {
      const sameRow = Math.abs(x.verse[1] - x.clock[1]) < 120;
      check(!sameRow, `${name}: verse and clock on different edges (${x.verse[1]} vs ${x.clock[1]})`);
    }
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  async savercaption(browser, base) {
    // Screensaver on phones: the clock, the verse of the day and the photo's date and place never cover each other.
    for (const [w, h] of [[390, 844], [844, 390], [1300, 912]]) {
      const p = await open(browser, base, { width: w, height: h, ctx: w < 1000 ? { isMobile: true, hasTouch: true } : {} });
      await p.evaluate(() => {
        el.ui.saver = true; el.render();
        el.verse = { date: "2026-01-01", reference: "Joshua 24:15", translation: "KJV", text: "And if it seem evil unto you to serve the LORD, choose you this day whom ye will serve; whether the gods which your fathers served that were on the other side of the flood, or the gods of the Amorites, in whose land ye dwell: but as for me and my house, we will serve the LORD." };
        el.$saver.innerHTML = `<div class="saver"><div class="saver-clock"><div id="sv-time">10:42 AM</div><div id="sv-date">Sunday, October 4</div></div>
          <div class="saver-cap"><span>September 14, 2025</span><span>Gatlinburg, Tennessee, United States</span></div>${el.renderSaverVerse()}</div>`;
      });
      await p.waitForTimeout(200);
      const boxes = await p.evaluate(() => [".saver-clock", ".saver-cap", ".saver-verse"].map((s) => { const r = el.shadowRoot.querySelector(s).getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; }));
      const overlap = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
      eq(overlap(boxes[0], boxes[1]), false, `${w}x${h}: clock and photo caption don't overlap`);
      eq(overlap(boxes[0], boxes[2]) || overlap(boxes[1], boxes[2]), false, `${w}x${h}: a long verse covers neither the clock nor the caption (${JSON.stringify(boxes)})`);
      await p.context().close();
    }
  },

  async resume(browser, base) {
    // "Frozen" screen guards: a drawing error shows a card with Try again; coming back to the app redraws and
    // clears a screensaver; the panel removed and re-added by Home Assistant still responds to taps.
    const p = await open(browser, base, { width: 390, height: 844, ctx: { isMobile: true, hasTouch: true } });
    await p.evaluate(() => { window.__orig = el.renderHome; el.renderHome = () => { throw new Error("boom"); }; el.ui.tab = "home"; el.render(); });
    check((await p.S(".content, .empty").first().textContent()).includes("Something went wrong") || (await p.S(".empty h2").textContent()).includes("Something went wrong"), "error card instead of a silent freeze");
    await p.evaluate(() => { el.renderHome = window.__orig; });
    await p.S('[data-action="retry-render"]').click(); await p.waitForTimeout(300);
    eq(await p.S(".rail .tab").count(), 7, "Try again brings the app back");
    // Leave the app and come back after a while with the screensaver running.
    await p.evaluate(() => {
      el.ui.saver = true; el.$saver.innerHTML = '<div class="saver"></div>';
      let v = "hidden"; Object.defineProperty(document, "visibilityState", { configurable: true, get: () => v });
      document.dispatchEvent(new Event("visibilitychange"));
      el._hiddenAt = Date.now() - 60000; v = "visible"; document.dispatchEvent(new Event("visibilitychange"));
    });
    await p.waitForTimeout(400);
    eq(await p.evaluate(() => el.ui.saver), false, "screensaver cleared on return");
    // Home Assistant removing and re-adding the panel element
    await p.evaluate(() => { const parent = el.parentNode; parent.removeChild(el); parent.appendChild(el); });
    await p.waitForTimeout(500);
    await p.S('.tab[data-tab="lists"]').click(); await p.waitForTimeout(300);
    eq(await p.evaluate(() => el.ui.tab), "lists", "taps work after the panel is re-added");
    // Loop brake: a position that keeps flipping stops the re-measuring instead of looping forever.
    eq(await p.evaluate(() => {
      let flip = 0; el.getBoundingClientRect = () => ({ top: (flip++ % 2) * 47, left: 0, right: 390, bottom: 844, width: 390, height: 844 });
      for (let i = 0; i < 40; i++) el._fitPhoneHeight();
      return el._fitStopped === true;
    }), true, "re-measuring stops when the layout keeps flipping");
    await p.evaluate(() => { delete el.getBoundingClientRect; });
    // Reset link clears this screen's own settings.
    await p.evaluate(() => localStorage.setItem("skylight.screenScheme", "dark"));
    await p.goto(base + "?reset_screen=1"); await p.waitForTimeout(1000);
    eq(await p.evaluate(() => localStorage.getItem("skylight.screenScheme")), null, "?reset_screen=1 clears this screen's settings");
    check((await p.S(".content").textContent()).length > 0, "content drawn");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async diagnostics(browser, base) {
    // Flight recorder: a session's events survive a reload; Setup shows the previous session and sends it.
    const p = await open(browser, base, { width: 390, height: 844, ctx: { isMobile: true, hasTouch: true } });
    await p.tab("calendar"); await p.tab("lists");
    await p.waitForTimeout(1300); // saved every second
    await p.reload(); await p.waitForTimeout(1500);
    await p.evaluate(() => { el.ui.alertPop = null; el.ui.tab = "settings"; el.render(); }); await p.waitForTimeout(300);
    const log = await p.S(".diaglog").inputValue();
    check(log.includes("panel-start") && log.includes("render lists"), `previous session shown: ${log.slice(-200)}`);
    check((await p.S(".diag").textContent()).includes("Last heartbeat") || (await p.S(".diag").textContent()).includes("last heartbeat"), "heartbeat reported");
    await p.S('[data-action="diag-send"]').click(); await p.waitForTimeout(300);
    check((await p.evaluate(() => window.DIAG || "")).includes("Session started"), "report sent to Home Assistant");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async radar(browser, base) {
    // The embedded radar map: on phones only after a tap; never kept while the app is in the background.
    const p = await open(browser, base, { width: 390, height: 844, ctx: { isMobile: true, hasTouch: true } });
    await p.evaluate(() => { D.settings.weather_radar = "windy"; push(); });
    await p.tab("weather");
    eq([await p.S("iframe.wradar").count(), await p.S(".radarbtn").count()], [0, 1], "phone: radar waits for a tap");
    await p.S(".radarbtn").click(); await p.waitForTimeout(300);
    eq(await p.S("iframe.wradar").count(), 1, "tap loads the radar map");
    await p.evaluate(() => { let v = "hidden"; Object.defineProperty(document, "visibilityState", { configurable: true, get: () => v }); document.dispatchEvent(new Event("visibilitychange")); });
    eq(await p.S("iframe.wradar").count(), 0, "radar map removed while the app is in the background");
    await p.evaluate(() => { Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" }); el._hiddenAt = Date.now() - 1000; document.dispatchEvent(new Event("visibilitychange")); });
    await p.waitForTimeout(300);
    eq([await p.S("iframe.wradar").count(), await p.S(".radarbtn").count()], [0, 1], "back: tap again to show it");
    await p.context().close();
    const t = await open(browser, base);
    await t.evaluate(() => { D.settings.weather_radar = "windy"; push(); });
    await t.tab("weather");
    eq(await t.S("iframe.wradar").count(), 1, "tablet: radar shows by itself");
    eq(t.errors, [], "page errors");
    await t.context().close();
  },

  async daysummary(browser, base) {
    // An ordinary day (no alerts, rain, heat, wind...) still shows a weather line on the Today screen.
    const p = await open(browser, base);
    await p.evaluate(() => {
      const t = new Date(); t.setHours(8, 0, 0, 0);
      el.alerts = { alerts: [], supported: true }; el.wxx = null;
      el.wx = { ...(el.wx || {}), hourly: [...Array(16)].map((_, i) => ({ datetime: new Date(+t + i * 3.6e6).toISOString(), temperature: 50 + i, apparent_temperature: 50 + i, precipitation_probability: 0, wind_speed: 3, condition: "partlycloudy" })) };
      const d = new Date(); const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      el.forecast = { ...el.forecast, [k]: { datetime: d.toISOString(), condition: "partlycloudy", temperature: 58, templow: 41 } };
      el._loadWeatherFull = () => {}; el._loadWxExtra = () => {};
      el.ui.tab = "home"; el.render();
    });
    const text = (await p.S(".hints").textContent()).replace(/\s+/g, " ");
    if (new Date().getHours() < 17) check(text.includes("Partly cloudy today, high 58° · low 41°"), `daily summary shown: ${text}`);
    else check(text.includes("tonight, low 41°"), `evening summary shown: ${text}`);
    // Evening: tonight's low and tomorrow
    await p.evaluate(() => {
      const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const eve = new Date(); eve.setHours(21, 28, 0, 0); const tm = new Date(eve); tm.setDate(tm.getDate() + 1);
      el.forecast = { [ymd(eve)]: { datetime: eve.toISOString(), condition: "clear-night", temperature: 65, is_daytime: false },
        [ymd(tm)]: { datetime: tm.toISOString(), condition: "sunny", temperature: 81, is_daytime: true } };
      window.__eve = el._daySummary(eve).text;
    });
    eq(await p.evaluate(() => window.__eve), "Clear tonight, low 65° · Tomorrow ☀️ sunny, high 81°", "evening wording");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async keepscroll(browser, base) {
    // Today screen: checking off a chore far down the right column keeps the column where it was.
    const p = await open(browser, base, { width: 1300, height: 560 }); // short enough that the column has to scroll
    await p.tab("home");
    const side = p.S(".hside");
    const can = await side.evaluate((e) => e.scrollHeight > e.clientHeight + 50);
    check(can, "right column scrolls on this screen size");
    await side.evaluate((e) => { e.scrollTop = e.scrollHeight; });
    const before = await side.evaluate((e) => e.scrollTop);
    await p.S('.hside [data-action="toggle-chore"]').last().click(); await p.waitForTimeout(600);
    const after = await p.S(".hside").evaluate((e) => e.scrollTop);
    check(Math.abs(after - before) < 30 && after > 0, `column stays put (${before} -> ${after})`);
    await p.tab("calendar"); await p.tab("home");
    eq(await p.S(".hside").evaluate((e) => e.scrollTop), 0, "a tab switch starts at the top");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async livetimes(browser, base) {
    // Finished events are dimmed; the current one shows a progress bar and time left; later ones "in …".
    const p = await open(browser, base, { at: "2026-10-07T12:00:00" });
    await p.evaluate(() => {
      const at = (h, m) => { const d = new Date(); d.setHours(h, m, 0, 0); return d.toISOString(); };
      window.EVS["calendar.family"].push(
        { summary: "Done thing", start: { dateTime: at(8, 0) }, end: { dateTime: at(9, 0) }, uid: "p1" },
        { summary: "Happening now", start: { dateTime: at(11, 30) }, end: { dateTime: at(12, 40) }, uid: "n1" },
        { summary: "Later today", start: { dateTime: at(14, 15) }, end: { dateTime: at(15, 0) }, uid: "s1" });
      el.ui.tab = "calendar"; el.ui.view = "agenda"; el.ui.anchor = new Date(); el._eventsKey = ""; el._loadEvents();
    });
    await wait(p, 1500);
    const row = (t) => p.evaluate((t) => { const r = [...el.shadowRoot.querySelectorAll(".srow")].find((x) => x.textContent.includes(t)); return r ? [r.className.includes("past"), r.className.includes("evon"), r.textContent.replace(/\s+/g, " ").trim()] : null; }, t);
    const [donePast] = await row("Done thing");
    check(donePast, "finished event dimmed in the agenda");
    const [, nowOn, nowText] = await row("Happening now");
    const bars = await p.S(".srow.evon .evprog i").count();
    check(nowOn && nowText.includes("40 min left") && bars >= 1, `current event: progress bar + time left (${nowOn} ${bars} ${nowText})`);
    const [, , soonText] = await row("Later today");
    check(soonText.includes("in 2 h 15 min"), `countdown (${soonText})`);
    if (process.env.SHOT) await p.S(".schedule").screenshot({ path: process.env.SHOT });
    await p.evaluate(() => { el.ui.view = "day"; el.render(); }); await wait(p, 300);
    const grid = await p.evaluate(() => [...el.shadowRoot.querySelectorAll(".tg-ev")].filter((b) => /Done thing|Happening now/.test(b.textContent)).map((b) => [b.querySelector("b").textContent, b.className.includes("past"), b.className.includes("evon")]));
    eq(grid.sort(), [["Done thing", true, false], ["Happening now", false, true]], "time grid: dimmed and highlighted");
    await wait(p, 61000); // a minute later the countdown has moved on by itself
    await p.evaluate(() => { el.ui.view = "agenda"; el.render(); }); await wait(p, 300);
    check((await row("Later today"))[2].includes("in 2 h 14 min"), "updates every minute");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async steady(browser, base) {
    // Regression (v1.33.2): the page must not keep resizing/scrolling itself when HA's panel
    // container has no fixed height.
    const p = await open(browser, base);
    await p.evaluate(() => { el.panel = {}; el.ui.tab = "calendar"; el.render(); });
    await p.waitForTimeout(500);
    const sample = () => p.evaluate(() => { const g = el.shadowRoot.querySelector(".tg-scroll"); return [Math.round(el.shadowRoot.querySelector(".app").getBoundingClientRect().height), Math.round(g.scrollTop), Math.round(el._tgH)]; });
    const a = await sample(); await p.waitForTimeout(1500); const b = await sample();
    eq(b, a, "calendar height and scroll stay put");
    eq(a[0], 912, "fills the screen height");
    await p.context().close();
  },

  async weather(browser, base) {
    const p = await open(browser, base);
    // NWS has no daily forecast: day headers fall back to day/night periods
    const heads = await text(p.S(".tg-dh .wx"));
    check(heads.length >= 3 && heads.every((h) => /\d+°/.test(h)), `day-header weather missing: ${heads}`);
    await p.tab("weather");
    const rows = await text(p.S(".wtable th"));
    for (const r of ["Feels like", "Rain chance", "Wind (mph)", "Humidity", "UV index"]) check(rows.some((x) => x.startsWith(r)), `hourly row ${r}`);
    eq(await p.S(".whourly svg polyline.wfeels").count(), 1, "feels-like line on the hourly chart");
    check((await text(p.S(".wnow .hint")))[0]?.startsWith("Feels like"), "feels like under the current temperature");
    check((await p.S(".rsline").textContent()).includes("Rain"), "rain-soon card");
    check((await p.S(".moonnow").count()) === 1, "moon card");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async alerts(browser, base) {
    const p = await open(browser, base);
    await p.evaluate(() => { el.__seen = []; el._popped = null; try { localStorage.removeItem("skylight.seenAlerts"); } catch (e) { /* storage off */ } el._checkNewAlerts(); el.render(); }); // (open() cleared the pop-up without dismissing it)
    check((await p.S(".alertpop").count()) === 1, "severe alert pops up");
    // the two-minute re-check must not pop it again: the screensaver can come on at night and the chime stays quiet
    await p.evaluate(() => { el._lastActivity = Date.now() - 3600000; el.__chimes = 0; el._chime = () => { el.__chimes++; }; el.ui.saver = true; el._checkNewAlerts(); });
    eq(await p.evaluate(() => [el.ui.saver, el.__chimes, Date.now() - el._lastActivity > 3000000]), [true, 0, true], "a second check of the same alert changes nothing");
    await p.evaluate(() => { el.ui.saver = false; });
    await p.S('[data-action="alert-dismiss"]').click();
    await p.evaluate(() => el._checkNewAlerts());
    check((await p.S(".alertpop").count()) === 0, "dismissed alert stays dismissed");
    // Turn thunderstorms off in Setup: no pop-up and no banner, but still listed on the Weather tab
    await p.evaluate(() => { el.__seen = []; el._popped = null; try { localStorage.removeItem("skylight.seenAlerts"); } catch (e) { /* storage off */ } });
    await p.tab("settings");
    await p.S('input[data-change="alert-type"][data-type="thunderstorm"]').evaluate((e) => e.click()); await p.waitForTimeout(300);
    eq(await p.evaluate(() => D.settings.alert_hide), ["thunderstorm"], "type turned off");
    await p.tab("home");
    await p.evaluate(() => { el._checkNewAlerts(); el.render(); }); await p.waitForTimeout(200);
    check((await p.S(".alertpop").count()) === 0, "turned-off type doesn't pop up");
    check(!(await p.S(".alertbar").textContent().catch(() => "")).includes("Thunderstorm"), "turned-off type not in the banner");
    await p.tab("weather");
    check((await p.S(".alertcard").count()) === 2, "Weather tab still lists every alert");
    check((await p.S(".content").textContent()).includes("turned off in Setup"), "note about hidden types");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async pin(browser, base) {
    const p = await open(browser, base);
    const pad = async (digits) => { for (const d of digits) await p.S(`[data-action="pin-key"][data-k="${d}"]`).click(); await p.S('[data-action="pin-ok"]').click(); await p.waitForTimeout(150); };
    await p.tab("settings");
    check((await p.S(".pinbanner").count()) >= 1, "set-a-PIN banner");
    await p.S('.pinbanner [data-action="pin-setup"]').click();
    await pad("2468"); await pad("2469");
    check((await p.S(".pinerr").textContent()).includes("didn't match"), "mismatch message");
    await pad("2468");
    await p.tab("home");
    eq(await p.evaluate(() => window.SEC.unlocked), false, "leaving Settings relocks");
    await p.tab("settings");
    await p.S('[data-key="clock_24h"]').click(); await p.waitForTimeout(300);
    check((await p.S(".pinpad").count()) === 1, "locked change asks for the PIN");
    await pad("1111");
    check((await p.S(".pinerr").textContent()).includes("Wrong PIN"), "wrong PIN message");
    await pad("2468"); await p.waitForTimeout(300);
    eq(await p.evaluate(() => el.data.settings.clock_24h), true, "change saved after unlocking");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async roles(browser, base) {
    const p = await open(browser, base);
    await p.tab("chores");
    eq(await text(p.S(".cname")), ["Sam", "Ava", "Leo"], "only kids on Chores");
    await p.S('[data-action="new-chore"]').first().click(); await p.waitForTimeout(200);
    eq(await text(p.S("#c-member option")), ["⚾ Sam", "🧸 Ava", "🎀 Leo"], "chore picker kids only");
    await p.evaluate(() => el.closeDialog());
    await p.tab("settings");
    await p.S('[data-action="edit-member"][data-member="z"]').click(); await p.waitForTimeout(200);
    await p.S('[data-action="member-role"][data-role="adult"]').click(); await p.waitForTimeout(200);
    check((await p.S(".rolewarn").count()) === 1, "warning about hidden chores");
    await p.S('[data-action="move-chores"]').click(); await p.waitForTimeout(300);
    eq(await p.evaluate(() => D.chores.filter((c) => c.member_id === "z").length), 0, "chores moved");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async monthly(browser, base) {
    // A yearly Household chore that was due 3 days ago and is still not done.
    const p = await open(browser, base, { setup: () => {
      const d = new Date(); d.setDate(d.getDate() - 3);
      const start = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      D.members.push({ id: "h", name: "House", color: "#777777", avatar: "🏠", calendars: [], role: "home" });
      D.chores.push({ id: "f1", member_id: "h", title: "Furnace filter", icon: "🔧", repeat: "days", days: [(d.getDay() + 6) % 7],
        every_weeks: 52, start, carry: true, completions: [] });
      push();
    } });
    await p.tab("chores");
    check((await text(p.S(".cname"))).includes("House"), "Household profile gets a Chores column");
    check((await p.S(".since").count()) === 1, "missed chore keeps showing with a 'since' note");
    await p.S('[data-action="new-chore"]').first().click(); await p.waitForTimeout(200);
    check((await text(p.S("#c-member option"))).includes("🏠 House"), "Household in the chore picker");
    await p.S("#c-title").fill("Smoke detectors");
    await p.S("#c-repeat").selectOption("monthly"); await p.waitForTimeout(100);
    check(await p.S(".monthopts").isVisible(), "monthly options shown");
    check(!(await p.S(".dayopts").isVisible()), "weekday options hidden");
    check(await p.S("#c-carry").isChecked(), "keep-showing defaults on for monthly");
    await p.S('.c-mday[value="1"]').evaluate((e) => e.click());
    await p.S('.c-mday[value="15"]').evaluate((e) => e.click());
    await p.S('.c-mday[value="-1"]').evaluate((e) => e.click());
    await p.S("#c-every-months").selectOption("3");
    await p.S('[data-action="save-chore"]').click(); await p.waitForTimeout(300);
    const c = await p.evaluate(() => D.chores.find((x) => x.title === "Smoke detectors"));
    eq([c.repeat, c.month_days, c.every_months, c.carry], ["monthly", [15, -1], 3, true], "monthly chore saved");
    await p.S('[data-action="new-chore"]').first().click(); await p.waitForTimeout(200);
    eq((await text(p.S("#c-every option"))).slice(-2), ["26 weeks", "52 weeks"], "every N weeks goes to 52");
    await p.evaluate(() => el.closeDialog());
    await p.tab("chores"); await p.S('[data-action="chores-mode"][data-mode="progress"]').click(); await p.waitForTimeout(300);
    check(!(await p.content()).includes(">House<"), "Household not in Progress");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async lists(browser, base) {
    const p = await open(browser, base, { setup: () => { D.lists[0].items = ["Milk", "Eggs", "Bread", "Apples"].map((t, i) => ({ id: "i" + i, text: t, done: false })); push(); } });
    await p.tab("lists");
    const names = async () => (await text(p.S(".items .item > span:not(.dragh)"))).join(",");
    // drag the ≡ handle: mouse and touch both arrive as pointer events
    const drag = async (id, rows) => {
      const h = await p.S(`[data-drag="${id}"]`).boundingBox();
      const rowH = (await p.S(".items .item").first().boundingBox()).height;
      await p.mouse.move(h.x + h.width / 2, h.y + h.height / 2); await p.mouse.down();
      for (let k = 1; k <= 8; k++) await p.mouse.move(h.x + h.width / 2, h.y + h.height / 2 + (rows * rowH * k) / 8);
      await p.mouse.up(); await p.waitForTimeout(400);
    };
    eq(await p.S(".imove").count(), 0, "no arrow buttons");
    eq(await p.S(".dragh[data-drag]").count(), 4, "a handle on every open item");
    await drag("i3", -3);
    eq(await names(), "Apples,Milk,Eggs,Bread", "drag Apples to the top");
    await drag("i0", 1.2);
    eq(await names(), "Apples,Eggs,Milk,Bread", "drag Milk down one");
    eq(await p.evaluate(() => el._drag), null, "drag finished");
    // Repeating items sit in their own places on screen (due today at the top), whatever their place in the stored
    // list, yet drags of the plain items must land exactly where they are let go.
    await p.evaluate(() => { D.lists[0].items.splice(1, 0, { id: "r1", text: "Take out trash", done: false, repeat: "daily", completions: [] }); D.lists[0].items.push({ id: "r2", text: "Water plants", done: false, repeat: "weekly", completions: [] }); push(); }); await p.waitForTimeout(500);
    const REP = "Take out trash🔁 Every day,Water plants🔁 Once a week";
    eq(await names(), `${REP},Apples,Eggs,Milk,Bread`, "repeating rows above the plain ones");
    eq(await p.S(".dragh[data-drag]").count(), 4, "handles only on the plain items");
    await drag("i2", -3);
    eq(await names(), `${REP},Bread,Apples,Eggs,Milk`, "Bread dropped at the top of the plain items lands there");
    await drag("i2", 3.4); // (a bit past three rows' worth: the gaps between rows count too)
    eq(await names(), `${REP},Apples,Eggs,Milk,Bread`, "and dropped at the bottom lands there");
    await drag("i0", -2.4);
    eq(await names(), `${REP},Milk,Apples,Eggs,Bread`, "Milk let go two rows up sits two rows up");
    await drag("i2", -1.2);
    eq(await names(), `${REP},Milk,Apples,Bread,Eggs`, "Bread let go one row up sits one row up");
    eq(await p.evaluate(() => D.lists[0].items.map((i) => i.id).join(",")), "i0,i3,i2,r1,i1,r2", "stored order keeps the repeating items in place");
    await p.evaluate(() => { const by = Object.fromEntries(D.lists[0].items.map((i) => [i.id, i])); D.lists[0].items = ["i3", "i1", "i0", "i2"].map((id) => by[id]); push(); }); await p.waitForTimeout(400); // back to Apples,Eggs,Milk,Bread for the checks below
    await p.evaluate(() => { D.lists[0].items = D.lists[0].items.filter((i) => !i.repeat); push(); }); await p.waitForTimeout(400);
    await p.S('.item span[data-item="i1"]').click(); await p.waitForTimeout(50);
    check(await p.evaluate(() => [...el.shadowRoot.querySelectorAll(".items .item")].some((r) => r.getAnimations().length)), "items slide when a check-off moves them");
    await p.waitForTimeout(400);
    eq(await names(), "Apples,Milk,Bread,Eggs", "checked item moved below");
    await p.S("#newitem").fill("Cheese"); await p.S('[data-action="add-item"]').click(); await p.waitForTimeout(200);
    eq(await names(), "Apples,Milk,Bread,Cheese,Eggs", "new item at the bottom of the open ones");
    await p.S('[data-action="edit-list"]').click(); await p.S("#l-name").fill("Food"); await p.S('[data-action="save-list"]').click(); await p.waitForTimeout(300);
    eq(await p.evaluate(() => D.lists[0].name + ":" + D.lists[0].items.length), "Food:5", "rename keeps items");
    // linked HA list: handles only when it supports reordering
    await p.evaluate(() => { window.TODOS = [{ uid: "t1", summary: "A", status: "needs_action" }, { uid: "t2", summary: "B", status: "needs_action" }, { uid: "t3", summary: "C", status: "needs_action" }]; todoCb({ items: TODOS }); el.render(); });
    await p.S(`[data-action="pick-list"][data-list="todo:todo.mealie_shopping"]`).click(); await p.waitForTimeout(200);
    eq(await p.S("[data-drag]").count(), 0, "no handles without HA move support");
    await p.evaluate(() => { el._hass.states["todo.mealie_shopping"].attributes.supported_features = 15; el.render(); });
    await drag("t3", -2);
    eq(await p.evaluate(() => (window.TMOVES || []).map((m) => [m.uid, m.previous_uid || null])), [["t3", null]], "todo/item/move to the top");
    await drag("t1", 1.2);
    eq(await p.evaluate(() => (window.TMOVES || []).map((m) => [m.uid, m.previous_uid || null])).then((x) => x[1]), ["t1", "t2"], "todo/item/move after B");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async progress(browser, base) {
    const p = await open(browser, base, { at: "2026-09-29T17:00:00", setup: () => {
      const t = new Date(2026, 8, 29), ago = (n) => { const d = new Date(t); d.setDate(d.getDate() - n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
      for (const c of D.chores) { c.created = ago(35); c.completions = []; for (let n = 30; n >= 0; n--) if (c.member_id === "c" || (c.member_id === "z" && n % 2 === 0)) c.completions.push(ago(n)); c.completions.sort(); }
      push();
    } });
    await p.tab("chores"); await p.S('[data-action="chores-mode"][data-mode="progress"]').click(); await p.waitForTimeout(300);
    const rows = await text(p.S(".prow"));
    check(rows[0].includes("67%This week") && rows[1].includes("100%") && rows[2].includes("0%"), `progress rows: ${rows}`);
    await p.context().close();
  },

  async occasions(browser, base) {
    const p = await open(browser, base, { at: "2026-09-29T09:00:00", setup: () => {
      D.members.find((m) => m.id === "z").birthday = { month: 10, day: 3, year: 2016 };
      D.members.find((m) => m.id === "t").birthday = { month: 9, day: 29, year: 1990 };
      D.occasions = [{ id: "g", title: "Grandma's birthday", type: "birthday", month: 10, day: 20 }]; push();
    } });
    const up = await text(p.S(".urow"));
    check(up.length === 3 && up[0].includes("Jordan's birthday") && up[0].includes("Today! 🎉 (turns 36)")
      && up[1].includes("4 days (turning 10)") && up[2].includes("Grandma's birthday") && up[2].includes("21 days"), `upcoming card: ${up}`);
    eq(await p.S(".urow.today").count(), 1, "today highlighted");
    await p.tab("calendar");
    await p.S('[data-action="view"][data-view="month"]').click(); await wait(p, 300);
    const marks = await p.evaluate(() => el.visibleEvents().filter((e) => e.occasion).map((e) => e.summary));
    eq(marks, ["Jordan's birthday (36)", "Sam's birthday (10)"], "calendar markers");
    await p.context().close();
  },

  async rename(browser, base) {
    const p = await open(browser, base);
    await p.tab("settings");
    const name = p.S('input[data-key="app_name"]');
    eq(await name.inputValue(), "Lyding Strike", "default name");
    await name.fill("The Smith Board"); await name.dispatchEvent("change"); await p.waitForTimeout(300);
    eq(await p.evaluate(() => D.settings.app_name), "The Smith Board", "name saved");
    check((await p.S(".settings").textContent()).includes("The Smith Board v"), "version line uses the name");
    await name.fill("<b>x</b>"); await name.dispatchEvent("change"); await p.waitForTimeout(300);
    eq(await p.S(".settings b", { hasText: "x" }).filter({ hasText: /^x$/ }).count(), 0, "name is escaped, not HTML");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async theme(browser, base) {
    const p = await open(browser, base, { at: "2026-10-20T22:30:00" });
    const look = () => p.evaluate(() => [el.dataset.theme, el.dataset.scheme, getComputedStyle(el).getPropertyValue("--bg").trim(), el.$dim.style.opacity]);
    const set = async (v) => { await p.evaluate((v) => { Object.assign(D.settings, v); push(); }, v); await wait(p, 300); };
    await p.evaluate(() => localStorage.setItem("skylight.screenScheme", "night")); // this screen: dark at night
    await set({ theme: "cool", night_by: "schedule", night_start: "21:00", night_end: "06:30" });
    eq(await look(), ["cool", "dark", "#0f1720", ""], "dark at night at 22:30 (window crosses midnight)");
    eq(await p.evaluate(() => getComputedStyle(el.$dim).display), "none", "no dim layer in the page while not dimming");
    await set({ night_start: "23:00" });
    eq((await look())[1], "light", "before the window");
    await p.evaluate(() => localStorage.setItem("skylight.screenScheme", "light"));
    await set({ seasonal: true, night_dim: true, brightness_entity: null, night_level: 82, night_start: "21:00" });
    eq((await look())[3], "0.7", "dim overlay at night without a brightness entity");
    eq(await p.evaluate(() => getComputedStyle(el.$dim).display), "block", "dim layer shown while dimming");
    eq(await p.S(".season").textContent(), "🎃", "Halloween accent");
    await p.context().close();
  },

  async connection(browser, base) {
    const p = await open(browser, base, { at: "2026-09-30T19:42:00" });
    await p.evaluate(() => CONN.dispatchEvent(new Event("disconnected"))); await wait(p, 3000);
    eq(await p.S(".connbar").count(), 0, "no banner for a short blip");
    await wait(p, 8000);
    check((await p.S(".connbar").textContent()).includes("Can't reach Home Assistant"), "banner after 10 s");
    await p.evaluate(() => CONN.dispatchEvent(new Event("ready"))); await wait(p, 300);
    eq(await p.S(".connbar").count(), 0, "banner gone when back");
    // The device's network blips but the socket survives: no "ready" ever comes. Data arriving, a reply, the
    // browser's "online" event or the connection saying it's up all clear the banner (it used to stick for good).
    await p.evaluate(() => window.dispatchEvent(new Event("offline"))); await wait(p, 11000);
    check((await p.S(".connbar").textContent()).includes("Can't reach Home Assistant"), "banner after the device went offline");
    await p.evaluate(() => push()); await wait(p, 300);
    eq(await p.S(".connbar").count(), 0, "data arriving proves the connection: banner gone");
    await p.evaluate(() => window.dispatchEvent(new Event("offline"))); await wait(p, 11000);
    await p.evaluate(() => { window.hass.connection.connected = true; }); await wait(p, 26000); // past the 15 s grace and the next 10 s tick
    eq(await p.S(".connbar").count(), 0, "the connection reporting itself up clears a stale banner");
    await p.evaluate(() => window.dispatchEvent(new Event("offline"))); await wait(p, 11000);
    await p.evaluate(() => window.dispatchEvent(new Event("online"))); await wait(p, 300);
    eq(await p.S(".connbar").count(), 0, "browser back online clears it at once");
    await p.context().close();
  },

  async backup(browser, base) {
    const p = await open(browser, base);
    await p.tab("settings");
    const [dl] = await Promise.all([p.waitForEvent("download"), p.S('[data-action="backup-export"]').click()]);
    const j = JSON.parse(fs.readFileSync(await dl.path(), "utf8"));
    eq([j.skylight_backup, j.data.members.length], [1, 5], "backup file");
    const tmp = path.join(os.tmpdir(), `skylight-e2e-${process.pid}.json`);
    fs.writeFileSync(tmp, JSON.stringify(j));
    p.on("dialog", (d) => d.accept());
    await p.S("#backup-file").setInputFiles(tmp); await p.waitForTimeout(400);
    eq(await p.evaluate(() => window.IMPORTED?.data?.members?.length), 5, "restore sent");
    fs.unlinkSync(tmp);
    await p.context().close();
  },

  async cook(browser, base) {
    const p = await open(browser, base);
    await p.evaluate(() => {
      window.WAKE = [];
      Object.defineProperty(navigator, "wakeLock", { configurable: true, value: { request: async (t) => { window.WAKE.push(t);
        return { released: false, addEventListener() {}, release: async () => { window.WAKE.push("released"); } }; } } });
    });
    await p.evaluate(() => el.openCook("r1")); await p.waitForTimeout(500);
    eq(await p.evaluate(() => window.WAKE), ["screen"], "cook mode keeps the screen on");
    for (let i = 0; i < 4; i++) await p.S('[data-action="cook-serv"][data-d="1"]').click();
    const ing = await text(p.S(".ckii"));
    check(ing[0].startsWith("3 pounds") && ing[2].startsWith("2 onions"), `scaled ingredients: ${ing}`);
    await p.S('[data-action="cook-qr"]').first().click(); await p.waitForTimeout(800);
    eq(await p.S(".qrbox svg").count(), 1, "QR code");
    await p.evaluate(() => el.closeCook());
    eq(await p.evaluate(() => [window.WAKE.at(-1), !!document.querySelector("video")]), ["released", false], "screen may sleep again after cook mode");
    await p.tab("settings");
    await p.S('select[data-change="screen-awake"]').selectOption("1"); await p.waitForTimeout(200);
    eq([await p.evaluate(() => window.WAKE.at(-1)), await p.evaluate(() => localStorage.getItem("skylight.awake"))], ["screen", "1"], "keep this screen on");
    await p.S('select[data-change="screen-awake"]').selectOption(""); await p.waitForTimeout(200);
    eq(await p.evaluate(() => [window.WAKE.at(-1), localStorage.getItem("skylight.awake")]), ["released", null], "and off again");
    await p.evaluate(() => { window.CHIMED = 0; el._chime = () => { window.CHIMED++; }; });
    await p.S('[data-action="chime-test"]').click(); await p.waitForTimeout(100);
    eq(await p.evaluate(() => window.CHIMED), 1, "Test plays the alert chime");
    eq(p.errors, [], "page errors");
    await p.context().close();
    // Next on a long recipe glides down; it must never jump back to the top first.
    const q = await open(browser, base, { height: 600 });
    await q.evaluate(() => el.openCook("r1")); await q.waitForTimeout(500);
    await q.evaluate(() => { el.cook.r.steps = [...Array(14)].map((_, i) => ({ text: `Step ${i + 1}. ` + "Stir the pot slowly and keep an eye on it. ".repeat(4) })); el.renderCook(); });
    const sc = () => q.evaluate(() => { const b = el.$cook.querySelector(".cksteps"); return b.scrollHeight > b.clientHeight ? b.scrollTop : el.$cook.querySelector(".ckbody").scrollTop; });
    let peak = 0, dropped = false;
    for (let i = 0; i < 12; i++) {
      await q.S('[data-action="cook-next"]').click();
      for (let t = 0; t < 6; t++) { const y = await sc(); if (peak > 50 && y < peak - 50) dropped = true; peak = Math.max(peak, y); await q.waitForTimeout(60); }
    }
    check(peak > 200, `steps scrolled down (${peak})`);
    check(!dropped, "Next never jumps back to the top");
    eq(q.errors, [], "page errors (long recipe)");
    await q.context().close();
  },

  async sidebar(browser, base) {
    for (const admin of [false, true]) {
      const context = await browser.newContext();
      const p = await context.newPage();
      await p.addInitScript((admin) => { window.__admin = admin; window.EVT = []; window.addEventListener("hass-kiosk-mode", (e) => EVT.push(e.detail.enable)); }, admin);
      await p.goto(base); await p.waitForTimeout(300);
      await p.evaluate(() => { window.hass.user = { id: "u", is_admin: window.__admin }; el.hass = window.hass; push(); });
      await p.waitForTimeout(800);
      eq(await p.evaluate(() => EVT), admin ? [] : [true], `kiosk mode for ${admin ? "admin" : "non-admin"}`);
      await context.close();
    }
    // Non-admin phone freeze (v1.43.1): if Home Assistant rebuilds the panel whenever it's asked to hide its
    // sidebar, each new panel used to ask again -> endless rebuilds. Now it asks once per page load.
    const context = await browser.newContext();
    const p = await context.newPage();
    p.errors = []; p.on("pageerror", (e) => p.errors.push(e.message));
    await p.addInitScript(() => {
      window.DOCK = 0;
      window.addEventListener("hass-dock-sidebar", () => {
        if (++window.DOCK > 50) return; // safety for the old code
        setTimeout(() => { // like Home Assistant re-laying-out: a brand-new panel element replaces the old one
          const old = window.el, fresh = document.createElement("skylight-panel");
          old.replaceWith(fresh); fresh.hass = window.hass; window.el = fresh;
        }, 20);
      });
    });
    await p.goto(base); await p.waitForTimeout(300);
    await p.evaluate(() => { window.hass.user = { id: "u", is_admin: false }; el.hass = window.hass; push(); });
    await p.waitForTimeout(2500);
    eq(await p.evaluate(() => window.DOCK), 1, "asked Home Assistant to hide its sidebar once, not over and over");
    await p.evaluate(() => { window.hass.dockedSidebar = "always_hidden"; delete window.__lydingChrome; push(); });
    await p.waitForTimeout(500);
    eq(await p.evaluate(() => window.DOCK), 1, "not asked again when the sidebar is already hidden");
    eq(p.errors, [], "page errors");
    await context.close();
  },
  async baseball(browser, base) {
    const at = "2026-09-19T16:00:00";
    const start = new Date(new Date(at).getTime() + 61 * 60000).toISOString();
    const g = { pk: 1, start, away: 119, home: 109, state: "Preview", detail: "Scheduled" };
    const p = await open(browser, base, { at });
    await p.evaluate(({ g, start }) => {
      window.MLB = {
        today: { team: 109, game: g },
        team: { team: 109, errors: {}, schedule: [{ ...g }, { ...g, pk: 2, away: 109, home: 135, start: "2026-09-21T02:10:00Z" }],
          division: { name: "NL West", rows: [{ id: 119, name: "Dodgers", w: 90, l: 60, gb: 0 }, { id: 109, name: "D-backs", w: 85, l: 65, gb: 5 }] },
          wildcard: { name: "NL wild card", spots: 3, rows: [{ id: 112, name: "Cubs", w: 87, l: 63, gb: -2, in: true }, { id: 121, name: "Mets", w: 86, l: 64, gb: -1, in: true },
            { id: 109, name: "D-backs", w: 85, l: 65, gb: 0, in: true }, { id: 135, name: "Padres", w: 84, l: 66, gb: 1, in: false }] },
          rooting: [{ pk: 3, away: 112, home: 113, state: "Preview", start, root_for: 113, root_against: 112, reason: "Cubs are 2 games ahead of us in the NL wild-card race" }] },
      };
      el._mlbAt = 0; el._loadMlb();
    }, { g, start });
    await wait(p, 500);
    const note = async () => (await text(p.S(".mlbnote")))[0] || "";
    check((await note()).includes("D-backs vs Dodgers") && (await note()).includes("Today at"), `game-day note: ${await note()}`);
    const tick = async (ms) => { await p.evaluate(() => { el._lastActivity = Date.now(); }); await wait(p, ms); };
    await tick(60000); // inside the last hour: counts down by the minute
    check((await note()).includes("First pitch in 60 min"), `countdown: ${await note()}`);
    await tick(60000);
    check((await note()).includes("First pitch in 59 min"), `countdown moves: ${await note()}`);
    await p.evaluate(() => { Object.assign(window.MLB.today.game, { state: "Live", away_score: 2, home_score: 3, inning: "5th", half: "Top" }); });
    await tick(61000);
    check((await note()).includes("LAD 2 – ARI 3") && (await note()).includes("Top 5th"), `live score: ${await note()}`);
    await p.evaluate(() => { el.ui.alertPop = null; el._alertTimer && clearInterval(el._alertTimer); el.render(); });
    await p.S(".mlbnote").click(); await wait(p, 300);
    const page = (await text(p.S(".mlbpage")))[0];
    check(page.includes("Root for Reds") && page.includes("Cubs are 2 games ahead of us in the NL wild-card race"), `rooting: ${page}`);
    check(page.includes("NL West") && page.includes("NL wild card") && page.includes("Coming up"), "tables shown");
    eq(await p.S(".mlbtab tr.cut").count(), 1, "wild-card cutoff line");
    await p.evaluate(() => { Object.assign(window.MLB.team, { phase: "postseason", rooting_note: "The D-backs are out of the postseason, so root for NL West teams." }); el._loadMlbTeam(); });
    await wait(p, 300);
    check((await text(p.S(".mlbpage")))[0].includes("so root for NL West teams"), "postseason note shown");
    await p.evaluate(() => { Object.assign(window.MLB.today.game, { state: "Final", detail: "Final", away_score: 2, home_score: 4 }); });
    await tick(61000);
    await p.S('[data-action="tab"][data-tab="home"]').first().click(); await wait(p, 300);
    check((await note()).includes("Final") && (await note()).includes("Win!"), `final: ${await note()}`);
    await p.evaluate(() => { window.MLB.today = { team: 109, game: null, next: { pk: 5, away: 109, home: 135, state: "Preview", start: "2026-09-22T01:40:00Z" } }; el._mlbAt = 0; el._loadMlb(); });
    await wait(p, 500);
    eq(await p.S(".mlbnote").count(), 0, "no game today: no note");
    await p.S(".mlbbtn").click(); await wait(p, 300);
    check((await text(p.S(".mlbpage")))[0]?.includes("NL West"), "the ⚾ button opens the team page");
    await p.evaluate(() => { el.settings.mlb_team = 0; el.ui.tab = "home"; el.render(); });
    eq(await p.S(".mlbnote, .mlbbtn").count(), 0, "off when no favorite team");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },
  async leave_by(browser, base) {
    const p = await open(browser, base, { at: "2026-10-07T12:00:00" });
    await p.evaluate(() => {
      const at = (h, m) => { const d = new Date(); d.setHours(h, m, 0, 0); return d.toISOString(); };
      window.EVS["calendar.family"].push({ summary: "Soccer game", location: "Main Park", start: { dateTime: at(13, 0) }, end: { dateTime: at(14, 0) }, uid: "lv1" });
      el.ui.alertPop = null; clearInterval(el._alertTimer);
      el._eventsKey = ""; el._loadEvents();
    });
    await wait(p, 1500);
    await wait(p, 10000);
    eq(await p.S(".leavenote").count(), 0, "no note without the Waze integration");
    eq(await p.evaluate(() => el.travel.available), false, "told Waze isn't there");
    await p.evaluate(() => { window.TRAVEL = { "Main Park": 22 }; el._travelAt = 0; el.travel = null; });
    await wait(p, 10000);
    eq(await p.evaluate(() => window.TRAVELCALLS.at(-1)), ["Main Park"], "asked about today's event location");
    const note = async () => (await text(p.S(".leavenote")))[0] || "";
    check((await note()).includes("Leave by 12:33") && (await note()).includes("Soccer game") && (await note()).includes("22 min drive"), `leave-by note: ${await note()}`);
    await p.evaluate(() => { el._lastActivity = Date.now(); });
    await wait(p, 34 * 60000);
    await p.evaluate(() => { el.ui.alertPop = null; el.ui.saver = false; el.ui.tab = "home"; el.render(); });
    check((await note()).includes("Leave now"), `leave-now: ${await note()}`);
    eq(await p.S(".leavenote.go").count(), 1, "highlighted when it's time to go");
    await p.evaluate(() => { el.ui.tab = "calendar"; el.ui.view = "agenda"; el.render(); });
    check((await text(p.S(".srow .evleave")))[0]?.includes("Leave now"), "agenda row shows it too");
    await p.evaluate(() => { el.settings.leave_by = false; el.ui.tab = "home"; el.render(); });
    eq(await p.S(".leavenote").count(), 0, "can be turned off");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },
  async board_and_countdowns(browser, base) {
    const p = await open(browser, base);
    await p.evaluate(() => { el.ui.alertPop = null; clearInterval(el._alertTimer); el.render(); });
    check((await text(p.S(".board")))[0]?.includes("none yet"), "empty board");
    await p.S('[data-action="note-new"]').click(); await p.waitForTimeout(200);
    await p.S("#note-text").fill("Soccer moved to 5:00!");
    const who = await p.evaluate(() => el.members[0]?.name);
    await p.S('[data-action="note-by"]').first().click();
    await p.S('[data-action="note-exp"][data-v="tomorrow"]').click();
    await p.S('[data-action="note-color"]').nth(2).click();
    await p.S('[data-action="note-save"]').click(); await p.waitForTimeout(500);
    const msg = await p.evaluate(() => calls.filter((c) => c.type === "skylight/note/add").at(-1));
    eq([msg.text, msg.expires, msg.color, !!msg.by], ["Soccer moved to 5:00!", "tomorrow", "#c8f0d0", true], "note posted");
    const note = (await text(p.S(".note")))[0];
    check(note.includes("Soccer moved to 5:00!") && (!who || note.includes(who)), `note shown: ${note}`);
    p.once("dialog", (d) => d.accept());
    await p.S('[data-action="note-delete"]').click(); await p.waitForTimeout(500);
    eq(await p.S(".note").count(), 0, "note removed");

    // Countdown from the event editor, shown in the Upcoming card
    const day = await p.evaluate(() => { const d = new Date(Date.now() + 23 * 864e5); return d.toISOString().slice(0, 10); });
    await p.evaluate((day) => el.openEventDialog(null, day, 10), day); await p.waitForTimeout(300);
    await p.S("#ev-title").fill("Disney trip");
    await p.S("#ev-countdown").check();
    await p.S('[data-action="save-event"]').click(); await p.waitForTimeout(800);
    const cd = await p.evaluate(() => Object.values(D.countdowns || {})[0]);
    check(cd && cd.summary === "Disney trip" && !cd.all_day, `countdown stored: ${JSON.stringify(cd)}`);
    await p.evaluate(() => { el.ui.tab = "home"; el.render(); });
    const up = (await text(p.S(".upcoming .urow.cd")))[0] || "";
    check(up.includes("Disney trip") && /2[23] days/.test(up), `countdown row: ${up}`);
    eq(p.errors, [], "page errors");
    await p.context().close();
  },
  async address_list(browser, base) {
    // The address suggestions never trap you: tap elsewhere, Enter, or "Use …" keeps what you typed.
    const p = await open(browser, base, { width: 390, height: 760, ctx: { isMobile: true, hasTouch: true } });
    await p.evaluate(() => el.openEventDialog(null, "2026-10-05", 16)); await p.waitForTimeout(300);
    const box = p.S("#loc-sugg");
    await p.S("#ev-loc").fill("Grandma's farm"); await p.waitForTimeout(700);
    check(await box.isVisible(), "suggestions open");
    eq((await text(p.S("#loc-sugg .keep")))[0], "✓ Use “Grandma's farm”Keep what you typed", "offers the typed text");
    await p.S("#ev-title").tap(); await p.waitForTimeout(200);
    check(!(await box.isVisible()), "tapping elsewhere closes the list");
    eq(await p.S("#ev-loc").inputValue(), "Grandma's farm", "typed address kept");
    await p.S("#ev-loc").fill("Grandma's farm road"); await p.waitForTimeout(100);
    await p.S("#ev-title").tap(); await p.waitForTimeout(800);
    check(!(await box.isVisible()), "a search still running doesn't reopen it");
    await p.S("#ev-loc").fill("Chick"); await p.waitForTimeout(700);
    await p.S("#loc-sugg .keep").tap(); await p.waitForTimeout(200);
    check(!(await box.isVisible()) && (await p.S("#ev-loc").inputValue()) === "Chick", "Use keeps it and closes");
    await p.S("#ev-loc").fill("Chick-fil"); await p.waitForTimeout(700);
    await p.S('#loc-sugg [data-action="pick-place"]:not(.keep)').first().tap(); await p.waitForTimeout(200);
    eq(await p.S("#ev-loc").inputValue(), "Chick-fil-A, 123 Main St, Springfield, Missouri, 65806", "picking a suggestion still works");
    await p.S("#ev-loc").fill("Somewhere new"); await p.waitForTimeout(700);
    await p.S("#ev-loc").press("Enter"); await p.waitForTimeout(100);
    check(!(await box.isVisible()), "Enter closes it");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },
  async list_order(browser, base) {
    const p = await open(browser, base);
    await p.tab("lists");
    const names = async () => (await text(p.S(".lists aside .lname"))).map((t) => t.replace(/(\d+|▲▼)$/, "").trim());
    const first = (await names())[0];
    eq(await p.evaluate(() => el.orderedLists()[0].id === el.ui.list), true, "opens on the top list by default");
    await p.S('[data-action="list-arrange"]').click(); await p.waitForTimeout(200);
    await p.S('[data-action="list-move"][data-dir="1"]').first().click(); await p.waitForTimeout(300);
    const after = await names();
    eq(after[1], first, "moved down one");
    eq(await p.evaluate(() => D.settings.list_order.length > 1), true, "order saved for the family");
    await p.S('select[data-key="list_default"]').selectOption("none"); await p.waitForTimeout(300);
    await p.S('[data-action="list-arrange"]').click(); await p.waitForTimeout(200);
    await p.tab("home"); await p.tab("lists");
    eq(await p.S(".lists section h2").textContent(), "Pick a list", "no list opens when set to None");
    const id = await p.evaluate(() => el.orderedLists()[1].id);
    await p.evaluate((id) => { el.settings.list_default = id; }, id);
    await p.tab("home"); await p.tab("lists");
    eq(await p.evaluate(() => el.ui.list), id, "opens the chosen list");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },
  async weather_here(browser, base) {
    const p = await open(browser, base, { ctx: { geolocation: { latitude: 35.1983, longitude: -111.6513 }, permissions: ["geolocation"] } });
    await p.evaluate(() => { el.ui.alertPop = null; clearInterval(el._alertTimer); });
    await p.tab("weather");
    await p.S('[data-action="wx-where"][data-where="here"]').click(); await p.waitForTimeout(800);
    const page = (await text(p.S(".wxtab")))[0] || "";
    check(page.includes("Open-Meteo · 📍 Flagstaff, Arizona") && page.includes("28°"), `weather for here: ${page.slice(0, 300)}`);
    eq(await p.evaluate(() => window.HERECALLS.at(-1).map((v) => Math.round(v))), [35, -112], "sent the screen's location");
    check((await p.S("header .weather").textContent()).includes("28°"), "header shows the weather here");
    const extra = await p.evaluate(() => calls.filter((c) => c.type === "skylight/weather/extra").at(-1));
    check(extra && Math.round(extra.lat) === 35, `extras follow the screen: ${JSON.stringify(extra)}`);
    eq(await p.evaluate(() => localStorage.getItem("skylight.weatherWhere")), "here", "remembered on this screen only");
    await p.S('[data-action="wx-where"][data-where="home"]').click(); await p.waitForTimeout(500);
    check(!(await text(p.S(".wxtab")))[0].includes("Flagstaff"), "back to home weather");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },
  async weather_here_denied(browser, base) {
    // Browser refuses location (no permission, or plain http): must show a message, not loop.
    const p = await open(browser, base);
    await p.evaluate(() => { el.ui.alertPop = null; clearInterval(el._alertTimer); window.GEO = 0;
      const g = navigator.geolocation.getCurrentPosition.bind(navigator.geolocation);
      navigator.geolocation.getCurrentPosition = (ok, fail, o) => { window.GEO++; fail({ code: 1, message: "denied" }); };
      window.RENDERS = 0; const r = el.render.bind(el); el.render = () => { window.RENDERS++; r(); }; });
    await p.tab("weather");
    await p.S('[data-action="wx-where"][data-where="here"]').click(); await p.waitForTimeout(3000);
    const [geo, renders] = await p.evaluate(() => [window.GEO, window.RENDERS]);
    check(geo <= 2 && renders < 20, `asked for location ${geo} times and redrew ${renders} times in 3 s`);
    const msg = (await text(p.S(".empty")))[0] || "";
    check(msg.includes("won't share its location"), `explains the problem: ${msg}`);
    await p.tab("home"); await p.waitForTimeout(1500);
    eq(await p.evaluate(() => window.GEO), geo, "other screens don't keep asking either");
    await p.tab("weather"); await p.S('[data-action="wx-here-retry"]').click(); await p.waitForTimeout(500);
    eq(await p.evaluate(() => window.GEO), geo + 1, "Try again asks once more");
    // The Home Assistant iPhone app doesn't pass location to pages: use where the app reported the phone.
    await p.evaluate(() => {
      window.hass.user = { ...(window.hass.user || {}), id: "u-alex", is_admin: true };
      window.hass.states["person.alex"] = { entity_id: "person.alex", state: "not_home",
        attributes: { friendly_name: "Alex", user_id: "u-alex", latitude: 35.1983, longitude: -111.6513 } };
      el.hass = window.hass;
    });
    await p.S('[data-action="wx-here-retry"]').click(); await p.waitForTimeout(800);
    const page = (await text(p.S(".wxtab")))[0] || "";
    check(page.includes("Flagstaff") && page.includes("your phone's location in Home Assistant"), `falls back to the phone's location: ${page.slice(-200)}`);
    eq(await p.evaluate(() => window.HERECALLS.at(-1).map((v) => Math.round(v))), [35, -112], "used the person's location");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },
  async hardening(browser, base) {
    // Odd calendar data and hostile text must never hide a calendar or run as HTML.
    const p = await open(browser, base, { at: "2026-10-31T20:00:00", ctx: { timezoneId: "America/Denver" } });
    const BAD = `<img src=x onerror="window.XSS=1">`;
    await p.evaluate((BAD) => {
      window.EVS["calendar.family"].push(
        { summary: "No end", start: { dateTime: "2026-10-31T21:00:00-06:00" }, uid: "ne" },
        { summary: "No start", end: { dateTime: "2026-10-31T22:00:00-06:00" }, uid: "ns" },
        { summary: "Garbage", start: { dateTime: "garbage" }, end: { dateTime: "garbage" }, uid: "gb" },
        { summary: "Early run", start: { dateTime: "2026-11-01T07:00:00-07:00" }, end: { dateTime: "2026-11-01T08:00:00-07:00" }, uid: "er" });
      D.members[0].avatar = BAD; D.members[0].color = "red\"onclick=\"window.XSS=1";
      D.chores[0].icon = BAD; D.settings.family_color = BAD;
      push(); el._eventsKey = ""; el._loadEvents();
    }, BAD);
    await wait(p, 1500);
    const vis = await p.evaluate(() => el.visibleEvents().map((e) => e.summary));
    check(vis.includes("Vacation") && vis.includes("No end") && !vis.includes("No start") && !vis.includes("Garbage"), `odd events handled, calendar still shown: ${JSON.stringify(vis.filter((s) => /Vacation|No |Garbage/.test(s)))}`);
    check(await p.evaluate(() => el.visibleEvents().find((e) => e.uid === "ne").end - el.visibleEvents().find((e) => e.uid === "ne").start === 3600000), "an event with no end lasts an hour");
    // The morning after clocks go back, 7:00 is drawn at 7, not 8.
    await p.evaluate(() => { el.ui.tab = "calendar"; el.ui.view = "day"; el.ui.anchor = new Date(2026, 10, 1); el.render(); });
    const top = await p.evaluate(() => [...el.shadowRoot.querySelectorAll(".tg-ev")].find((x) => x.textContent.includes("Early run"))?.style.top);
    eq(top, "calc(var(--h) * 7.000)", "event position on the day clocks change");
    for (const t of ["home", "chores", "settings"]) { await p.evaluate((t) => { el.ui.tab = t; el.render(); }, t); await wait(p, 100); }
    eq(await p.evaluate(() => window.XSS), undefined, "avatar/icon/color text never runs");
    eq(await p.evaluate(() => [el.members[0].avatar, el.members[0].color, el.settings.family_color]), ["img src=", "#4a7dff", "#ff9f43"], "display tokens cleaned on arrival");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },
  // Hour-by-hour chance of rain: a percentage under every hour (dim when low), and filled in from Open-Meteo
  // when the weather source's own hourly forecast has none.
  async hourly_rain_chance(browser, base) {
    const p = await open(browser, base, { width: 1300, height: 912 });
    await p.evaluate(() => { el.ui.tab = "weather"; el.render(); }); await p.waitForTimeout(800);
    const strip = async () => text(p.S(".whrow .wh .rain"));
    let r = await strip();
    check(r.length >= 20 && r.every((t) => /^💧\d+%$/.test(t)), `a chance of rain under every hour from the source (${r.slice(0, 4)})`);
    check(r[0] === "💧10%" && (await p.S(".whrow .wh .rain.low").count()) > 0, "low chances are shown, dimmed");
    eq(await p.S(".wtable tr:has(th:text-is('Rain chance'))").count(), 1, "the hourly table has the rain chance row");
    // a source without any chance of rain: Open-Meteo's hourly feed fills it in, and the card says so
    await p.evaluate(() => { el.wx.hourly.forEach((h) => { delete h.precipitation_probability; }); el.render(); }); await p.waitForTimeout(400);
    r = await strip();
    check(r.length >= 20 && r.every((t) => /^💧\d+%$/.test(t)), `filled in from Open-Meteo (${r.slice(0, 7)})`);
    check(r.slice(0, 3).every((t) => t === "💧5%") && r[3] === "💧45%", `the right hour gets the right chance (${r.slice(0, 7)})`);
    check((await text(p.S(".wcard h3 .wlegend"))).some((t) => t.includes("Open-Meteo")), "the card says where the chance comes from");
    eq(await p.S('svg[aria-label="Hourly precipitation"] rect').count(), 24, "a bar for every hour that has a chance");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  // Cook mode left alone: after an hour "Still cooking?" asks for a minute (any tap keeps it), then it closes.
  async cook_idle_timeout(browser, base) {
    const p = await open(browser, base, { width: 1300, height: 912 });
    await p.evaluate(() => el.openCook("r1")); await p.waitForTimeout(500);
    eq(await p.S(".cook .ckask").count(), 0, "no question while the recipe is fresh");
    await p.evaluate(() => { el._lastActivity = Date.now() - 59 * 60000; el._checkIdle(); }); await p.waitForTimeout(100);
    eq(await p.S(".cook .ckask").count(), 0, "59 minutes idle: still nothing");
    await p.evaluate(() => { el._lastActivity = Date.now() - 61 * 60000; el._checkIdle(); }); await p.waitForTimeout(100);
    eq(await p.S(".cook .ckask").count(), 1, "an hour idle: Still cooking? appears");
    check(/starts in \d+ seconds/.test((await text(p.S(".ckaskcard")))[0]), "with a countdown");
    await p.S('.ckaskbtns [data-action="cook-keep"]').click(); await p.waitForTimeout(100);
    eq(await p.evaluate(() => [el.shadowRoot.querySelectorAll(".cook .ckask").length, !!el.cook?.r]), [0, true], "Keep cooking dismisses it and the recipe stays");
    // ask again, touch nothing, and let the minute run out
    await p.evaluate(() => { el._lastActivity = Date.now() - 61 * 60000; el._checkIdle(); el.cook.got.add(0); el.cook.step = 1; }); await p.waitForTimeout(100);
    eq(await p.S(".cook .ckask").count(), 1, "asked again");
    // no answer for a minute: the screensaver comes on over the recipe, which is still there after a tap
    await p.evaluate(() => { el._hasPhotoSource = () => true; el._photoUrls = async () => [{ url: "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==" }]; });
    await p.evaluate(() => { el.cook.ask.until = Date.now() - 1; el._checkIdle(); }); await p.waitForTimeout(500);
    eq(await p.evaluate(() => [el.ui.saver, !!el.cook?.r, el.shadowRoot.querySelectorAll(".saver").length, el.shadowRoot.querySelectorAll(".cook .ckask").length]), [true, true, 1, 0], "screensaver on, recipe kept underneath, question gone");
    await p.evaluate(() => { el._lastActivity = Date.now() - 61 * 60000; el._checkIdle(); }); await p.waitForTimeout(100);
    eq(await p.S(".cook .ckask").count(), 0, "not asked again while the screensaver shows");
    await p.S(".saver").click(); await p.waitForTimeout(300);
    eq(await p.evaluate(() => [el.ui.saver, [...el.cook.got], el.cook.step, el.shadowRoot.querySelectorAll(".cook").length]), [false, [0], 1, 1], "a tap: screensaver gone, the recipe is right there with its ticks and step");
    // without a photo source there is nothing to rest on, so the recipe closes; reopening brings the ticks back
    await p.evaluate(() => { el._hasPhotoSource = () => false; el._lastActivity = Date.now() - 61 * 60000; el._checkIdle(); el.cook.ask.until = Date.now() - 1; el._checkIdle(); }); await p.waitForTimeout(200);
    eq(await p.evaluate(() => [!!el.cook, el.shadowRoot.querySelectorAll(".cook").length]), [false, 0], "no screensaver to show: cook mode closed instead");
    await p.evaluate(() => el.openCook("r1")); await p.waitForTimeout(500);
    eq(await p.evaluate(() => [[...el.cook.got], el.cook.step]), [[0], 1], "ticked ingredients and the step survive a reopen");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  // A planned meal can be moved to any day and meal from its dialog (the week grid can't be dragged into next week).
  async mealie_move_dialog(browser, base) {
    const p = await open(browser, base, { width: 1300, height: 912 });
    await p.tab("meals");
    const cell = p.S('.meal:not(.emptymeal)[data-slot="dinner"]').first();
    const from = await cell.getAttribute("data-date");
    await cell.click(); await p.waitForTimeout(300);
    eq(await p.S('.dialog [data-action="mealie-move-pick"]').count(), 1, "a planned meal offers Move");
    await p.S('.dialog [data-action="mealie-move-pick"]').first().click(); await p.waitForTimeout(300);
    eq(await p.evaluate(() => el.ui.dialog?.type), "mealmove", "the move dialog opens");
    eq((await text(p.S(".dialog .mvslots button.on")))[0], "🍝 Dinner", "the current meal is preselected");
    await p.S('.dialog [data-action="mealmove-slot"][data-slot="lunch"]').click(); await p.waitForTimeout(200);
    await p.S('.dialog [data-action="mealmove-month"][data-dir="1"]').click(); await p.waitForTimeout(200);
    const day = p.S(".dialog .jday:not(.other)").nth(9);
    const date = await day.getAttribute("data-date");
    check(date > from, `a day in next month (${date} after ${from})`);
    await day.click(); await p.waitForTimeout(500);
    const moves = await p.evaluate(() => window.MOVES || []);
    eq(moves.length === 1 ? [moves[0].date, moves[0].slot] : moves, [date, "lunch"], "moved to that day's lunch");
    eq(await p.evaluate(() => [el.ui.dialog, el.shadowRoot.querySelector(".dialog") ? 1 : 0]), [null, 0], "dialog closed");
    check(await p.evaluate((d) => !!el.shadowRoot.querySelector(`.meal[data-date="${d}"][data-slot="lunch"]`), date), "the grid jumped to the week it went to");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  // ✏️ Edit in cook mode: title, makes, description, ingredients and steps as plain text, saved back to Mealie.
  async recipe_edit(browser, base) {
    const p = await open(browser, base, { width: 1300, height: 912 });
    await p.evaluate(() => el.openCook("r1")); await p.waitForTimeout(500);
    const r = await p.evaluate(() => ({ name: el.cook.r.name, ings: el.cook.r.ingredients.map((i) => i.text), steps: el.cook.r.steps.map((s) => s.text) }));
    await p.S('.cook [data-action="recipe-edit"]').click(); await p.waitForTimeout(300);
    eq(await p.S(".cook .ckedit").count(), 1, "the editor replaces the recipe body");
    eq(await p.S(".cook #re-name").inputValue(), r.name, "title prefilled");
    const ingLines = (await p.S(".cook #re-ings").inputValue()).split("\n").filter((l) => l && !l.startsWith("#"));
    eq(ingLines, r.ings, "one ingredient per line");
    const stepParas = (await p.S(".cook #re-steps").inputValue()).split(/\n\s*\n/).filter((l) => l && !l.startsWith("#"));
    eq(stepParas, r.steps, "one step per paragraph");
    await p.evaluate(() => { el._lastActivity = Date.now() - 61 * 60000; el._checkIdle(); });
    eq(await p.S(".cook .ckask").count(), 0, "no Still cooking? while editing");
    await p.S(".cook #re-name").fill(`${r.name} Deluxe`);
    await p.S(".cook #re-ings").fill(`${ingLines.join("\n")}\n2 limes`);
    await p.S(".cook #re-steps").fill(`${stepParas.join("\n\n")}\n\n# Serve\nEat warm.`);
    await p.S('.cook [data-action="recipe-edit-save"]').click(); await p.waitForTimeout(800);
    const saved = await p.evaluate(() => (window.SAVES || [])[0]);
    check(saved && saved.name === `${r.name} Deluxe` && saved.ingredients.at(-1) === "2 limes" && saved.steps.slice(-2).join("|") === "# Serve|Eat warm.", `saved what was typed (${JSON.stringify(saved)})`);
    eq(await p.evaluate(() => [el.shadowRoot.querySelectorAll(".cook .ckedit").length, !!el.cook?.r]), [0, true], "back to the recipe after saving");
    await p.S('.cook [data-action="recipe-edit"]').click(); await p.waitForTimeout(200);
    await p.S('.cook [data-action="recipe-edit-cancel"]').click(); await p.waitForTimeout(200);
    eq(await p.evaluate(() => [el.shadowRoot.querySelectorAll(".cook .ckedit").length, (window.SAVES || []).length]), [0, 1], "cancel leaves the recipe alone");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  // Kiosk focus loss: a tap on a text box with no focus following (the window has no keyboard focus) is recorded,
  // a second one reloads the page, and a repeat soon after a reload presses the kiosk's Refresh button.
  async kiosk_focus_heal(browser, base) {
    const p = await open(browser, base, { width: 1536, height: 864, ctx: { hasTouch: true } });
    await p.evaluate(() => {
      localStorage.setItem("skylight.kbEntity", "switch.touchkio_kitchen_keyboard");
      window.hass.states["switch.touchkio_kitchen_keyboard"] = { state: "off", attributes: { friendly_name: "Kitchen Keyboard" } };
      window.hass.states["button.touchkio_kitchen_refresh"] = { state: "unknown", attributes: { friendly_name: "Kitchen Refresh" } };
      el.hass = { ...window.hass }; window.RELOADS = 0; el._reloadPage = () => { window.RELOADS++; };
      sessionStorage.removeItem("skylight.focusHeal");
    });
    await p.tab("lists");
    const box = p.S("#newitem").first();
    // a healthy tap: the box takes focus, nothing is recorded
    await box.tap(); await p.waitForTimeout(500);
    eq(await p.evaluate(() => [window.RELOADS, el._nofocus || 0]), [0, 0], "a tap that focuses the box is fine");
    // a second tap inside the box being typed in brings no new focus event, and that's not a failure
    await box.tap(); await p.waitForTimeout(500);
    eq(await p.evaluate(() => [window.RELOADS, el._nofocus || 0]), [0, 0], "re-tapping the active box is fine");
    // the window has lost keyboard focus: taps reach the box but no focus event ever follows
    await p.evaluate(() => { document.hasFocus = () => false; el.shadowRoot.activeElement?.blur(); });
    await box.dispatchEvent("pointerdown"); await p.waitForTimeout(500);
    eq(await p.evaluate(() => [window.RELOADS, el._nofocus]), [0, 1], "first dead tap is only recorded");
    await box.dispatchEvent("pointerdown"); await p.waitForTimeout(1800); // the reload waits 1.2 s so the toast can be read
    eq(await p.evaluate(() => window.RELOADS), 1, "second dead tap reloads the page");
    // right after a reload (marker in sessionStorage) it happens again: the kiosk's Refresh button is pressed instead
    await p.evaluate(() => { el._healAt = 0; sessionStorage.setItem("skylight.focusHeal", String(Date.now() - 30000)); });
    await box.dispatchEvent("pointerdown"); await p.waitForTimeout(500);
    await box.dispatchEvent("pointerdown"); await p.waitForTimeout(500);
    eq(await p.evaluate(() => [window.RELOADS, calls.filter((c) => c.svc === "button.press" && c.data.entity_id === "button.touchkio_kitchen_refresh").length]), [1, 1], "a repeat soon after a reload presses the kiosk's Refresh instead");
    // after the keyboard hides, the window keeping focus is checked: fine when it has focus, healed at once when not
    await p.evaluate(() => { document.hasFocus = () => true; el._healAt = 0; window.RELOADS = 0; el._kbShow(false); }); await p.waitForTimeout(2300);
    eq(await p.evaluate(() => window.RELOADS), 0, "focus kept after a hide: nothing to do");
    await p.evaluate(() => { document.hasFocus = () => false; el._healAt = 0; sessionStorage.removeItem("skylight.focusHeal"); el._kbShow(false); }); await p.waitForTimeout(3600);
    eq(await p.evaluate(() => window.RELOADS), 1, "focus lost after a hide: reloaded without waiting for a dead tap");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  // Chores that take turns between the kids, a one-tap "give to", and period scores coloured by the marks in Setup.
  async chore_rotation(browser, base) {
    // Sat Oct 17 2026, Sunday weeks: Dishes rotates Sam → Ava → Leo weekly from Oct 4, so Oct 11-17 is Ava's week.
    const p = await open(browser, base, { width: 1300, height: 912, at: "2026-10-17T12:00:00", setup: () => {
      D.chores.push({ id: "rot", member_id: "z", title: "Dishes", icon: "🍽️", repeat: "daily", completions: [], created: "2026-10-01", rotate: { every: "week", members: ["z", "c", "r"], start: "2026-10-04", offset: 0 } });
      push();
    } });
    await p.tab("chores");
    const colOf = async (title) => p.evaluate((t) => [...el.shadowRoot.querySelectorAll(".chores .ccol")].filter((c) => [...c.querySelectorAll(".ctoggle .ct")].some((b) => b.textContent.trim().startsWith(t))).map((c) => c.querySelector(".cname").textContent), title);
    eq(await colOf("Dishes"), ["Ava"], "this week it is Ava's");
    check((await p.S('.chores .ctoggle:has-text("Dishes") .rot').count()) === 1, "marked as taking turns");
    await p.evaluate(() => { el.ui.choreDay = new Date(2026, 9, 18); el.render(); }); await wait(p, 400);
    eq(await colOf("Dishes"), ["Leo"], "next week Leo's");
    await p.evaluate(() => { el.ui.choreDay = new Date(2026, 9, 10); el.render(); }); await wait(p, 400);
    eq(await colOf("Dishes"), ["Sam"], "last week Sam's");
    await p.evaluate(() => { el.ui.choreDay = new Date(2026, 9, 17); el.render(); }); await wait(p, 400);
    // Give to: open the editor from Ava's column and tap Sam
    await p.S('.chores .cedit[data-chore="rot"]').click(); await wait(p, 300);
    eq((await text(p.S(".giverow .give"))), ["⚾ Sam", "🎀 Leo"], "give-to offers the other kids in the rotation");
    eq(await p.S("#c-rotate").isChecked(), true, "the editor shows it takes turns");
    await p.S('.giverow .give[data-member="z"]').click(); await wait(p, 400);
    eq(await p.evaluate(() => el.ui.dialog), null, "one tap: editor closed");
    eq(await colOf("Dishes"), ["Sam"], "Sam has it this week");
    eq(await p.evaluate(() => D.chores.find((c) => c.id === "rot").rotate.offset), 2, "the rotation moved to Sam this week");
    await p.evaluate(() => { el.ui.choreDay = new Date(2026, 9, 24); el.render(); }); await wait(p, 400);
    eq(await colOf("Dishes"), ["Ava"], "and carries on: Ava next week");
    await p.evaluate(() => { el.ui.choreDay = new Date(2026, 9, 17); el.render(); }); await wait(p, 400);
    // A plain chore: give-to just moves it
    await p.S('.chores .cedit[data-chore="4"]').click(); await wait(p, 300);
    await p.S('.giverow .give[data-member="r"]').click(); await wait(p, 400);
    eq(await p.evaluate(() => D.chores.find((c) => c.title === "Put Away Dishes").member_id), "r", "a plain chore is simply Leo's now");
    // Make a new rotating chore in the editor: every 2 weeks between all three, starting with Leo
    await p.S('.chores [data-action="new-chore"][data-member="r"]').first().click(); await wait(p, 300);
    await p.S("#c-title").fill("Trash cans"); await p.S("#c-rotate").check(); await wait(p, 100);
    eq(await p.evaluate(() => el.shadowRoot.querySelector(".rotopts").hidden), false, "turn options appear");
    await p.S("#c-rot-every").selectOption("2weeks");
    await p.S('[data-action="save-chore"]').click(); await wait(p, 400);
    const made = await p.evaluate(() => D.chores.find((c) => c.title === "Trash cans"));
    eq([made.member_id, made.rotate.every, made.rotate.members, made.rotate.offset, made.rotate.start], ["r", "2weeks", ["z", "c", "r"], 2, "2026-10-17"], "saved with Leo first in the order shown");
    eq(await colOf("Trash cans"), ["Leo"], "Leo has it this period");
    // The All view lists it under whoever has it, with who's next
    await p.S('[data-action="chores-mode"][data-mode="all"]').click(); await wait(p, 300);
    check((await text(p.S('.allchores .ctoggle:has-text("Dishes") small'))).join(" ").includes("turns every week, then Ava"), "All view: turns every week, then Ava");
    await p.S('[data-action="chores-mode"][data-mode="day"]').click(); await wait(p, 300);
    // Scores: Sam's week so far has Dishes (7 days, none done) plus his 3 daily chores
    const score = async (name) => p.evaluate((n) => { const c = [...el.shadowRoot.querySelectorAll(".chores .ccol")].find((x) => x.querySelector(".cname").textContent === n); const s = c.querySelector(".cstars span"); return s ? [s.textContent, s.className] : null; }, name);
    await p.evaluate(() => { const c = D.chores.find((x) => x.id === "rot"); c.completions = ["2026-10-11", "2026-10-12", "2026-10-13", "2026-10-14", "2026-10-15", "2026-10-16"]; push(); }); await wait(p, 500);
    // Sam: Dishes 6 of 7 so far + 3 chores × 7 days none done = 6 of 28 → 21%
    eq(await score("Sam"), ["21% this week", "hlbad"], "red below 80");
    await p.evaluate(() => { D.settings.score_red = 20; D.settings.score_yellow = 25; push(); }); await wait(p, 500);
    eq(await score("Sam"), ["21% this week", "hlwarn"], "yellow once the marks move");
    await p.evaluate(() => { D.settings.score_yellow = 21; push(); }); await wait(p, 500);
    eq(await score("Sam"), ["21% this week", "hlgood"], "green at the yellow mark");
    await p.evaluate(() => { D.settings.score_period = "month"; push(); }); await wait(p, 600);
    eq((await score("Sam"))[0].endsWith("this month"), true, "scores count over the month when set so");
    await p.S('[data-action="chores-mode"][data-mode="progress"]').click(); await wait(p, 400);
    eq((await text(p.S(".progress .prow").first().locator(".pbar small"))), ["July", "August", "September", "This month"], "Progress: the last 4 months");
    check((await p.S(".pbar.hlgood, .pbar.hlwarn, .pbar.hlbad").count()) > 0, "Progress bars are coloured");
    await p.S('[data-action="chores-mode"][data-mode="day"]').click(); await wait(p, 300);
    await p.tab("settings");
    eq(await p.S('[data-key="score_period"]').inputValue(), "month", "Setup shows the period");
    eq(await p.S('[data-key="score_yellow"]').inputValue(), "21", "and the marks");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  // The screensaver goes away on any touch: a drift, a long press, a double tap; and that touch changes nothing underneath.
  async saver_touch(browser, base) {
    const p = await open(browser, base, { width: 1300, height: 912, ctx: { hasTouch: true }, setup: () => { D.photos = ["a.jpg"]; push(); } });
    await p.tab("chores");
    const cdp = await p.context().newCDPSession(p);
    const box = await p.S(".chores .ctoggle").first().boundingBox();
    const at = [box.x + box.width / 2, box.y + box.height / 2]; // a chore sits right under where the saver will be touched
    const finger = async (x, y, { dx = 0, dy = 0, hold = 60 } = {}) => {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (let i = 1; i <= 4; i++) { if (dx || dy) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + (dx * i) / 4, y: y + (dy * i) / 4 }] }); await p.waitForTimeout(hold / 4); }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await p.waitForTimeout(400);
    };
    for (const [name, o] of [["clean tap", {}], ["drifting 25px", { dx: 10, dy: 23 }], ["held 1.2 s", { hold: 1200 }], ["held and drifting", { hold: 900, dy: 18 }]]) {
      await p.evaluate(() => el.startSaver()); await p.waitForTimeout(400);
      eq(await p.evaluate(() => !!el.ui.saver && !!el.shadowRoot.querySelector(".saver")), true, `${name}: saver on`);
      await finger(at[0], at[1], o);
      eq(await p.evaluate(() => [!!el.ui.saver, el.shadowRoot.querySelectorAll(".saver").length]), [false, 0], `${name}: saver off`);
      eq(await p.evaluate(() => window.calls.filter((c) => c.type === "skylight/chore/toggle").length), 0, `${name}: the chore underneath was not touched`);
    }
    // the mouse (a laptop) too
    await p.evaluate(() => el.startSaver()); await p.waitForTimeout(400);
    await p.mouse.click(at[0], at[1]); await p.waitForTimeout(300);
    eq(await p.evaluate(() => [!!el.ui.saver, window.calls.filter((c) => c.type === "skylight/chore/toggle").length]), [false, 0], "mouse click: saver off, chore untouched");
    // and a tap right after is a normal tap again
    await p.waitForTimeout(800); await finger(at[0], at[1], {});
    eq(await p.evaluate(() => window.calls.filter((c) => c.type === "skylight/chore/toggle").length), 1, "the next tap works as usual");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  // Nothing left open keeps the screen lit all night, and nothing left open hides a pop-up's OK.
  async nothing_stuck(browser, base) {
    const p = await open(browser, base, { width: 1300, height: 912, at: "2026-10-17T20:00:00", setup: () => { D.photos = ["a.jpg"]; D.settings.screensaver_minutes = 10; push(); } });
    // 1) an editor left open: the screensaver still comes after the idle time, and the editor is gone under it
    await p.tab("calendar"); await p.S('[data-action="new-event"]').first().click(); await wait(p, 300);
    eq(await p.evaluate(() => el.ui.dialog?.type), "event", "event editor open");
    await p.evaluate(() => { el._lastActivity = Date.now() - 11 * 60000; }); await wait(p, 16000);
    eq(await p.evaluate(() => [!!el.ui.saver, el.ui.dialog]), [true, null], "idle with an editor open: screensaver on, editor closed");
    await p.evaluate(() => el.stopSaver()); await wait(p, 200);
    // 2) a pick list left open likewise
    await p.tab("settings"); await p.evaluate(() => { el.openPickList(el.shadowRoot.querySelector("select")); }); await wait(p, 200);
    eq(await p.evaluate(() => !!el.$pick.firstChild), true, "pick list open");
    await p.evaluate(() => { el._lastActivity = Date.now() - 11 * 60000; }); await wait(p, 16000);
    eq(await p.evaluate(() => [!!el.ui.saver, !!el.$pick.firstChild]), [true, false], "idle with a pick list open: screensaver on, list closed");
    await p.evaluate(() => el.stopSaver()); await wait(p, 200);
    // 3) a reminder while a recipe is open in cook mode: its OK is on top and works
    await p.evaluate(() => { el.cook = { r: { name: "Soup", ingredients: [], steps: [] }, key: "soup", got: new Set(), step: 0 }; el.$cook.innerHTML = '<div class="cook"><h1>Soup</h1></div>'; });
    await p.evaluate(() => window.remCb({ summary: "Piano", message: "Today at 8:30 PM", members: [], end: new Date(Date.now() + 3600000).toISOString() })); await wait(p, 300);
    const okBox = await p.S('.alertpop [data-action="reminder-dismiss"]').boundingBox();
    const onTop = await p.evaluate(([x, y]) => el.shadowRoot.elementFromPoint(x, y)?.closest("[data-action]")?.dataset.action, [okBox.x + okBox.width / 2, okBox.y + okBox.height / 2]);
    eq(onTop, "reminder-dismiss", "OK sits above the recipe");
    await p.S('.alertpop [data-action="reminder-dismiss"]').click(); await wait(p, 300);
    eq(await p.evaluate(() => (el.ui.reminderPop || []).length), 0, "and closes the reminder");
    await p.evaluate(() => { el.cook = null; el.$cook.innerHTML = ""; });
    // 4) a reminder while an editor is open: OK on top of the editor too
    await p.tab("calendar"); await p.S('[data-action="new-event"]').first().click(); await wait(p, 300);
    await p.evaluate(() => window.remCb({ summary: "Bath", message: "Today at 9:00 PM", members: [], end: new Date(Date.now() + 3600000).toISOString() })); await wait(p, 300);
    const ok2 = await p.S('.alertpop [data-action="reminder-dismiss"]').boundingBox();
    eq(await p.evaluate(([x, y]) => el.shadowRoot.elementFromPoint(x, y)?.closest("[data-action]")?.dataset.action, [ok2.x + ok2.width / 2, ok2.y + ok2.height / 2]), "reminder-dismiss", "OK sits above the editor");
    await p.S('.alertpop [data-action="reminder-dismiss"]').click(); await wait(p, 300);
    eq(await p.evaluate(() => [(el.ui.reminderPop || []).length, el.ui.dialog?.type]), [0, "event"], "closed; the editor is still there");
    await p.evaluate(() => el.closeDialog());
    // 5) night: the screensaver may cover a waiting reminder; a tap brings the reminder back, OK closes it, and the saver returns later
    await p.evaluate(() => { D.settings.night_start = "19:00"; D.settings.night_end = "06:00"; push(); }); await wait(p, 11000);
    await p.evaluate(() => window.remCb({ summary: "Trash", message: "Tomorrow (all day)", members: [], end: new Date(Date.now() + 12 * 3600000).toISOString() })); await wait(p, 300);
    await p.evaluate(() => { el._lastActivity = Date.now() - 11 * 60000; }); await wait(p, 16000);
    eq(await p.evaluate(() => [!!el.ui.saver, (el.ui.reminderPop || []).length]), [true, 1], "at night the screensaver covers the waiting reminder");
    await p.mouse.click(600, 400); await wait(p, 200);
    eq(await p.evaluate(() => [!!el.ui.saver, el.shadowRoot.querySelectorAll(".alertpop").length]), [false, 1], "a touch clears it and the reminder is there");
    await wait(p, 400); await p.S('.alertpop [data-action="reminder-dismiss"]').click(); await wait(p, 300);
    eq(await p.evaluate(() => (el.ui.reminderPop || []).length), 0, "OK closes it");
    // 6) a new version arriving reloads the screen once, never in a loop, and not while someone is in an editor
    await p.evaluate(() => { window.RELOADS = 0; el._reloadPage = () => { window.RELOADS++; }; });
    await p.S('[data-action="new-event"]').first().click(); await wait(p, 300);
    await p.evaluate(() => { D.version = "9.9.9"; push(); }); await wait(p, 500);
    eq(await p.evaluate(() => window.RELOADS), 0, "not while the editor is open");
    await p.evaluate(() => el.closeDialog()); await wait(p, 61000);
    eq(await p.evaluate(() => window.RELOADS), 1, "reloaded once the editor closed");
    await p.evaluate(() => { push(); push(); }); await wait(p, 61000);
    eq(await p.evaluate(() => window.RELOADS), 1, "and not again for the same version");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },
  // The keyboard self-heal stops reloading the screen once it is clear that reloading doesn't help.
  async heal_backoff(browser, base) {
    const p = await open(browser, base, { width: 1300, height: 912 });
    await p.evaluate(() => { window.RELOADS = 0; el._reloadPage = () => { window.RELOADS++; }; el.kbEntity = "switch.touchkio_kitchen_keyboard"; sessionStorage.clear(); });
    const heal = async () => { await p.evaluate(() => { el._healAt = 0; el._focusHeal("test"); }); await p.waitForTimeout(1400); return p.evaluate(() => window.RELOADS); };
    eq(await heal(), 1, "first heal reloads");
    eq(await heal(), 2, "second too");
    eq(await heal(), 3, "third too");
    eq(await heal(), 3, "the fourth within six hours gives up");
    eq(await heal(), 3, "and stays given up");
    await p.evaluate(() => { const old = Date.now() - 7 * 3600000; sessionStorage.setItem("skylight.focusHeals", JSON.stringify([old, old, old])); });
    eq(await heal(), 4, "six hours later it may try again");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  // A "put the keyboard away" button sits in the corner while the kiosk's keyboard is up, like a phone's.
  async kb_hide_button(browser, base) {
    const p = await open(browser, base, { width: 1536, height: 864 });
    const setKb = (state) => p.evaluate((st) => { el._hass.states["switch.touchkio_kitchen_keyboard"] = { state: st, attributes: {} }; el.hass = { ...el._hass }; }, state);
    await p.evaluate(() => { localStorage.setItem("skylight.kbEntity", "switch.touchkio_kitchen_keyboard"); el._kbEntity = undefined; });
    await setKb("off"); await p.waitForTimeout(100);
    eq(await p.S("#kbhide").count(), 0, "no button while the keyboard is down");
    await setKb("on"); await p.waitForTimeout(100);
    eq(await p.S("#kbhide").count(), 1, "the button appears when the keyboard comes up");
    await p.tab("lists"); await p.S("#newitem").focus();
    const before = await p.evaluate(() => window.calls.filter((c) => c.svc === "switch.turn_off").length);
    await p.S("#kbhide").click(); await p.waitForTimeout(300);
    eq(await p.evaluate(() => window.calls.filter((c) => c.svc === "switch.turn_off").length), before + 1, "tapping it asks the kiosk to hide its keyboard");
    eq(await p.evaluate(() => el.shadowRoot.activeElement?.id || null), null, "and leaves the text box");
    await setKb("off"); await p.waitForTimeout(100);
    eq(await p.S("#kbhide").count(), 0, "gone once the keyboard is down");
    await setKb("on"); await p.evaluate(() => el.startSaver()); await p.waitForTimeout(300);
    eq(await p.S("#kbhide").count(), 0, "never over the screensaver");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  // Christmas garlands in three corners from Dec 1 to Jan 6 (Seasonal accents on), behind everything: never over a word or a button.
  async festive_corners(browser, base) {
    let p = await open(browser, base, { width: 1536, height: 864, at: "2026-12-15T17:30:00", setup: () => { D.settings.seasonal = true; push(); } }); await wait(p, 300);
    eq(await p.evaluate(() => [...el.shadowRoot.querySelectorAll(".festive .fc img")].map((i) => i.getAttribute("src"))), Array(3).fill("/skylight_static/img/garland-1.png"), "the bundled holly corner unless chosen otherwise");
    check(await p.evaluate(() => { const i = el.shadowRoot.querySelector(".festive .fc img"); return i.complete && i.naturalWidth > 100; }), "and the picture really loads");
    await p.evaluate(() => { D.settings.garlands = "off"; push(); }); await wait(p, 300);
    eq(await p.S(".festive").count(), 0, "off when chosen");
    await p.evaluate(() => { D.settings.garlands = "image"; D.settings.garland_image = "/local/garland.png"; push(); }); await wait(p, 300);
    eq(await p.evaluate(() => [...el.shadowRoot.querySelectorAll(".festive .fc img")].map((i) => i.getAttribute("src"))), ["/local/garland.png", "/local/garland.png", "/local/garland.png"], "my own picture in three corners");
    await p.evaluate(() => { D.settings.garland_image = "javascript:alert(1)"; push(); }); await wait(p, 300);
    eq(await p.S(".festive").count(), 0, "only a picture Home Assistant serves");
    await p.evaluate(() => { D.settings.garlands = "sprig"; push(); }); await wait(p, 300);
    eq(await p.evaluate(() => [...el.shadowRoot.querySelectorAll(".festive .fc")].map((c) => c.className.replace("fc ", ""))), ["tr", "bl", "br"], "three corners at Christmas; not the clock's");
    eq(await p.evaluate(() => getComputedStyle(el.shadowRoot.querySelector(".festive")).pointerEvents), "none", "taps go straight through");
    const same = await p.evaluate(() => { const a = el.shadowRoot.querySelector(".festive"); el.render(); return a === el.shadowRoot.querySelector(".festive"); });
    eq(same, true, "the drawing is built once and kept across redraws");
    await p.tab("chores");
    const under = await p.evaluate(() => { // the bottom-right corner, where the garland is: what a finger would hit
      const e = el.shadowRoot.elementFromPoint(1500, 840); return e ? !!e.closest(".festive") : null; });
    eq(under, false, "a finger on the garland lands on the page under it");
    const covered = await p.evaluate(() => { // the garland never sits over a card: the card is on top
      const card = el.shadowRoot.querySelector(".chores .ccol:last-child"); const r = card.getBoundingClientRect();
      const e = el.shadowRoot.elementFromPoint(r.right - 10, r.bottom - 10); return e && (card.contains(e) ? "card" : e.className); });
    eq(covered, "card", "cards are above the garland");
    // Setup: the list offers the bundled pictures with a preview, my own picture, the drawing, or off
    await p.evaluate(() => { D.settings.garlands = "image"; D.settings.garland_image = "/skylight_static/img/garland-2.png"; push(); }); await wait(p, 300);
    await p.tab("settings"); await p.S('[data-action="setup-tab"][data-tab="screens"]').click(); await wait(p, 300);
    eq(await p.S('select[data-change="garland-pick"]').inputValue(), "/skylight_static/img/garland-2.png", "the list shows the chosen bundled picture");
    eq(await p.S(".garlandprev:not(.nyprev) img").getAttribute("src"), "/skylight_static/img/garland-2.png", "with a preview");
    await p.S('select[data-change="garland-pick"]').selectOption("custom"); await wait(p, 400);
    eq(await p.evaluate(() => [D.settings.garlands, D.settings.garland_image]), ["image", ""], "my own picture: a blank box to fill in");
    await p.S('select[data-change="garland-pick"]').selectOption("off"); await wait(p, 400);
    eq(await p.evaluate(() => D.settings.garlands), "off", "off");
    eq(p.errors, [], "no page errors");
    await p.context().close();
    for (const [when, on, want, why] of [["2027-01-03T12:00:00", true, 3, "still up on Jan 3"], ["2027-01-10T12:00:00", true, 0, "down after Jan 6"], ["2026-07-04T12:00:00", true, 0, "none in July"], ["2026-12-20T12:00:00", false, 0, "none when off"]]) {
      p = await open(browser, base, { width: 1536, height: 864, at: when, setup: on ? () => {} : () => { D.settings.garlands = "off"; push(); } }); await wait(p, 300);
      eq(await p.S(".festive .fc").count(), want, why);
      await p.context().close();
    }
  },

  // A pop-up nobody taps closes after the timeout: the screensaver may come back, the alert stays in the banner.
  async popup_timeout(browser, base) {
    const p = await open(browser, base, { width: 1300, height: 912, at: "2026-10-17T12:00:00", setup: () => { D.photos = ["a.jpg"]; push(); } });
    await p.evaluate(() => { clearInterval(el._alertTimer); el._popped = null; el.__seen = []; try { localStorage.removeItem("skylight.seenAlerts"); } catch (e) { /* storage off */ } el._checkNewAlerts(); el.render(); });
    eq(await p.S(".alertpop").count(), 1, "alert pop-up up");
    await wait(p, 19 * 60000);
    eq(await p.S(".alertpop").count(), 1, "still there after 19 minutes");
    await wait(p, 2 * 60000);
    eq(await p.S(".alertpop").count(), 0, "gone after 20 minutes without a tap");
    check((await p.evaluate(() => el._seenAlerts())).length === 1, "and counted as seen: it won't pop again");
    check(await p.evaluate(() => (el.alerts?.alerts || []).length > 0), "but still listed");
    await p.evaluate(() => { el._lastActivity = Date.now() - 3600000; el._checkIdle(); }); await wait(p, 400);
    eq(await p.evaluate(() => !!el.ui.saver), true, "the screensaver may come on again");
    await p.evaluate(() => el.stopSaver());
    // a reminder likewise
    await p.evaluate(() => window.remCb({ summary: "Dentist", message: "Today at 4:00 PM", members: [] })); await wait(p, 300);
    eq(await p.S(".remcard").count(), 1, "reminder pop-up up");
    await wait(p, 21 * 60000);
    eq(await p.S(".remcard").count(), 0, "closed after 20 minutes");
    // the timeout is a setting; 0 means never
    await p.evaluate(() => { D.settings.popup_timeout = 0; push(); }); await wait(p, 300);
    await p.evaluate(() => window.remCb({ summary: "Piano", message: "Today at 5:00 PM", members: [] })); await wait(p, 300);
    await wait(p, 90 * 60000);
    eq(await p.S(".remcard").count(), 1, "0 = never: still waiting after an hour and a half");
    await p.evaluate(() => { D.settings.popup_timeout = 2; push(); }); await wait(p, 3 * 60000);
    eq(await p.S(".remcard").count(), 0, "2 minutes: gone");
    eq(await p.evaluate(() => { el.ui.tab = "settings"; el.ui.setupTab = "weather"; el.render(); return el.shadowRoot.querySelector('input[data-key="popup_timeout"]')?.value; }), "2", "the setting is in Setup → Weather");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  // Stuck on "Reconnecting…" for five minutes while Home Assistant answers plain requests: the screen reloads itself.
  async conn_watchdog(browser, base) {
    const p = await open(browser, base, { width: 1300, height: 912, at: "2026-10-17T12:00:00" });
    // _reloadNow is the actual navigation; everything before it (probe first, wait for an answer) runs for real
    await p.evaluate(() => { window.RELOADS = 0; el._reloadNow = () => { window.RELOADS++; el._reloadWanted = false; el.render(); }; /* (the page would be gone) */ window.__up = true; window.fetch = async () => { if (!window.__up) throw new Error("down"); return { ok: true }; }; });
    await p.evaluate(() => el._onConnLost()); await wait(p, 11000);
    eq(await p.S(".connbar").count(), 1, "banner after 10 s");
    check((await text(p.S(".connbar button")))[0].includes("Reload"), "with a readable Reload button");
    // its tap runs on the finger lifting, like a chore tick: no browser click needed
    const tapBanner = () => p.evaluate(() => { const b = el.shadowRoot.querySelector(".connbar button"); const r = b.getBoundingClientRect(); const o = { bubbles: true, composed: true, isPrimary: true, pointerId: 7, pointerType: "touch", clientX: r.left + 5, clientY: r.top + 5 }; b.dispatchEvent(new PointerEvent("pointerdown", o)); window.dispatchEvent(new PointerEvent("pointerup", o)); });
    await tapBanner(); await wait(p, 200);
    eq(await p.evaluate(() => window.RELOADS), 1, "the Reload button reloads on the finger lifting (Home Assistant answers)"); await p.evaluate(() => { window.RELOADS = 0; });
    // Reload while nothing answers: no reload (the kiosk would show its own error page instead of this one);
    // the banner says it's waiting, and the reload comes once Home Assistant answers
    await wait(p, 500); // (a second tap on the same button within 300 ms counts as the same tap)
    await p.evaluate(() => { window.__up = false; }); await tapBanner(); await wait(p, 200);
    eq(await p.evaluate(() => window.RELOADS), 0, "Reload with no answer: no reload yet");
    check((await text(p.S(".connbar")))[0].includes("Reloading as soon as Home Assistant answers"), "the banner says it's waiting for an answer");
    check((await text(p.S(".connbar")))[0].includes("isn't answering yet"), "and that nothing answered");
    await wait(p, 25000);
    eq(await p.evaluate(() => window.RELOADS), 0, "still no reload while nothing answers");
    await p.evaluate(() => { window.__up = true; }); await wait(p, 11000);
    eq(await p.evaluate(() => window.RELOADS), 1, "reloaded within 10 s of Home Assistant answering"); await p.evaluate(() => { window.RELOADS = 0; });
    // Stop cancels the wait
    await wait(p, 500);
    await p.evaluate(() => { window.__up = false; }); await tapBanner(); await wait(p, 200);
    check((await text(p.S(".connbar button")))[0].includes("Stop"), "a Stop button while waiting");
    await wait(p, 500); await tapBanner(); await wait(p, 200);
    check((await text(p.S(".connbar button")))[0].includes("Reload"), "Stop: back to the plain banner");
    await p.evaluate(() => { window.__up = true; }); await wait(p, 12000);
    eq(await p.evaluate(() => window.RELOADS), 0, "nothing reloads after Stop");
    // the watchdog: nothing in the first five minutes, then a reload once a plain request is answered
    await wait(p, 3 * 60000);
    eq(await p.evaluate(() => window.RELOADS), 0, "no reload in the first five minutes");
    await wait(p, 90000); // (the stub keeps the page, so a minute later the watchdog would probe again)
    eq(await p.evaluate(() => window.RELOADS), 1, "reloaded once Home Assistant answered a plain request after five minutes");
    // Home Assistant really down: no reload, the page keeps showing what was here
    await p.evaluate(() => { window.RELOADS = 0; window.__up = false; el._probedAt = 0; }); await wait(p, 3 * 60000);
    eq(await p.evaluate(() => window.RELOADS), 0, "nothing answers: no reload (the kiosk would show its own error page instead of this one)");
    eq(await p.S(".connbar").count(), 1, "the banner stays");
    // back: banner gone, no reload
    await p.evaluate(() => { window.__up = true; el._onConnBack(); }); await wait(p, 6 * 60000);
    eq(await p.evaluate(() => [window.RELOADS, el.shadowRoot.querySelectorAll(".connbar").length]), [0, 0], "reconnected on its own: no reload, no banner");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  async event_pending_placeholder(browser, base) {
    // Google Calendar can take minutes to hand a new event back: it shows at once, dimmed with ⏳, can't be
    // opened half-saved, and goes away when the real one arrives.
    const p = await open(browser, base, { width: 1300, height: 912, at: "2026-10-17T12:00:00" });
    await p.evaluate(() => { window.CAL_LAG = true; });
    await p.tab("calendar"); await p.S('[data-action="new-event"]').first().click(); await wait(p, 300);
    await p.S("#ev-title").fill("Orthodontist"); await p.S('[data-action="save-event"]').click(); await wait(p, 800);
    eq(await p.evaluate(() => el.events.filter((e) => e.pending).map((e) => e.summary)), ["⏳ Orthodontist"], "the saved event shows at once as a placeholder");
    check((await p.evaluate(() => el.shadowRoot.querySelector(".content").textContent)).includes("⏳ Orthodontist"), "on the screen");
    await p.locator("skylight-panel").locator('[data-action="open-event"]', { hasText: "⏳ Orthodontist" }).first().click(); await wait(p, 300);
    eq(await p.evaluate(() => el.ui.dialog), null, "a placeholder doesn't open the editor");
    check((await p.evaluate(() => el.shadowRoot.querySelector(".toast")?.textContent || "")).includes("on its way"), "it says it's on its way");
    // the real event arrives: the placeholder goes, the event is there once
    await p.evaluate(() => { window.CREATED.forEach((c) => { c.lag = false; }); el._eventsKey = ""; return el._loadEvents(); }); await wait(p, 300);
    eq(await p.evaluate(() => el.events.filter((e) => /Orthodontist/.test(e.summary)).map((e) => [e.summary, !!e.pending])), [["Orthodontist", false]], "replaced by the real one");
    // one that never arrives is dropped after half an hour
    await p.evaluate(() => { window.CAL_LAG = true; el._pendingEvents.push({ entity: "calendar.family", at: Date.now() - 31 * 60000, ev: { summary: "Ghost", start: { date: "2026-10-18" }, end: { date: "2026-10-19" } } }); el._eventsKey = ""; return el._loadEvents(); }); await wait(p, 300);
    eq(await p.evaluate(() => el.events.filter((e) => e.pending).length), 0, "a placeholder older than 30 minutes is dropped");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  async dialog_keeps_typing(browser, base) {
    // A tap beside a dialog with something typed in it keeps the dialog (a Mealie note was lost that way).
    const p = await open(browser, base);
    await p.tab("meals");
    await p.S('.meal[data-slot="lunch"]').first().click(); await p.waitForTimeout(300);
    await p.S("details summary").click();
    await p.S("#mealie-note").fill("Leftovers from Sunday");
    await p.mouse.click(5, 5); await p.waitForTimeout(300);
    eq(await p.S(".dialog").count(), 1, "a tap outside keeps the dialog with typing in it");
    eq(await p.S("#mealie-note").inputValue(), "Leftovers from Sunday", "and the typing");
    check((await text(p.S(".discardbar")))[0]?.includes("isn't saved"), "it asks: keep editing or discard");
    await p.S('[data-action="dialog-keep"]').click(); await p.waitForTimeout(200);
    eq([await p.S(".discardbar").count(), await p.S("#mealie-note").inputValue()], [0, "Leftovers from Sunday"], "Keep editing: the typing stays");
    await p.mouse.click(5, 5); await p.waitForTimeout(300);
    await p.S('[data-action="dialog-discard"]').click(); await p.waitForTimeout(300);
    eq(await p.S(".dialog").count(), 0, "Discard closes it without saving");
    eq(await p.evaluate(() => window.calls.filter((c) => c.type === "skylight/mealie/set" && c.note_title).length), 0, "nothing was saved");
    await p.S('.meal[data-slot="lunch"]').first().click(); await p.waitForTimeout(300);
    await p.S("details summary").click(); await p.S("#mealie-note").fill("Leftovers from Sunday");
    await p.S('[data-action="mealie-note"]').click(); await p.waitForTimeout(500);
    await p.mouse.click(5, 5); await p.waitForTimeout(300);
    eq(await p.S(".dialog").count(), 0, "once saved, a tap outside closes it");
    // a search box alone doesn't hold the dialog open
    await p.S('.meal[data-slot="lunch"]').first().click(); await p.waitForTimeout(300);
    await p.S("#mealie-q").fill("taco"); await p.waitForTimeout(500);
    await p.mouse.click(5, 5); await p.waitForTimeout(300);
    eq(await p.S(".dialog").count(), 0, "search text doesn't count");
    // the event editor too
    await p.tab("calendar"); await p.S('[data-action="new-event"]').first().click(); await p.waitForTimeout(300);
    await p.S("#ev-title").fill("Piano");
    await p.mouse.click(5, 5); await p.waitForTimeout(300);
    eq(await p.evaluate(() => el.ui.dialog?.type), "event", "the event editor keeps its typing too");
    await p.S('.dialog [data-action="close"]').first().click(); await p.waitForTimeout(300);
    eq(await p.evaluate(() => el.ui.dialog), null, "its own Cancel still closes it");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  async mealie_servings_notes_recent(browser, base) {
    // Servings set when a recipe is added go with it to the week, Today and cook mode; notes can be edited;
    // the newest recipes are listed with when they arrived.
    const p = await open(browser, base);
    await p.evaluate(() => { window.MEALS.push({ id: 50, date: window.MEALS[0].date, slot: "lunch", title: "Leftovers", text: "", recipe: null, servings: null }); });
    await p.tab("meals"); await p.evaluate(() => { el._mealieKey = ""; return el._loadMealie(); }); await p.waitForTimeout(200);
    const date = await p.evaluate(() => window.MEALS[0].date);
    // the newest recipes, before any search
    await p.S(`.meal[data-date="${date}"][data-slot="breakfast"]`).click(); await p.waitForTimeout(500);
    const recent = await text(p.S("#mealie-recent .rcardmini"));
    check(recent.length === 6 && /added 2 min ago/.test(recent[0]), `the newest recipes with when they arrived: ${recent.slice(0, 2)}`);
    await p.S("#mealie-q").fill("taco"); await p.waitForTimeout(500);
    eq(await p.S("#mealie-recent .rcardmini").count(), 0, "they step aside for search results");
    // add with servings
    await p.S("#mealie-serv").fill("8");
    await p.S('#mealie-results [data-action="mealie-add"]').first().click(); await p.waitForTimeout(600);
    eq(await p.evaluate(() => window.SETS.at(-1).servings), 8, "the servings go with the recipe");
    check((await text(p.S(".mplan.planned small")))[0].includes("Making 8 servings"), "the plan says how many");
    // view it: cook mode opens scaled (the fake recipe makes 4)
    await p.S('.mplan.planned .grow[data-action="view-recipe"]').first().click(); await p.waitForTimeout(600);
    const ing = await text(p.S(".ckii"));
    check(ing[0].startsWith("3 pounds") && ing[2].startsWith("2 onions"), `cook mode starts at 8 servings: ${ing.slice(0, 3)}`);
    check((await text(p.S(".ckserv")))[0].includes("recipe makes 4"), "and says what the recipe makes");
    await p.evaluate(() => el.closeCook());
    check((await text(p.S(`.meal[data-date="${date}"][data-slot="breakfast"]`)))[0].includes("🍽 8"), "the week shows it");
    // change it on a planned recipe (today's dinner)
    await p.S(`.meal[data-date="${date}"][data-slot="dinner"]`).click(); await p.waitForTimeout(300);
    await p.S('.mservrow input').first().fill("6"); await p.S('.mservrow input').first().dispatchEvent("change"); await p.waitForTimeout(400);
    eq(await p.evaluate(() => window.SERVS.at(-1)), { type: "skylight/mealie/servings", mealplan_id: 7, date, servings: 6, id: await p.evaluate(() => window.SERVS.at(-1).id) }, "changed on the planned meal");
    await p.S('.dialog [data-action="close"]').last().click(); await p.waitForTimeout(200);
    // a note: edit it
    await p.S(`.meal[data-date="${date}"][data-slot="lunch"]`).click(); await p.waitForTimeout(300);
    await p.S('[data-action="mealie-note-edit"]').last().click(); await p.waitForTimeout(200);
    await p.S("#mn-title").fill("Leftovers: chili"); await p.S("#mn-text").fill("bottom shelf");
    await p.mouse.click(5, 5); await p.waitForTimeout(300);
    eq(await p.S("#mn-title").inputValue(), "Leftovers: chili", "a half-edited note survives a tap outside");
    await p.S('.noteedit [data-action="mealie-note-save"]').click(); await p.waitForTimeout(500);
    const ed = await p.evaluate(() => window.NOTEEDITS.at(-1));
    eq([ed.mealplan_id, ed.title, ed.text], [50, "Leftovers: chili", "bottom shelf"], "the note is changed in Mealie");
    check((await text(p.S(".mplan.planned b"))).some((b) => b.includes("Leftovers: chili")), "and shows changed");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  async no_clicks(browser, base) {
    // The kitchen screen's browser once made no clicks at all after the screensaver was cleared (11 Dec 2026):
    // touches arrived, clicks never did, and only chore ticks worked. Every button must work from the touch alone,
    // and nothing may run twice when the browser's click does come.
    const p = await open(browser, base, { width: 1300, height: 912, at: "2026-10-17T12:00:00", ctx: { hasTouch: true } });
    const cdp = await p.context().newCDPSession(p);
    const tap = async (x, y, hold = 60) => { await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] }); await p.waitForTimeout(hold); await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await p.waitForTimeout(450); };
    const at = (sel, text) => p.evaluate(([s, t]) => { const e = [...el.shadowRoot.querySelectorAll(s)].find((x) => x.getClientRects().length && (!t || x.textContent.includes(t))); if (!e) return null; e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }, [sel, text || ""]);
    const tapOn = async (sel, text) => { const c = await at(sel, text); check(!!c, `on screen: ${sel} ${text || ""}`); await tap(c[0], c[1]); };
    for (const clicks of [false, true]) {
      const label = clicks ? "with clicks" : "without clicks";
      await p.evaluate((on) => { window.__noclick?.(); if (!on) { const f = (e) => { if (e.isTrusted) { e.stopImmediatePropagation(); e.preventDefault(); } }; window.addEventListener("click", f, true); window.__noclick = () => window.removeEventListener("click", f, true); } else window.__noclick = null; el.closeDialog(); el.ui.tab = "home"; el.render(); window.RUNS = []; if (!el.__wrapped) { el.__wrapped = true; const r = el._run.bind(el); el._run = (a, x) => { window.RUNS.push(a); return r(a, x); }; } }, clicks);
      await p.waitForTimeout(300);
      await tapOn('[data-action="tab"][data-tab="calendar"]');
      eq(await p.evaluate(() => el.ui.tab), "calendar", `${label}: a tab`);
      await tapOn('[data-action="new-event"]');
      eq(await p.evaluate(() => el.ui.dialog?.type), "event", `${label}: + Event opens the editor`);
      // a select opens the screen's own list, and a choice in it is taken
      const selC = await at("#ev-cal");
      if (selC && await p.evaluate(() => el.pickInApp)) {
        await tap(selC[0], selC[1]);
        eq(await p.evaluate(() => !!el.$pick.firstChild), true, `${label}: a drop-down opens its list`);
        const want = await p.evaluate(() => [...el.shadowRoot.querySelectorAll("#pick .pickopts button")].find((b) => !b.classList.contains("on"))?.dataset.pick);
        const c = await p.evaluate((v) => { const b = [...el.shadowRoot.querySelectorAll("#pick .pickopts button")].find((x) => x.dataset.pick === v); const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }, want);
        await tap(c[0], c[1]);
        eq(await p.evaluate(() => [!!el.$pick.firstChild, el.shadowRoot.getElementById("ev-cal").value]), [false, want], `${label}: the choice is taken`);
      }
      // a tap inside the dialog (not on a button) doesn't close it; its Cancel does
      await tapOn(".dialog h2");
      eq(await p.evaluate(() => el.ui.dialog?.type), "event", `${label}: a tap on the dialog's title leaves it open`);
      await tapOn('.dialog [data-action="close"]');
      eq(await p.evaluate(() => el.ui.dialog), null, `${label}: Cancel closes it`);
      // chores still tick
      await tapOn('[data-action="tab"][data-tab="chores"]');
      const before = await p.evaluate(() => JSON.stringify(D.chores.map((x) => x.completions)));
      await tapOn('[data-action="toggle-chore"]'); await p.waitForTimeout(300);
      check(before !== await p.evaluate(() => JSON.stringify(D.chores.map((x) => x.completions))), `${label}: a chore ticks`);
      // nothing ran twice
      const runs = await p.evaluate(() => window.RUNS);
      eq(runs.filter((a) => a === "new-event").length, 1, `${label}: + Event ran once (${runs.join(",")})`);
      // a scroll that starts on a button isn't a tap
      await p.evaluate(() => { window.RUNS = []; });
      const c = await at('[data-action="tab"][data-tab="meals"]');
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: c[0], y: c[1], id: 1 }] });
      for (let k = 1; k <= 5; k++) { await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: c[0], y: c[1] - k * 12, id: 1 }] }); await p.waitForTimeout(16); }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await p.waitForTimeout(400);
      eq(await p.evaluate(() => window.RUNS), [], `${label}: a drag that starts on a button doesn't press it`);
    }
    // Taps in quick succession each run: nothing waits between touches (the late-click window only drops the
    // browser's own leftover click from a touch that already ran).
    await p.evaluate(() => { window.__noclick?.(); window.__noclick = null; el.closeDialog(); return el.openCook("r1"); }); await p.waitForTimeout(600);
    const plus = await at('[data-action="cook-serv"][data-d="1"]');
    const s0 = await p.evaluate(() => el.cook.servings);
    const plusAt = () => p.evaluate(() => { const r = el.$cook.querySelector('[data-action="cook-serv"][data-d="1"]').getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top)]; });
    const where0 = await plusAt();
    for (let k = 0; k < 5; k++) { await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: plus[0], y: plus[1], id: 1 }] }); await p.waitForTimeout(40); await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await p.waitForTimeout(110); }
    await p.waitForTimeout(500);
    eq(await p.evaluate(() => el.cook.servings) - s0, 5, "five taps on + in under a second: five more servings");
    eq(await plusAt(), where0, "+ stayed where it was (the next tap lands on it again)");
    await p.evaluate(() => el.closeCook());
    // A touch's own click can come late on a slow machine (more than 0.7 s in CI): it's ignored for 2 s, a
    // mouse's click never is, and a click the page makes itself never is.
    const late = await p.evaluate(async () => { el._tapClickUntil = Date.now() + 2000; const touch = { isTrusted: true, pointerType: "touch" };
      const r = [el._touchLate(touch), el._touchLate({ isTrusted: true, pointerType: "mouse" }), el._touchLate({ isTrusted: false, pointerType: "" })];
      await new Promise((ok) => setTimeout(ok, 1500)); r.push(el._touchLate(touch)); await new Promise((ok) => setTimeout(ok, 700)); r.push(el._touchLate(touch)); return r; });
    eq(late, [true, false, false, true, false], "a touch's late click is ignored for 2 s, a mouse's never");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  async saver_layer_waits_for_lift(browser, base) {
    // The touch that clears the screensaver: the layer hides at once and lets touches through, and is removed
    // only once the finger lifts; the screen underneath is redrawn.
    const p = await open(browser, base, { width: 1300, height: 912, at: "2026-10-17T21:00:00", ctx: { hasTouch: true }, setup: () => { D.photos = ["a.jpg", "b.jpg"]; push(); } });
    await p.evaluate(() => el.startSaver()); await p.waitForTimeout(600);
    eq(await p.evaluate(() => !!el.ui.saver && !!el.$saver.firstChild), true, "screensaver on");
    const cdp = await p.context().newCDPSession(p);
    await p.evaluate(() => { window.R0 = performance.now(); window.RENDERED = 0; const r = el._render.bind(el); el._render = () => { window.RENDERED++; return r(); }; });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 640, y: 450, id: 1 }] }); await p.waitForTimeout(200);
    eq(await p.evaluate(() => [el.ui.saver, !!el.$saver.firstChild, el.$saver.style.visibility, el.$saver.style.pointerEvents]), [false, true, "hidden", "none"], "finger down: hidden, still there, lets touches through");
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await p.waitForTimeout(700);
    eq(await p.evaluate(() => [!!el.$saver.firstChild, el.$saver.style.visibility]), [false, ""], "finger up: gone");
    check(await p.evaluate(() => window.RENDERED > 0), "the screen underneath was redrawn");
    // it comes back cleanly
    await p.evaluate(() => el.startSaver()); await p.waitForTimeout(600);
    eq(await p.evaluate(() => [!!el.$saver.firstChild, el.$saver.style.visibility]), [true, ""], "the next screensaver shows");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  async touch_stuck_reloads(browser, base) {
    // A touch whose lift never came while the screen is tapped again and again: three times in two minutes
    // and the page reloads (once Home Assistant answers).
    const p = await open(browser, base, { width: 1300, height: 912, at: "2026-10-17T12:00:00" });
    await p.evaluate(() => { window.RELOADS = []; el._reloadPage = (why) => window.RELOADS.push(why); });
    const down = (id) => p.evaluate((i) => el._stuckCheck({ pointerType: "touch", pointerId: i }), id);
    await down(1); await down(2); await p.evaluate(() => el._downs.delete(2)); // normal taps
    eq(await p.evaluate(() => window.RELOADS), [], "ordinary taps: nothing");
    await p.evaluate(() => { el._downs.set(1, Date.now() - 11000); }); // finger 1 never lifted
    await down(3); await p.evaluate(() => el._downs.delete(3)); await down(4); await p.evaluate(() => el._downs.delete(4));
    eq(await p.evaluate(() => window.RELOADS), [], "two taps past a stuck touch: not yet");
    await down(5);
    eq(await p.evaluate(() => window.RELOADS), ["touch stuck"], "the third reloads");
    // the weather source's own list of forecasts is respected (no error in Home Assistant's log)
    const asked = await p.evaluate(async () => { const n0 = window.calls.length; const e = Object.keys(el._hass.states).find((k) => k.startsWith("weather.")); el._hass.states[e] = { ...el._hass.states[e], attributes: { ...el._hass.states[e].attributes, supported_features: 3 } }; const r = await el._forecastType(e, "twice_daily"); return [r, window.calls.slice(n0).filter((c) => c.service === "get_forecasts").length]; });
    eq(asked, [null, 0], "no twice-daily request to a weather entity without it");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  async keyboard_keeps_box_in_sight(browser, base) {
    // An on-screen keyboard that shrinks the window (the kiosk's does) must not hide the box being typed in;
    // a text box tap that brought no focus, while the window has it, is focused directly instead of a reload.
    const p = await open(browser, base, { width: 1536, height: 864, ctx: { hasTouch: true } });
    await p.tab("meals");
    await p.S('.meal[data-slot="lunch"]').first().click(); await p.waitForTimeout(400);
    await p.S("details summary").click(); await p.waitForTimeout(200);
    await p.S("#mealie-url").focus(); await p.waitForTimeout(400);
    await p.setViewportSize({ width: 1536, height: 420 }); await p.waitForTimeout(900); // the keyboard opens
    const r = await p.evaluate(() => { const b = el.shadowRoot.getElementById("mealie-url").getBoundingClientRect(); return [Math.round(b.top), Math.round(b.bottom), window.innerHeight]; });
    check(r[0] >= 0 && r[1] <= r[2], `the box being typed in is in sight above the keyboard: ${r}`);
    await p.setViewportSize({ width: 1536, height: 864 }); await p.waitForTimeout(300);
    // a redraw while typing (a meal saved, the keyboard switch reporting in) keeps the box and the cursor
    await p.S("#mealie-url").fill("https://example.com/soup");
    const kept = await p.evaluate(() => { const u = el.shadowRoot.getElementById("mealie-url"); u.focus(); u.setSelectionRange(8, 8); el.renderDialog(); const n = el.shadowRoot.getElementById("mealie-url"); return [n !== u, el.shadowRoot.activeElement?.id, n.value, n.selectionStart]; });
    eq(kept, [true, "mealie-url", "https://example.com/soup", 8], "redrawn while typing: same box focused, text and cursor kept");
    await p.evaluate(() => el.closeDialog());
    // a tap on a text box that brought no focus (the browser made no click for it): focused directly
    await p.evaluate(() => { localStorage.setItem("skylight.kbEntity", "switch.touchkio_kitchen_keyboard"); window.RELOADS = 0; el._reloadPage = () => { window.RELOADS++; }; el._focusHeal = () => { window.RELOADS++; }; });
    await p.S('.meal[data-slot="lunch"]').first().click(); await p.waitForTimeout(400);
    await p.S('[data-action="close"].primary, .dialog .actions .primary').first().focus();
    for (let k = 0; k < 2; k++) {
      await p.evaluate(() => { const q = el.shadowRoot.getElementById("mealie-q"); q.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true, pointerType: "touch", isPrimary: true })); });
      await p.waitForTimeout(500);
      eq(await p.evaluate(() => el.shadowRoot.activeElement?.id), "mealie-q", `dead tap ${k + 1}: the box is focused anyway`);
      await p.S('.dialog .actions .primary').first().focus();
    }
    eq(await p.evaluate(() => window.RELOADS), 0, "no reload while the window has focus");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  async setup_rows_not_squeezed(browser, base) {
    // Every checkbox row in Setup: the tick keeps its own small size and the text gets the room (a stretched
    // tick squeezed "Hide Home Assistant's sidebar for non-admin users" to one word a line, 19 Dec 2026).
    for (const [w, h] of [[1536, 864], [1024, 768]]) {
      const p = await open(browser, base, { width: w, height: h });
      await p.evaluate(() => { el.ui.tab = "settings"; el.ui.setupTab = "all"; el.render(); }); await p.waitForTimeout(400);
      const bad = await p.evaluate(() => [...el.shadowRoot.querySelectorAll("label.inline")].filter((l) => l.getClientRects().length).map((l) => {
        const box = l.querySelector(":scope > input[type=checkbox]"); if (!box) return null;
        const text = [...l.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(" ").trim();
        const range = document.createRange(); range.selectNodeContents(l); const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
        const bw = box.getBoundingClientRect().width;
        return bw > 40 || (text.split(/\s+/).length >= 4 && lines > 3) ? `${text.slice(0, 40)} (tick ${Math.round(bw)}px, ${lines} lines)` : null;
      }).filter(Boolean));
      eq(bad, [], `${w}x${h}: no stretched ticks or squeezed labels`);
      eq(p.errors, [], "no page errors");
      await p.context().close();
    }
  },

  async kiosk_controls(browser, base) {
    // Setup > This screen: reload, show the desktop (back to full screen after 10 minutes), restart and shut
    // down the kiosk computer through TouchKio's entities, so nobody has to unplug it or log in to it.
    const p = await open(browser, base, { width: 1536, height: 864, at: "2026-10-17T12:00:00", setup: () => {
      for (const [e, st] of [["button.touchkio_kitchen_refresh", "unknown"], ["button.touchkio_kitchen_reboot", "unknown"], ["button.touchkio_kitchen_shutdown", "unknown"], ["select.touchkio_kitchen_kiosk", "Fullscreen"]])
        window.hass.states[e] = { entity_id: e, state: st, attributes: { friendly_name: `TouchKio Kitchen ${e.split("_").pop()}` } };
    } });
    await p.evaluate(() => { el.hass = { ...window.hass }; el.ui.tab = "settings"; el.ui.setupTab = "screens"; el.render(); }); await p.waitForTimeout(300);
    eq(await p.S(".kioskbtns button").count(), 3, "three buttons for the kiosk found (no desktop button: that's the secret gesture)");
    const svc = () => p.evaluate(() => window.calls.filter((c) => c.svc && /^(button|select)\./.test(c.svc)).map((c) => `${c.svc} ${c.target?.entity_id || c.data?.entity_id} ${c.data?.option || ""}`.trim()));
    await p.S('[data-action="kiosk-refresh"]').click(); await p.waitForTimeout(200);
    eq((await svc()).at(-1), "button.press button.touchkio_kitchen_refresh", "Reload presses TouchKio's Refresh");
    p.once("dialog", (d) => d.dismiss());
    await p.S('[data-action="kiosk-reboot"]').click(); await p.waitForTimeout(300);
    eq((await svc()).length, 1, "Restart asks first; No restarts nothing");
    p.once("dialog", (d) => d.accept());
    await p.S('[data-action="kiosk-reboot"]').click(); await p.waitForTimeout(300);
    eq((await svc()).at(-1), "button.press button.touchkio_kitchen_reboot", "Yes restarts");
    // the secret way to the desktop: tap the ⚡, then tap it again and hold 10 seconds
    const cdp = await p.context().newCDPSession(p);
    const [lx, ly] = await p.evaluate(() => { const r = el.shadowRoot.querySelector(".logo").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
    const down = () => cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: lx, y: ly, id: 1 }] });
    const up = () => cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    const minimized = () => p.evaluate(() => window.calls.filter((c) => c.svc === "select.select_option" && c.data?.option === "Minimized").length);
    await down(); await wait(p, 11000); await up(); await p.waitForTimeout(100);
    eq(await minimized(), 0, "a long hold alone does nothing");
    await down(); await p.waitForTimeout(80); await up(); await p.waitForTimeout(120); await down(); await wait(p, 5000); await up(); await p.waitForTimeout(100);
    await wait(p, 6000);
    eq(await minimized(), 0, "tap, then let go after 5 seconds: nothing");
    await down(); await p.waitForTimeout(80); await up(); await p.waitForTimeout(120); await down(); await wait(p, 10500);
    eq((await svc()).at(-1), "select.select_option select.touchkio_kitchen_kiosk Minimized", "tap, then hold 10 seconds: the desktop");
    await up();
    await wait(p, 10 * 60000 + 1000);
    eq((await svc()).at(-1), "select.select_option select.touchkio_kitchen_kiosk Fullscreen", "and it's back full screen after 10 minutes");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  async radar_survives_redraws(browser, base) {
    // The radar map is one frame that redraws never rebuild (a rebuilt frame reloaded the whole map each time and
    // took 2.6 s on CI; nightly, 29 Dec 2026): same frame, same page loaded, lined up with its place as it scrolls.
    const p = await open(browser, base, { width: 1536, height: 864, at: "2026-10-17T12:00:00" });
    await p.evaluate(() => { D.settings.weather_radar = "windy"; push(); el.ui.tab = "weather"; el.render(); }); await wait(p, 600);
    eq(await p.S("iframe.wradar").count(), 1, "one radar frame");
    await p.evaluate(() => { const f = el.shadowRoot.querySelector("iframe.wradar"); f.__mark = "first"; window.SRC0 = f.src; });
    const t = await p.evaluate(() => { const r = []; for (let k = 0; k < 5; k++) { const t0 = performance.now(); el.render(); r.push(performance.now() - t0); } return Math.max(...r); });
    await wait(p, 200);
    eq(await p.evaluate(() => { const f = el.shadowRoot.querySelectorAll("iframe.wradar"); return [f.length, f[0]?.__mark, f[0]?.src === window.SRC0]; }), [1, "first", true], "five redraws: the same frame, not reloaded");
    check(t < 500, `redraws stay quick (${Math.round(t)} ms)`);
    const aligned = () => p.evaluate(() => { const a = el.shadowRoot.querySelector(".wradarslot").getBoundingClientRect(), b = el.shadowRoot.querySelector(".radarlayer").getBoundingClientRect(); return Math.abs(a.top - b.top) < 2 && Math.abs(a.left - b.left) < 2 && Math.abs(a.width - b.width) < 2; });
    await p.evaluate(() => el.shadowRoot.querySelector(".wradarslot").scrollIntoView({ block: "center" })); await p.waitForTimeout(150); await wait(p, 200); // (scroll events come with a real frame)
    check(await aligned(), "laid exactly over its place");
    await p.evaluate(() => { el.shadowRoot.querySelector(".content").scrollTop += 60; }); await p.waitForTimeout(150); await wait(p, 200);
    check(await aligned(), "and still there after scrolling");
    await p.evaluate(() => { el.shadowRoot.querySelector(".content").scrollTop = 0; }); await p.waitForTimeout(150); await wait(p, 200);
    const hiddenWhenAway = await p.evaluate(() => { const s = el.shadowRoot.querySelector(".wradarslot").getBoundingClientRect(), c = el.shadowRoot.querySelector(".content").getBoundingClientRect(); return s.top >= c.bottom ? getComputedStyle(el.shadowRoot.querySelector(".radarlayer")).visibility : "hidden"; });
    eq(hiddenWhenAway, "hidden", "hidden while its place is scrolled out of sight");
    await p.evaluate(() => el.shadowRoot.querySelector(".wradarslot").scrollIntoView({ block: "center" })); await p.waitForTimeout(150); await wait(p, 200); // (scroll events come with a real frame)
    // another layer: the same frame, a new map
    await p.S('[data-action="radar-layer"][data-layer="wind"]').click(); await wait(p, 300);
    eq(await p.evaluate(() => { const f = el.shadowRoot.querySelector("iframe.wradar"); return [f.__mark, f.src !== window.SRC0 && /overlay=wind/.test(f.src)]; }), ["first", true], "a new layer: the same frame loads the new map");
    // a dialog stays above it
    await p.evaluate(() => el.openEventDialog(null, "2026-10-17")); await wait(p, 200);
    eq(await p.evaluate(() => { const r = el.shadowRoot.querySelector(".radarlayer").getBoundingClientRect(); const t = el.shadowRoot.elementFromPoint(r.left + 20, r.top + 20); return !!t?.closest?.(".backdrop"); }), true, "a dialog covers the radar");
    await p.evaluate(() => el.closeDialog());
    // leave the Weather screen: hidden at once, gone a minute later
    await p.evaluate(() => { el.ui.tab = "home"; el.render(); }); await wait(p, 200);
    eq(await p.evaluate(() => getComputedStyle(el.shadowRoot.querySelector(".radarlayer")).visibility), "hidden", "another screen: hidden");
    await wait(p, 61000);
    eq(await p.S("iframe.wradar").count(), 0, "and dropped a minute later");
    await p.evaluate(() => { el.ui.tab = "weather"; el.render(); }); await wait(p, 300);
    eq(await p.S("iframe.wradar").count(), 1, "back on Weather: the radar loads again");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  async note_edit(browser, base) {
    // A posted message can be changed: tap it, edit, Save; or Delete from there. How long it stays is kept unless changed.
    const p = await open(browser, base, { width: 1536, height: 864 });
    await p.evaluate(() => { D.notes = [{ id: "n1", text: "Soccer at 5", created: new Date().toISOString(), expires: null, color: "#fff3a8" }]; push(); el.ui.tab = "home"; el.render(); }); await p.waitForTimeout(300);
    await p.S('.note[data-action="note-edit"]').first().click(); await p.waitForTimeout(300);
    eq(await p.evaluate(() => [el.ui.dialog?.type, el.shadowRoot.getElementById("note-text")?.value]), ["note", "Soccer at 5"], "tapping a note opens it, filled in");
    check((await text(p.S(".dialog h2")))[0].includes("Change note"), "titled Change note");
    await p.S("#note-text").fill("Soccer moved to 5:30!");
    await p.S('.dialog [data-action="note-save"]').click(); await p.waitForTimeout(400);
    const u = await p.evaluate(() => window.NOTEUPD?.at(-1));
    eq([u?.note_id, u?.text, u?.expires], ["n1", "Soccer moved to 5:30!", "keep"], "Save changes it, keeping how long it stays");
    check((await text(p.S(".note")))[0].includes("Soccer moved to 5:30!") && (await text(p.S(".note small")))[0].includes("edited"), "the board shows the new words, marked edited");
    // open it again and delete it from the editor
    await p.S('.note [data-action="note-edit"], .note').first().click(); await p.waitForTimeout(300);
    p.once("dialog", (d) => d.accept());
    await p.S('.dialog [data-action="note-delete"]').click(); await p.waitForTimeout(400);
    eq([await p.evaluate(() => el.ui.dialog), await p.S(".note").count()], [null, 0], "Delete from the editor removes it and closes the editor");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  async new_year_theme(browser, base) {
    // New Year's Eve to Jan 2: pictures in the corners instead of the garlands and a greeting by the date and under
    // the screensaver clock; at midnight fireworks for a minute; garlands again after; Setup turns it off.
    const p = await open(browser, base, { width: 1536, height: 864, at: "2026-12-31T23:58:30" });
    const hello = () => p.evaluate(() => { const h = el.shadowRoot.querySelector(".nyhello:not([hidden])"); return h && h.getBoundingClientRect().width > 0 ? h.textContent : ""; });
    await p.evaluate(() => { window.TOASTS = []; const t = el._toast.bind(el); el._toast = (m, ...a) => { window.TOASTS.push(m); return t(m, ...a); }; el.ui.tab = "home"; el.render(); }); await wait(p, 300);
    eq(await p.evaluate(() => [el.shadowRoot.querySelectorAll(".festive.ny img").length, el.shadowRoot.querySelector(".festive.ny img")?.getAttribute("src"), ]), [3, "/skylight_static/img/newyear-1.png"], "New Year's Eve: the gold firework in three corners");
    eq(await hello(), "🥂 Happy New Year's Eve!", "and a New Year's Eve greeting by the date");
    await p.evaluate(() => el.startSaver()); await wait(p, 400);
    eq(await p.evaluate(() => { const g = el.shadowRoot.getElementById("sv-ny"); return g && !g.hidden ? g.textContent : ""; }), "🥂 Happy New Year's Eve!", "and under the screensaver clock");
    await p.screenshot({ path: `${process.env.SHOTS || "/tmp"}/newyear-saver.png` }).catch(() => {});
    await p.evaluate(() => el.stopSaver()); await wait(p, 300);
    eq(await p.evaluate(async () => { const i = el.shadowRoot.querySelector(".festive.ny img"); if (!i.complete) await new Promise((r) => { i.onload = r; i.onerror = r; }); return i.naturalWidth; }), 600, "the picture loads");
    await p.screenshot({ path: `${process.env.SHOTS || "/tmp"}/newyear-eve.png` }).catch(() => {});
    await wait(p, 120000); // midnight
    eq(await p.evaluate(() => [!!el.shadowRoot.querySelector(".fireworks .fw"), ]), [true], "midnight: fireworks");
    eq(await hello(), "🎉 Happy New Year 2027!", "the greeting turns to Happy New Year 2027 at midnight, with no redraw needed");
    eq(await p.evaluate(() => window.TOASTS.filter((m) => /Happy New Year 2027/.test(m)).length), 1, "and one Happy New Year 2027 toast");
    await p.screenshot({ path: `${process.env.SHOTS || "/tmp"}/newyear.png` }).catch(() => {});
    await wait(p, 61000);
    eq(await p.S(".fireworks").count(), 0, "the fireworks stop after a minute");
    await wait(p, 5 * 60000);
    eq(await p.S(".fireworks").count(), 0, "and don't start again");
    await p.clock.setFixedTime(new Date("2027-01-03T10:00:00")); await p.evaluate(() => { el._festiveEl = null; el.render(); }); await wait(p, 300);
    eq(await p.evaluate(() => [!!el.shadowRoot.querySelector(".festive.ny"), !!el.shadowRoot.querySelector(".festive")]), [false, true], "Jan 3: the garlands are back");
    eq(await hello(), "", "and no greeting");
    await p.clock.setFixedTime(new Date("2027-01-01T12:00:00"));
    await p.evaluate(() => { el.ui.tab = "settings"; el.ui.setupTab = "screens"; el.render(); }); await wait(p, 300);
    const sel = p.locator("skylight-panel").locator('select[data-key="new_year"]');
    eq(await sel.inputValue(), "/skylight_static/img/newyear-1.png", "Setup shows the firework, with a preview");
    await sel.selectOption("/skylight_static/img/newyear-3.png"); await wait(p, 300);
    await p.evaluate(() => { el.ui.tab = "home"; el.render(); }); await wait(p, 300);
    eq(await p.evaluate(() => el.shadowRoot.querySelector(".festive.ny img")?.getAttribute("src")), "/skylight_static/img/newyear-3.png", "another picture chosen in Setup");
    eq(await hello(), "🎉 Happy New Year 2027!", "Jan 1 midday: the greeting is still there");
    await p.evaluate(() => { D.settings.new_year = "off"; push(); el._festiveEl = null; el.render(); }); await wait(p, 300);
    eq([await p.evaluate(() => !!el.shadowRoot.querySelector(".festive.ny")), await hello()], [false, ""], "Off in Setup: none of it");
    await p.evaluate(() => { D.settings.new_year = false; push(); el._festiveEl = null; el.render(); }); await wait(p, 300);
    eq(await p.evaluate(() => !!el.shadowRoot.querySelector(".festive.ny")), false, "(the earlier off switch still means off)");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  // Random walk over the whole app (see fuzz.mjs). FUZZ_SEED / FUZZ_STEPS / FUZZ_LOG=1 steer it.
  async fuzz(browser, base) {
    const seeds = (process.env.FUZZ_SEED || "1,2,3").split(",").map(Number);
    const steps = Number(process.env.FUZZ_STEPS || 120);
    for (const seed of seeds) {
      const p = await open(browser, base, { width: 1536, height: 864, at: "2026-10-17T09:00:00", ctx: { hasTouch: true }, setup: () => {
        D.photos = ["a.jpg", "b.jpg"]; D.settings.screensaver_minutes = 10; D.lists[0].items = ["Milk", "Eggs"].map((t, i) => ({ id: "f" + i, text: t, done: false })); push();
      } });
      await p.addInitScript(() => {});
      await p.evaluate(() => { window.__errs = []; window.addEventListener("error", (e) => window.__errs.push(e.message)); window.addEventListener("unhandledrejection", (e) => window.__errs.push("unhandled: " + (e.reason?.message || e.reason))); el._reloadNow = () => { window.RELOADS = (window.RELOADS || 0) + 1; el._reloadWanted = false; el.render(); }; });
      p.on("pageerror", (e) => p.evaluate((m) => window.__errs?.push(m), e.message).catch(() => {}));
      p.on("framenavigated", (f) => { if (f === p.mainFrame()) console.log(`      NAVIGATED to ${f.url()}`); });
      await fuzz(p, { seed, steps, wait: (ms) => wait(p, ms), log: !!process.env.FUZZ_LOG });
      eq(p.errors, [], `seed ${seed}: page errors`);
      console.log(`      seed ${seed}: ${steps} steps ok`);
      await p.context().close();
    }
  },

  // 📋 All on the Chores tab: every chore each kid has, once, with when it repeats.
  async chores_all_view(browser, base) {
    const p = await open(browser, base, { width: 1300, height: 912 });
    await p.tab("chores");
    await p.S('[data-action="chores-mode"][data-mode="all"]').click(); await p.waitForTimeout(300);
    const want = await p.evaluate(() => { // per kid shown: distinct chore titles of the kind on screen
      const kind = el.choreKind; const out = {};
      for (const m of el.kindOwners(kind)) out[m.name] = [...new Set(el.data.chores.filter((c) => c.member_id === m.id && (c.kind || "chore") === kind).map((c) => c.title.trim().toLowerCase()))].sort();
      return out;
    });
    const got = await p.evaluate(() => Object.fromEntries([...el.shadowRoot.querySelectorAll(".chores .ccol")].map((col) => [col.querySelector(".cname").textContent.trim(), [...col.querySelectorAll(".allchores .chore .ct")].map((t) => t.firstChild.textContent.trim().toLowerCase()).sort()])));
    eq(got, want, "every kid's distinct chores, each once");
    check(Object.values(want).some((l) => l.length > 1), "the fixture has kids with several chores (the view is doing something)");
    const reps = await text(p.S(".allchores .ct small"));
    check(reps.length > 0 && reps.every((r) => r.startsWith("🔁")), `each chore says when it repeats (${reps.slice(0, 3)})`);
    eq(await p.S(".allchores .box").count(), 0, "no tick boxes here: this is the list, not today's work");
    await p.S('[data-action="chores-mode"][data-mode="day"]').click(); await p.waitForTimeout(300);
    eq(await p.S(".chores .ctoggle .box").count() > 0, true, "back to the day view");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  // Upcoming dates up top never grow past two rows: the rest land in "More coming up" under the chores.
  async upcoming_overflow(browser, base) {
    const p = await open(browser, base, { width: 1536, height: 864 });
    const occ = (days) => p.evaluate((days) => {
      D.occasions = days.map((n, i) => { const d = new Date(Date.now() + n * 864e5); return { id: `o${i}`, title: `Occasion ${i + 1}`, type: "birthday", month: d.getMonth() + 1, day: d.getDate() }; });
      D.settings.upcoming_count = 10; push(); el.ui.alertPop = null; el.homeAgenda = false; el.homeDays = 3; el.render();
    }, days);
    await occ([3, 5]); await p.waitForTimeout(400);
    eq(await p.evaluate(() => [el.shadowRoot.querySelectorAll(".hpair .upcoming .urow").length, el.shadowRoot.querySelectorAll(".upcoming.more").length]), [2, 0], "two dates: both up top, no overflow card");
    await occ([3, 5, 8, 12, 20]); await p.waitForTimeout(400);
    const r = await p.evaluate(() => {
      const top = [...el.shadowRoot.querySelectorAll(".hpair .upcoming .urow b")].map((b) => b.textContent);
      const more = el.shadowRoot.querySelector(".upcoming.more");
      const rows = more ? [...more.querySelectorAll(".urow b")].map((b) => b.textContent) : null;
      const choresBottom = Math.max(...[...el.shadowRoot.querySelectorAll(".hchores")].map((c) => c.getBoundingClientRect().bottom));
      return { top, rows, below: more ? more.getBoundingClientRect().top >= choresBottom - 1 : null };
    });
    eq(r.top, ["Occasion 1", "Occasion 2"], "the two nearest dates stay up top");
    eq(r.rows, ["Occasion 3", "Occasion 4", "Occasion 5"], "the rest are in More coming up");
    eq(r.below, true, "which sits under the chores");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  // A reminder delivered twice (two calendars, a reconnect) is one pop-up, and OK clears it for good.
  async reminder_once(browser, base) {
    const p = await open(browser, base, { at: "2026-10-17T12:00:00" });
    await p.evaluate(() => { el.ui.alertPop = null; clearInterval(el._alertTimer); el.render(); });
    const r = { summary: "Out to eat with Briggs", message: "Today at 6:00 PM", start: "2026-10-17T18:00:00-05:00", members: [] };
    await p.evaluate((r) => { window.remCb(r); window.remCb({ ...r }); }, r); await wait(p, 300);
    eq(await p.evaluate(() => el.ui.reminderPop.length), 1, "the same event twice is one pop-up");
    eq(await p.S(".alertpop .remcard").count(), 1, "shown once");
    await p.S('.alertpop [data-action="reminder-dismiss"]').click(); await wait(p, 300);
    eq(await p.evaluate(() => [el.ui.reminderPop.length, el.shadowRoot.querySelectorAll(".alertpop").length]), [0, 0], "OK clears it");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },
  // ---- Tap battery: every way a child's finger has been seen to lose a chore tick ----
  // Real touch gestures through Chrome's own gesture pipeline (slop, scroll take-over, long-press), not synthetic clicks.
  async tap_battery_chores(browser, base) {
    const p = await open(browser, base, { width: 1300, height: 912, ctx: { hasTouch: true } });
    await p.tab("chores");
    const cdp = await p.context().newCDPSession(p);
    const finger = async (x, y, { dx = 0, dy = 0, hold = 60, steps = 4, between = null } = {}) => {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (let i = 1; i <= steps; i++) {
        if (dx || dy) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + (dx * i) / steps, y: y + (dy * i) / steps }] });
        await p.waitForTimeout(hold / steps);
      }
      if (between) await between();
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await p.waitForTimeout(350);
    };
    const center = async (title) => { const b = await p.S(`.chores .ctoggle:has-text("${title}")`).boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
    const calls = () => p.evaluate(() => window.calls.filter((c) => c.type === "skylight/chore/toggle").length);
    const doneOf = (title) => p.evaluate((t) => D.chores.find((c) => c.title === t).completions.length, title);
    const shown = (title) => p.S(`.chores .chore.done .ctoggle:has-text("${title}")`).count();
    const cases = [
      ["clean tap", {}],
      ["tap drifting 10px (under Chrome's slop)", { dx: 6, dy: 8 }],
      ["tap drifting 22px (Chrome turns it into a scroll and cancels the pointer)", { dx: 4, dy: 22 }],
      ["press held 900ms (a long-press to Chrome: no click)", { hold: 900 }],
      ["press held 900ms and drifting 15px", { hold: 900, dx: 0, dy: 15 }],
      ["tap with a data push (redraw) mid-finger", { hold: 200, between: () => p.evaluate(() => { window.push(); el.render(); }) }],
      ["tap with a storm of redraws mid-finger", { hold: 400, between: () => p.evaluate(() => { for (let i = 0; i < 20; i++) el.render(); window.push(); window.push(); }) }],
    ];
    let n = await calls();
    for (const [name, opts] of cases) {
      const title = "Dog Poops";
      const before = await doneOf(title);
      const [x, y] = await center(title);
      await finger(x, y, opts);
      eq(await calls(), n + 1, `${name}: exactly one toggle sent`);
      n += 1;
      eq(await doneOf(title) !== before, true, `${name}: the chore flipped`);
      eq((await shown(title)) === (before === 0 ? 1 : 0), true, `${name}: and the screen shows it`);
    }
    // A real scroll (60px up/down) is not a tap.
    { const [x, y] = await center("Mow & Edge the Lawn"); await finger(x, y, { dy: 60, hold: 200 }); eq(await calls(), n, "a 60px drag toggles nothing"); }
    // Two quick taps on the same chore mean "done", not "done, undone".
    { const [x, y] = await center("Mow & Edge the Lawn"); await finger(x, y, {}); await p.waitForTimeout(400); n = await calls();
      const b2 = await doneOf("Mow & Edge the Lawn");
      await p.evaluate(() => { window.__downs = []; el.shadowRoot.addEventListener("pointerdown", () => window.__downs.push(Date.now()), true); });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }); await p.waitForTimeout(20);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await p.waitForTimeout(60);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }); await p.waitForTimeout(20);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await p.waitForTimeout(400);
      const gap = await p.evaluate(() => (window.__downs[1] || 0) - (window.__downs[0] || 0));
      if (gap < 280) { eq(await calls(), n + 1, `a double tap (${gap} ms apart) sends one toggle`); n += 1; eq(await doneOf("Mow & Edge the Lawn") !== b2, true, "and the chore flipped once"); }
      else { console.log(`      (this machine was too slow for a double tap: ${gap} ms between taps; two separate taps instead)`); n = await calls(); } }
    // Two different chores tapped in quick succession both count.
    { const a = await center("Dog Poops"), b = await center("Dump Trash & Recycling");
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: a[0], y: a[1] }] }); await p.waitForTimeout(40);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await p.waitForTimeout(90);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: b[0], y: b[1] }] }); await p.waitForTimeout(40);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await p.waitForTimeout(400);
      eq(await calls(), n + 2, "two chores 90ms apart: two toggles"); n += 2; }
    // A slow Home Assistant: the tick shows at once and stays once the answer comes.
    { await p.evaluate(() => { window.SLOW = 1200; }); const title = "Dump Trash & Recycling"; const before = await shown(title);
      const [x, y] = await center(title);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }); await p.waitForTimeout(40);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await p.waitForTimeout(120);
      eq((await shown(title)) !== before, true, "slow server: the tick shows within 120ms");
      await p.waitForTimeout(1600);
      eq((await shown(title)) !== before, true, "slow server: and stays after the answer");
      eq(await calls(), n + 1, "slow server: one toggle"); n += 1; await p.evaluate(() => { window.SLOW = 0; }); }
    // Home Assistant says no: the tick comes back off and a message says why.
    { await p.evaluate(() => { const real = el._hass.callWS.bind(el._hass); el._hass.callWS = (m) => (m.type === "skylight/chore/toggle" ? Promise.reject(new Error("nope")) : real(m)); });
      const title = "Dog Poops"; const before = await shown(title); const [x, y] = await center(title);
      await finger(x, y, {}); await p.waitForTimeout(300);
      eq(await shown(title), before, "a refused toggle goes back to how it was");
      eq(await p.S(".toast").count(), 1, "and says so");
      await p.evaluate(() => { el._hass.callWS = el._hass.callWS.__real || el._hass.callWS; }); await p.reload(); }
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },
  // The same gestures on a list item's box, a Today-screen chore and a reminder's OK, plus a swipe then a tap.
  async tap_battery_others(browser, base) {
    const p = await open(browser, base, { width: 1300, height: 912, ctx: { hasTouch: true } });
    const cdp = await p.context().newCDPSession(p);
    const finger = async (x, y, { dx = 0, dy = 0, hold = 60 } = {}) => {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (let i = 1; i <= 4; i++) { if (dx || dy) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + (dx * i) / 4, y: y + (dy * i) / 4 }] }); await p.waitForTimeout(hold / 4); }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await p.waitForTimeout(350);
    };
    const mid = async (loc) => { const b = await loc.boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
    // Lists: a drifting tap on the box ticks it once.
    await p.evaluate(() => { D.lists[0].items.push({ id: "m1", text: "Milk", done: false }, { id: "m2", text: "Eggs", done: false }); window.push(); });
    await p.tab("lists"); await wait(p, 300);
    { const [x, y] = await mid(p.S('.items .item:has-text("Milk") .box')); await finger(x, y, { dx: 5, dy: 20 });
      eq(await p.evaluate(() => window.calls.filter((c) => c.type === "skylight/list/item/update").length), 1, "list box, 20px drift: one update");
      eq(await p.evaluate(() => D.lists[0].items.find((i) => i.id === "m1").done), true, "Milk is done"); }
    { const [x, y] = await mid(p.S('.items .item:has-text("Eggs") .box')); await finger(x, y, { hold: 800 });
      eq(await p.evaluate(() => D.lists[0].items.find((i) => i.id === "m2").done), true, "Eggs ticked by a long press"); }
    // Home Assistant refuses: the tick shows, then goes back, with a message.
    { await p.evaluate(() => { D.lists[0].items.push({ id: "m3", text: "Bread", done: false }); window.push(); }); await wait(p, 300);
      await p.evaluate(() => { const real = el._hass.callWS.bind(el._hass); el._hass.callWS = (m) => (m.type === "skylight/list/item/update" ? Promise.reject(new Error("nope")) : real(m)); });
      const [x, y] = await mid(p.S('.items .item:has-text("Bread") .box')); await finger(x, y, {});
      eq(await p.S('.items .item.done:has-text("Bread")').count(), 0, "a refused list tick goes back off");
      eq(await p.S(".toast").count(), 1, "and says so");
      await p.reload(); await p.waitForTimeout(1200); await p.evaluate(() => { el.ui.alertPop = null; el.render(); }); }
    // Today screen: a chore tick with a mid-finger redraw.
    await p.tab("home"); await wait(p, 300);
    { const loc = p.S('.hchores .ctoggle[data-action="toggle-chore"]').first(); const title = await loc.locator(".ct").innerText(); const [x, y] = await mid(loc);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }); await p.waitForTimeout(100);
      await p.evaluate(() => { window.push(); el.render(); }); await p.waitForTimeout(100);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await p.waitForTimeout(400);
      eq(await p.evaluate((t) => D.chores.find((c) => c.title.startsWith(t.split("\n")[0].trim())).completions.length, title), 1, `Today screen: "${title.split("\n")[0]}" ticked through a redraw`); }
    // Reminder OK: a drifting tap and a long press both close it, and nothing under the pop-up gets the touch.
    await p.tab("calendar"); await wait(p, 300);
    for (const opts of [{}, { dx: 8, dy: 18 }, { hold: 700 }]) {
      await p.evaluate(() => window.remCb({ summary: "Out to eat", message: "Today at 6:00 PM", start: "2026-10-17T18:00:00-05:00", members: [] })); await p.waitForTimeout(300);
      eq(await p.S(".alertpop .remcard").count(), 1, "reminder shown");
      const [x, y] = await mid(p.S('.alertpop [data-action="reminder-dismiss"]')); await finger(x, y, opts);
      eq(await p.S(".alertpop").count(), 0, `OK closes it (${JSON.stringify(opts)})`);
      eq(await p.evaluate(() => [el.ui.dialog?.type || null, el.ui.tab]), [null, "calendar"], `and the calendar under it was not touched (${JSON.stringify(opts)})`);
    }
    // Chores: a swipe changes the day and must not tick the chore it started on; a tap half a second later works.
    await p.tab("chores"); await wait(p, 300);
    { const day0 = await p.S(".chores-head, .cday, .daynav").first().count(); const loc = p.S('.chores .ctoggle:has-text("Put Away Dishes")'); const [x, y] = await mid(loc);
      const n0 = await p.evaluate(() => window.calls.filter((c) => c.type === "skylight/chore/toggle").length);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (let i = 1; i <= 6; i++) { await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x - 25 * i, y }] }); await p.waitForTimeout(25); }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await p.waitForTimeout(200);
      eq(await p.evaluate(() => window.calls.filter((c) => c.type === "skylight/chore/toggle").length), n0, "a 150px swipe ticks nothing");
      eq(await p.evaluate(() => el.ui.choreDay.getDate() !== new Date().getDate()), true, "the swipe moved the day");
      await p.evaluate(() => { el.ui.choreDay = new Date(); el.render(); }); await p.waitForTimeout(500);
      const [x2, y2] = await mid(p.S('.chores .ctoggle:has-text("Put Away Dishes")')); await finger(x2, y2, {});
      eq(await p.evaluate(() => window.calls.filter((c) => c.type === "skylight/chore/toggle").length), n0 + 1, "a tap half a second after the swipe works");
      void day0; }
    // Mouse clicks (a laptop) still work the plain way, once.
    { const n0 = await p.evaluate(() => window.calls.filter((c) => c.type === "skylight/chore/toggle").length);
      await p.S('.chores .ctoggle:has-text("Feed the Cat")').click(); await p.waitForTimeout(300);
      eq(await p.evaluate(() => window.calls.filter((c) => c.type === "skylight/chore/toggle").length), n0 + 1, "mouse click: one toggle"); }
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },
  // Two children ticking at the same moment: Chrome gives no click at all for two fingers, so both run on the lift.
  async tap_two_fingers(browser, base) {
    const p = await open(browser, base, { width: 1300, height: 912, ctx: { hasTouch: true } });
    await p.tab("chores");
    const cdp = await p.context().newCDPSession(p);
    const mid = async (t) => { const b = await p.S(`.chores .ctoggle:has-text("${t}")`).boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
    const calls = () => p.evaluate(() => window.calls.filter((c) => c.type === "skylight/chore/toggle").map((c) => c.chore_id));
    const a = await mid("Dog Poops"), b = await mid("Put Away Dishes");
    // both fingers down together, up together
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...a, id: 1 }, { ...b, id: 2 }] }); await p.waitForTimeout(80);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await p.waitForTimeout(400);
    eq((await calls()).sort(), ["1", "4"], "two fingers together: both chores ticked");
    // staggered: A down, B down, B up, A up
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...a, id: 1 }] }); await p.waitForTimeout(100);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...a, id: 1 }, { ...b, id: 2 }] }); await p.waitForTimeout(100);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [{ ...a, id: 1 }] }); await p.waitForTimeout(100);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await p.waitForTimeout(400);
    eq((await calls()).sort(), ["1", "1", "4", "4"], "staggered: both again (each unticked)");
    eq(await p.evaluate(() => D.chores.filter((c) => c.completions.length).length), 0, "so both are back to not done");
    // a palm resting on the screen while one finger taps
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 1200, y: 850, id: 9 }] }); await p.waitForTimeout(100);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 1200, y: 850, id: 9 }, { ...a, id: 1 }] }); await p.waitForTimeout(80);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [{ x: 1200, y: 850, id: 9 }] }); await p.waitForTimeout(100);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await p.waitForTimeout(400);
    eq(await p.evaluate(() => D.chores.find((c) => c.id === "1").completions.length), 1, "a tap beside a resting palm still ticks");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },
  // A redraw never lands under a finger: while a pointer is down the page waits, then redraws once it lifts.
  async tap_safe_redraw(browser, base) {
    const p = await open(browser, base, { width: 1300, height: 912 });
    await p.tab("chores");
    const box = p.S(".chores .ctoggle").first();
    const b = await box.boundingBox();
    await p.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await p.mouse.down();
    const kept = await p.evaluate(() => { const el0 = el.shadowRoot.querySelector(".chores .ctoggle"); el.render(); el.render(); return el0 === el.shadowRoot.querySelector(".chores .ctoggle"); });
    eq(kept, true, "no redraw while the finger is down: the tapped button is still the same element");
    await p.mouse.up(); await p.waitForTimeout(400);
    eq(await p.evaluate(() => !!el._renderWhenUp), false, "the held-back redraw ran once the finger lifted");
    check(await p.evaluate(() => (window.calls || []).some((c) => c.type === "skylight/chore/toggle")), "and the tap itself still toggled the chore");
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },

  async forecast_once(browser, base) {
    // A weather source without twice_daily is asked once, not on every refresh (it logs an error in HA each time).
    const p = await open(browser, base);
    await p.evaluate(() => {
      window.ASKED = []; const orig = window.hass.callWS;
      window.hass.callWS = async (m) => {
        if (m.type === "call_service" && m.domain === "weather") {
          window.ASKED.push(m.service_data.type);
          if (m.service_data.type === "twice_daily") throw new Error("Weather entity 'weather.home' does not support 'twice_daily' forecast");
          const d = new Date(); d.setHours(12, 0, 0, 0);
          return { response: { [m.target.entity_id]: { forecast: [{ datetime: d.toISOString(), condition: "sunny", temperature: 70, templow: 50 }] } } };
        }
        return orig(m);
      };
      el.wx = null; el._noForecast = null;
    });
    for (let i = 0; i < 3; i++) { await p.evaluate(() => { el._loadWeatherFull(true); el._loadForecast(); }); await p.waitForTimeout(300); }
    const asked = await p.evaluate(() => window.ASKED.filter((t) => t === "twice_daily").length);
    eq(asked, 1, "twice_daily asked once");
    check((await p.evaluate(() => window.ASKED.filter((t) => t === "daily").length)) >= 3, "daily still refreshed");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },
  async night_level_slider(browser, base) {
    // One "how dark at night" slider: with a backlight entity the first half only turns the backlight down,
    // the second half darkens the picture on top; without one the picture alone darkens.
    const p = await open(browser, base, { at: "2026-10-17T23:00:00" });
    const op = () => p.evaluate(() => { const d = el.shadowRoot.getElementById("dim"); return [d.classList.contains("on"), d.style.opacity]; });
    const lv = (o) => p.evaluate((o) => { Object.assign(el.settings, o); el._applyLook(); return window.__h.nightLevels(el.settings); }, o);
    await p.evaluate(() => import("/src/helpers.js").then((h) => { window.__h = h; }));
    await p.evaluate(() => { Object.assign(el.settings, { night_dim: true, night_start: "21:00", night_end: "06:30" }); });
    eq(await lv({ brightness_entity: "number.kitchen_brightness", night_level: 40 }), { backlight: 20, overlay: 0 }, "40%: backlight 20, no overlay");
    eq(await op(), [false, ""], "no overlay in the page");
    eq(await lv({ night_level: 50 }), { backlight: 0, overlay: 0 }, "50%: backlight at 0, still no overlay");
    eq(await lv({ night_level: 80 }), { backlight: 0, overlay: 51 }, "80%: backlight 0 + picture 51%");
    eq(await op(), [true, "0.51"], "overlay in the page matches");
    eq(await lv({ night_level: 100 }), { backlight: 0, overlay: 85 }, "100%: never fully black");
    eq(await lv({ brightness_entity: null, night_level: 94 }), { backlight: null, overlay: 80 }, "no entity: picture only");
    eq(await op(), [true, "0.8"], "overlay-only in the page");
    // Daytime, but the room is empty: dims; someone walks in: back to normal on the next state update.
    await p.evaluate(() => { el.settings.idle_entity = "input_boolean.kitchen_occupied"; window.hass.states["input_boolean.kitchen_occupied"] = { state: "off" }; el.settings.night_start = "23:30"; el.settings.night_end = "23:45"; el.hass = { ...window.hass }; });
    eq(await op(), [true, "0.8"], "empty room in the daytime dims");
    await p.evaluate(() => { window.hass.states["input_boolean.kitchen_occupied"] = { state: "on" }; el.hass = { ...window.hass }; });
    eq(await op(), [false, ""], "someone's there: normal again");
    eq(p.errors, [], "page errors");
    await p.context().close();

    // Phones and tablets keep their own brightness: no overlay at night unless this screen is switched on in Setup.
    const ph = await open(browser, base, { at: "2026-10-17T23:00:00", width: 390, height: 844,
      ctx: { isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Home Assistant/2025.9" } });
    const pop = () => ph.evaluate(() => { const d = el.shadowRoot.getElementById("dim"); return [d.classList.contains("on"), d.style.opacity]; });
    await ph.evaluate(() => { Object.assign(el.settings, { night_dim: true, night_start: "21:00", night_end: "06:30", night_level: 94, brightness_entity: null }); el._applyLook(); });
    eq(await pop(), [false, ""], "phone: no night overlay by default");
    await ph.tab("settings");
    await ph.S('select[data-change="screen-dim"]').selectOption("1"); await wait(ph, 200);
    eq(await pop(), [true, "0.8"], "phone: dims once this screen is switched on");
    await ph.S('select[data-change="screen-dim"]').selectOption("0"); await wait(ph, 200);
    eq(await pop(), [false, ""], "phone: and back off");
    eq(ph.errors, [], "page errors (phone)");
    await ph.context().close();
  },
  async settings_every_section(browser, base) {
    // Setup must draw with every optional section switched on (night dim with and without an entity, etc.).
    const p = await open(browser, base);
    const combos = [
      { night_dim: true, brightness_entity: null }, { night_dim: true, brightness_entity: "number.kitchen_brightness", night_level: 80, night_by: "sun" },
      { night_dim: true, night_by: "schedule" }, { seasonal: true, weather_alerts: true, weather_extra: true, mlb_team: 109, leave_by: true, message_board: true },
      { allow_uploads: false, hide_chrome: true, photo_source: "immich" },
      { screen_off: true, screen_off_entity: "light.touchkio_display" }, { screen_off: true, screen_off_entity: null },
      { night_dim: true, idle_entity: "input_boolean.kitchen_occupied" },
    ];
    for (const c of combos) {
      await p.evaluate((c) => { Object.assign(el.settings, c); el.ui.tab = "settings"; el.render(); }, c);
      await p.waitForTimeout(100);
      const crashed = await p.evaluate(() => !!el._renderError);
      check(!crashed, `Setup drew with ${JSON.stringify(c)}: ${await p.evaluate(() => String(el._renderError?.message || ""))}`);
    }
    eq(p.errors, [], "page errors");
    await p.context().close();
  },
  async auto_reload_on_update(browser, base) {
    // When Home Assistant reports a newer version than the page, the screen reloads itself, once.
    const p = await open(browser, base);
    await p.evaluate(() => { window.RELOADS = 0; el._reloadPage = () => { window.RELOADS++; }; sessionStorage.removeItem("skylight.reloadedFor"); });
    await p.evaluate(() => { D.version = "99.0.0"; push(); }); await p.waitForTimeout(200);
    eq(await p.evaluate(() => window.RELOADS), 1, "reloaded for the new version");
    await p.evaluate(() => { push(); }); await p.waitForTimeout(200);
    eq(await p.evaluate(() => window.RELOADS), 1, "not again for the same version (no reload loop if the files didn't change)");
    await p.evaluate(() => { sessionStorage.removeItem("skylight.reloadedFor"); el.openEventDialog(null, "2026-10-05", 10); D.version = "99.0.1"; push(); }); await p.waitForTimeout(200);
    eq(await p.evaluate(() => window.RELOADS), 1, "waits while someone is in a dialog");
    await p.evaluate(() => { el.closeDialog(); D.version = "99.0.1"; push(); }); await p.waitForTimeout(200);
    eq(await p.evaluate(() => window.RELOADS), 2, "reloads once the dialog is closed");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },
  async kiosk_no_autofocus(browser, base) {
    // A desktop kiosk with a touch monitor reports a fine pointer but has touch points: no auto-focus
    // (which would pop the on-screen keyboard and select the title) and the touch time picker.
    const p = await open(browser, base, { width: 1920, height: 1080 });
    await p.evaluate(() => { // what Chromium reports on a Pi desktop with a touch monitor
      const orig = window.matchMedia.bind(window);
      window.matchMedia = (q) => (/pointer:\s*coarse/.test(q) ? { matches: false, addEventListener() {} } : orig(q));
      Object.defineProperty(navigator, "maxTouchPoints", { value: 10, configurable: true });
    });
    await p.evaluate(() => el.openEventDialog(null, "2026-10-05", 16)); await p.waitForTimeout(300);
    eq(await p.evaluate(() => el.shadowRoot.activeElement?.id || null), null, "nothing focused on open (new event)");
    await p.evaluate(() => { el.closeDialog(); const ev = el.visibleEvents()[0]; el.openEventDialog(ev); }); await p.waitForTimeout(300);
    eq(await p.evaluate(() => el.shadowRoot.activeElement?.id || null), null, "nothing focused on open (existing event)");
    eq(await p.evaluate(() => el.shadowRoot.getElementById("ev-start")?.readOnly), true, "touch time picker in use");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },
  async today_chores_fit(browser, base) {
    // Today screen at the kitchen screen's size (1080p at zoom 1.25): up to 5 calendar days, the family cards span
    // the side column and the kids' chores, lists and tonight's dinner flow in columns under them, all on screen.
    const p = await open(browser, base, { width: 1536, height: 864 });
    await p.evaluate(() => { el.ui.alertPop = null; clearInterval(el._alertTimer);
      const d = new Date(Date.now() + 12 * 864e5); D.occasions = [{ id: "o1", title: "Matt's birthday", type: "birthday", month: d.getMonth() + 1, day: d.getDate() }]; push(); });
    await p.waitForTimeout(300);
    const layout = () => p.evaluate(() => {
      const body = el.shadowRoot.querySelector(".hbody").getBoundingClientRect(), info = el.shadowRoot.querySelector(".hinfo").getBoundingClientRect();
      return { fullWidth: Math.abs(info.width - body.width) < 2, bottom: Math.round(el.shadowRoot.querySelector(".hside").getBoundingClientRect().bottom), infoBottom: Math.round(info.bottom),
        cards: [...el.shadowRoot.querySelectorAll(".hchores")].map((c) => { const r = c.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.bottom)]; }),
        pair: (() => { const u = el.shadowRoot.querySelector(".hinfo .hpair .upcoming"), t = el.shadowRoot.querySelector(".hinfo .hpair .tonight"); if (!u || !t) return null; const a = u.getBoundingClientRect(), b = t.getBoundingClientRect(); return { sameRow: Math.abs(a.top - b.top) < 4, side: b.left > a.right - 2 }; })(),
        chores: [...el.shadowRoot.querySelectorAll(".hchores")].map((c) => { const r = c.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.bottom)]; }) };
    });
    for (const v of ["agenda", "1", "3", "5"]) {
      await p.evaluate((v) => { el.homeAgenda = v === "agenda"; if (v !== "agenda") el.homeDays = Number(v); el.render(); }, v); await p.waitForTimeout(300);
      const l = await layout();
      eq(l.cards.length, 3, `${v}: three kids' chores in the columns`);
      eq(l.pair, { sameRow: true, side: true }, `${v}: tonight's dinner sits beside the upcoming dates, up top`);
      check(await p.evaluate(() => { const u = el.shadowRoot.querySelector(".hinfo .upcoming"), b = el.shadowRoot.querySelector(".hbody"); return u && u.getBoundingClientRect().width < b.getBoundingClientRect().width * 0.55; }), `${v}: upcoming dates card is up top, one column wide`);
      check(l.fullWidth, `${v}: tips, messages and verse span the whole side column`);
      check(new Set(l.cards.map(([left]) => left)).size >= 2, `${v}: cards flow into 2+ columns (${JSON.stringify(l)})`);
      check(l.cards.every(([, top]) => top >= l.infoBottom), `${v}: columns start under the family cards`);
      check(l.chores.every(([, , bottom]) => bottom <= l.bottom), `${v}: every kid's chores fully on screen (${JSON.stringify(l)})`);
    }
    // A grown-up's to-do list on Today sits below every kid's chores, whichever column it lands in.
    await p.evaluate(() => { D.members[0].today = "list"; D.members[0].today_list = "groceries"; D.lists[0].items = [...Array(8)].map((_, i) => ({ id: `g${i}`, text: `Item ${i}`, done: false })); push(); });
    await p.evaluate(() => { el.homeAgenda = false; el.homeDays = 5; el.render(); }); await p.waitForTimeout(400);
    const order = await p.evaluate(() => ({ chores: [...el.shadowRoot.querySelectorAll(".hchores:not(.hlist)")].map((c) => Math.round(c.getBoundingClientRect().bottom)),
      lists: [...el.shadowRoot.querySelectorAll(".hchores.hlist")].map((c) => Math.round(c.getBoundingClientRect().top)) }));
    eq(order.lists.length, 1, "the list card is shown");
    check(Math.max(...order.chores) <= Math.min(...order.lists), `chores above the list (${JSON.stringify(order)})`);
    await p.evaluate(() => { D.members[0].today = undefined; push(); });
    await p.evaluate(() => { el.homeAgenda = false; el.homeDays = 7; el.render(); }); await p.waitForTimeout(300);
    const l7 = await layout();
    check(new Set(l7.cards.map(([left]) => left)).size >= 2, "7 days: the same wide side column as 5 days");
    check(l7.chores.every(([, , bottom]) => bottom <= l7.bottom), `7 days: every kid's chores fully on screen (${JSON.stringify(l7)})`);
    eq(await p.evaluate(() => { const c = el.shadowRoot.querySelector(".home .tg-col.today"); return c ? getComputedStyle(c).boxShadow !== "none" : null; }), true, "today's column has its accent edges");
    check((await text(p.S(".board")))[0]?.includes("none yet"), "empty message board is one line");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async reminder_stops_saver(browser, base) {
    // A reminder going off clears the photo screensaver and keeps it off until someone taps OK.
    const p = await open(browser, base, { at: "2026-10-17T12:00:00" }); // daytime: night hours are the exception below
    await p.evaluate(() => { el.ui.alertPop = null; clearInterval(el._alertTimer); el.render(); });
    await p.evaluate(async () => { await el.startSaver(); }); await wait(p, 300);
    eq(await p.evaluate(() => el.ui.saver), true, "screensaver running");
    await p.evaluate(() => window.remCb({ summary: "Dentist", message: "Today at 4:00 PM", members: [] })); await wait(p, 400);
    eq(await p.evaluate(() => el.ui.saver), false, "reminder stopped the screensaver");
    eq(await p.S(".saver").count(), 0, "screensaver element gone");
    check((await p.S(".remcard").textContent()).includes("Dentist"), "reminder pop-up visible");
    // nobody touches the screen for longer than the screensaver delay: it must stay off over the reminder
    await p.evaluate(() => { el._lastActivity = Date.now() - 60 * 60000; el._checkIdle(); }); await wait(p, 400);
    eq(await p.evaluate(() => el.ui.saver), false, "screensaver stays off while the reminder waits for OK");
    await p.evaluate(async () => { await el.startSaver(); }); await wait(p, 300);
    eq(await p.evaluate(() => el.ui.saver), false, "even a direct start is refused");
    await p.S('[data-action="reminder-dismiss"]').click(); await wait(p, 200);
    eq(await p.evaluate(() => [el.ui.reminderPop?.length || 0, el.ui.alertPop, !!el.ui.dialog]), [0, null, false], "nothing left waiting for OK");
    await p.evaluate(async () => { await el.startSaver(); }); await wait(p, 400); // (the fake has no photo source for _checkIdle)
    eq(await p.evaluate(() => el.ui.saver), true, "after OK, the screensaver can come back");
    await p.evaluate(() => el.stopSaver());

    // The event is over: the pop-up closes by itself
    await p.evaluate(() => window.remCb({ summary: "Piano", message: "Today at 3:00 PM", members: [], end: new Date(Date.now() + 1500).toISOString() }));
    await wait(p, 300);
    eq(await p.S(".remcard").count(), 1, "pop-up for an event that is still on");
    await p.evaluate(() => el._expireReminders()); eq(await p.S(".remcard").count(), 1, "not closed early");
    await wait(p, 1500); await p.evaluate(() => el._expireReminders()); await wait(p, 200);
    eq(await p.S(".remcard").count(), 0, `closed by itself once the event ended (${await p.evaluate(() => JSON.stringify({ now: new Date().toISOString(), pops: el.ui.reminderPop, finger: el._fingerDown, pending: el._renderWhenUp }))})`);
    await p.evaluate(async () => { await el.startSaver(); }); await wait(p, 300);
    eq(await p.evaluate(() => el.ui.saver), true, "and the screensaver is allowed again");
    eq(p.errors, [], "page errors");
    await p.context().close();

    // Night hours are the exception: the screensaver may come back over a waiting pop-up, and in the morning
    // the pop-up is shown again.
    const n = await open(browser, base, { at: "2026-10-17T23:00:00" });
    await n.evaluate(() => { el.ui.alertPop = null; clearInterval(el._alertTimer); Object.assign(el.settings, { night_start: "21:00", night_end: "06:30" }); el._applyLook(); el.render(); });
    await n.evaluate(() => window.remCb({ summary: "Trash out", message: "Tomorrow (all day)", members: [], end: "2026-10-19T00:00:00" })); await wait(n, 300);
    eq(await n.evaluate(() => [el.ui.saver, el.popupShowing, el._night]), [false, true, true], "night: reminder shown, screensaver stopped");
    await n.evaluate(async () => { await el.startSaver(); }); await wait(n, 300);
    eq(await n.evaluate(() => el.ui.saver), true, "night: the screensaver may come back over the pop-up");
    await n.clock.setFixedTime(new Date("2026-10-18T06:31:00")); await n.evaluate(() => el._applyLook()); await wait(n, 300);
    eq(await n.evaluate(() => [el.ui.saver, el.ui.reminderPop.length]), [false, 1], "morning: screensaver off, the reminder is back in view");
    eq(n.errors, [], "page errors (night)");
    await n.context().close();
  },

  async jump_to_date(browser, base) {
    // Meals and calendar: 📅 opens the panel's own month picker; picking a far-off date goes straight to that week.
    for (const [w, h] of [[1300, 912], [390, 844]]) {
      const p = await open(browser, base, { width: w, height: h, ctx: w < 1000 ? { isMobile: true, hasTouch: true } : {} });
      await p.tab("meals"); await p.waitForTimeout(300);
      eq(await p.S('[data-action="jump"]').count(), 1, `${w}: jump button on meals`);
      const year = new Date().getFullYear() + 1;
      const goTo = async (date) => {
        await p.S('[data-action="jump"]').click(); await p.waitForTimeout(300);
        eq(await p.S(".jgrid .jday").count(), 42, "month grid shown");
        const [y, mo] = date.split("-").map(Number);
        const now = new Date();
        const steps = (y - now.getFullYear()) * 12 + (mo - 1 - now.getMonth());
        for (let i = 0; i < Math.abs(steps); i++) await p.S(`[data-action="jump-month"][data-dir="${steps > 0 ? 1 : -1}"]`).click();
        await p.waitForTimeout(200);
        await p.S(`.jday[data-date="${date}"]:not(.other)`).click(); await p.waitForTimeout(600);
      };
      await goTo(`${year}-12-25`);
      eq(await p.S(".dialog").count(), 0, "picker closes after a pick");
      const head = (await text(p.S(".nav h1")))[0] || "";
      check(head.includes("Dec") && head.includes(String(year)), `${w}: meals header shows the week of Christmas: ${head}`);
      const wk = await p.evaluate(() => calls.filter((c) => c.type === "skylight/mealie/week").at(-1));
      check(wk && wk.start <= `${year}-12-25` && wk.end >= `${year}-12-25`, `${w}: Mealie asked for that week: ${JSON.stringify(wk)}`);
      await p.S('[data-action="today"]').click(); await p.waitForTimeout(300);
      check(!((await text(p.S(".nav h1")))[0] || "").includes(String(year)), `${w}: back to this week`);
      if (w >= 1000) {
        await p.tab("calendar"); await p.waitForTimeout(300);
        await goTo(`${year}-07-04`);
        eq(await p.evaluate(() => el.ui.anchor.getMonth()), 6, "calendar moved to July");
      }
      eq(p.errors, [], "page errors");
      await p.context().close();
    }
  },

  // Weather entity "unavailable" (its integration still starting after an HA restart): no "NaN°" in the
  // header, no "null°" on the Weather tab, and a plain explanation instead.
  async weather_unavailable(browser, base) {
    const p = await open(browser, base, { width: 1536, height: 864 });
    await p.evaluate(() => { window.hass.states["weather.home"] = { state: "unavailable", attributes: { friendly_name: "Forecast Home" } }; el.wx = null; el.forecast = {}; el.hass = { ...window.hass }; el.render(); });
    await p.waitForTimeout(300);
    const head = (await p.S("header").textContent()) || "";
    check(!/NaN|null/.test(head), `header shows no NaN/null (${head.slice(0, 80)})`);
    eq(await p.S("header .weather").count(), 0, "header temperature hidden while weather is unavailable");
    await p.evaluate(() => { el.ui.tab = "weather"; el.render(); }); await p.waitForTimeout(300);
    const body = (await p.S("main").textContent()) || "";
    check(!/NaN°|null°/.test(body), "weather tab shows no NaN°/null°");
    check(/Weather is unavailable right now/.test(body), "weather tab explains the outage");
    await p.evaluate(() => { el.ui.tab = "home"; el.render(); }); await p.waitForTimeout(300);
    const tips = await text(p.S(".hints .hint, .hints li, .hint"));
    check(!tips.some((t) => /^\S*\s*Weather today$/.test(t)), `no bare "Weather today" tip (${JSON.stringify(tips.slice(0, 5))})`);
    eq(p.errors, [], "no page errors");
    await p.context().close();
  },
  async fresh_start(browser, base) {
    // A wall screen reloads once a day when its screen-off sensor turns off (the screen came back on).
    const p = await open(browser, base, { width: 1536, height: 864, ctx: { hasTouch: true }, at: "2026-10-22T06:00:00" });
    await p.evaluate(() => { window.RELOADS = 0; el._reloadPage = () => { window.RELOADS++; }; sessionStorage.removeItem("skylight.freshDay"); localStorage.removeItem("skylight.dailyReload"); });
    eq(await p.evaluate(() => el.dailyReload), true, "on by default for a touch screen that isn't a phone");
    const sens = await p.evaluate(() => el.screenOffEntity);
    check(sens.endsWith("_screen_off"), `sensor name from the app name: ${sens}`);
    await p.evaluate((s) => { window.hass.states[s] = { state: "on" }; el.hass = { ...window.hass }; el._tickClock(); }, sens);
    await p.evaluate((s) => { window.hass.states[s] = { state: "off" }; el.hass = { ...window.hass }; el._tickClock(); }, sens);
    await wait(p, 2500);
    eq(await p.evaluate(() => window.RELOADS), 1, "reloaded when the screen came back on");
    await p.evaluate((s) => { window.hass.states[s] = { state: "on" }; el.hass = { ...window.hass }; el._tickClock(); window.hass.states[s] = { state: "off" }; el.hass = { ...window.hass }; el._tickClock(); }, sens);
    await wait(p, 2500);
    eq(await p.evaluate(() => window.RELOADS), 1, "only once a day");
    await p.evaluate(() => { localStorage.setItem("skylight.dailyReload", "0"); sessionStorage.removeItem("skylight.freshDay"); });
    await p.evaluate((s) => { window.hass.states[s] = { state: "on" }; el.hass = { ...window.hass }; el._tickClock(); window.hass.states[s] = { state: "off" }; el.hass = { ...window.hass }; el._tickClock(); }, sens);
    await wait(p, 2500);
    eq(await p.evaluate(() => window.RELOADS), 1, "not when switched off in Setup");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async kiosk_pick_lists(browser, base) {
    // On a touch screen that isn't a phone (the kitchen kiosk), drop-down lists open as the panel's own list,
    // inside and outside dialogs; choosing fires the same change as the native list would.
    const p = await open(browser, base, { width: 1536, height: 864, ctx: { hasTouch: true } });
    await p.tab("settings"); await p.S('[data-action="setup-tab"][data-tab="screens"]').click(); await p.waitForTimeout(300);
    eq(await p.evaluate(() => el.pickInApp), true, "touch, not a phone: in-app pick lists");
    await p.S('select[data-change="screen-scheme"]').tap(); await p.waitForTimeout(400); // a real tap: down, up, click
    eq(await p.S("#pick .picklist").count(), 1, "pick list opened by a quick tap, and stays open");
    check((await text(p.S("#pick h2")))[0].includes("This screen"), "titled after its label");
    await p.evaluate(() => { window.EVLOG = []; const t0 = performance.now(); for (const ev of ["pointerdown", "pointerup", "pointercancel", "mousedown", "click"]) window.addEventListener(ev, (e) => { const x = e.composedPath()[0]; window.EVLOG.push(`${Math.round(performance.now() - t0)}ms ${ev} ${e.pointerType ?? "-"} touch=${e.sourceCapabilities?.firesTouchEvents} ${x?.tagName?.toLowerCase()}${x?.dataset?.pick ? "[" + x.dataset.pick + "]" : ""} pick=${!!el.$pick.firstChild}`); }, true); });
    await p.S('#pick [data-pick="dark"]').tap(); await p.waitForTimeout(300);
    const closed = await p.S("#pick .picklist").count();
    if (closed) console.log("      events:", await p.evaluate(() => window.EVLOG.join(" | ")));
    eq(closed, 0, "closed after a pick");
    // the label's own text opens it too (a label passes its tap on to its drop-down)
    const labelAt = await p.evaluate(() => { const s = el.shadowRoot.querySelector('select[data-change="screen-scheme"]'); const lab = s.closest("label"); if (!lab) return null; const r = lab.getBoundingClientRect(), rs = s.getBoundingClientRect(); return rs.left - r.left > 20 ? [r.left + 8, rs.top + rs.height / 2] : null; });
    if (labelAt) {
      await p.touchscreen.tap(labelAt[0], labelAt[1]); await p.waitForTimeout(400);
      eq(await p.S("#pick .picklist").count(), 1, "the label's text opens the list");
      await p.S('#pick [data-pick="close"].backdrop, #pick button[data-pick="close"]').last().tap(); await p.waitForTimeout(400);
      eq(await p.S("#pick .picklist").count(), 0, "and Cancel closes it");
    }
    await p.S('select[data-change="screen-scheme"]').click(); await p.waitForTimeout(300); // a mouse click works too
    eq(await p.S("#pick .picklist").count(), 1, "opened by a mouse click");
    await p.S('#pick button[data-pick="close"]').click(); await p.waitForTimeout(200);
    eq(await p.evaluate(() => el.dataset.scheme), "dark", "the choice took effect (change fired)");
    // the keyboard switch list, with a button-type entity too
    await p.evaluate(() => { window.hass.states["switch.touchkio_kitchen_keyboard"] = { state: "off", attributes: { friendly_name: "Kitchen Keyboard" } }; window.hass.states["button.osk_show"] = { state: "unknown", attributes: { friendly_name: "OSK show" } }; el.hass = { ...window.hass }; el.render(); });
    await p.waitForTimeout(300);
    await p.S('select[data-change="kb-entity"]').tap(); await p.waitForTimeout(400);
    const opts = await text(p.S("#pick .pickopts button"));
    check(opts[0] === "None" && opts[1].includes("Kitchen Keyboard") && opts.some((o) => o.includes("OSK show")), `keyboard choices: ${opts}`);
    await p.S('#pick [data-pick="button.osk_show"]').click(); await p.waitForTimeout(300);
    await p.S('[data-action="kb-show"]').click(); await p.waitForTimeout(200);
    eq(await p.evaluate(() => calls.filter((c) => c.svc === "button.press").length), 1, "a button entity is pressed to show the keyboard");
    // number boxes get finger-sized − / + buttons on a touch screen, and they fire the setting's change
    await p.S('[data-action="setup-tab"][data-tab="photos"]').click(); await p.waitForTimeout(300); // (seconds per photo lives on the Photos tab)
    const secs = p.S('.stepper:has(input[data-key="photo_seconds"])');
    eq(await secs.count(), 1, "seconds-per-photo has a stepper");
    const before = await secs.locator("input").inputValue();
    await secs.locator('[data-step="1"]').tap(); await p.waitForTimeout(300);
    eq(Number(await secs.locator("input").inputValue()), Number(before) + 1, "+ steps the box up");
    check(await p.evaluate((v) => window.calls.some((c) => c.type === "skylight/set" && c.key === "settings" && Number(c.value?.photo_seconds) === v), Number(before) + 1), "and saves the new value");
    const box = await secs.locator('[data-step="1"]').boundingBox();
    check(box.width >= 44 && box.height >= 44, `step button is finger-sized (${box.width}x${box.height})`);
    // inside a dialog too (the event editor's calendar list), without losing the dialog
    await p.evaluate(() => el.openEventDialog(null, "2026-10-05", 16)); await p.waitForTimeout(300);
    await p.S("#ev-cal").tap(); await p.waitForTimeout(400);
    eq(await p.S("#pick .picklist").count(), 1, "pick list over the dialog");
    await p.S('#pick button[data-pick="close"]').click(); await p.waitForTimeout(200);
    eq(await p.S(".dialog #ev-title").count(), 1, "the dialog is still there");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async setup_tabs_week_keyboard(browser, base) {
    // Setup tabs: the family tab by default, each tab shows its own cards, the choice sticks on this device.
    const p = await open(browser, base);
    await p.evaluate(() => { localStorage.removeItem("skylight.setupTab"); el.ui.setupTab = null; el.render(); }); await p.waitForTimeout(300);
    await p.tab("settings");
    eq(await p.evaluate(() => el.setupTab), "family", "family tab by default");
    const shown = () => p.evaluate(() => [...el.shadowRoot.querySelectorAll(".sgroup:not([hidden])")].map((g) => g.dataset.group));
    eq(await shown(), ["family"], "only the family group is shown");
    eq(await p.S("#newcal").count(), 1, "calendars card is in the family group");
    await p.S('[data-action="setup-tab"][data-tab="screens"]').click(); await p.waitForTimeout(300);
    eq(await shown(), ["screens"], "screens tab");
    eq(await p.S('select[data-key="default_view"]:visible').count(), 1, "the name, clock & calendar card is in this screen's group");
    eq(await p.S('select[data-key="week_start"]:visible').count(), 0, "chore scoring is not");
    await p.S('[data-action="setup-tab"][data-tab="chores"]').click(); await p.waitForTimeout(300);
    eq(await p.S('select[data-key="week_start"]:visible, select[data-key="score_period"]:visible').count(), 2, "the Chores tab has the week start and the scores");
    await p.S('[data-action="setup-tab"][data-tab="weather"]').click(); await p.waitForTimeout(300);
    eq(await p.S('select[data-key="weather_entity"]:visible, select[data-key="alert_popup"]:visible').count(), 2, "the Weather tab has the weather source and alerts");
    await p.S('[data-action="setup-tab"][data-tab="photos"]').click(); await p.waitForTimeout(300);
    eq(await p.S('input[data-key="screensaver_minutes"]:visible, #im-url:visible').count(), 2, "the Photos tab has the screensaver and Immich");
    await p.S('[data-action="setup-tab"][data-tab="family"]').click(); await p.waitForTimeout(300);
    eq(await p.S('[data-action="new-occasion"]:visible').count(), 1, "birthdays live with the family");
    await p.S('[data-action="setup-tab"][data-tab="today"]').click(); await p.waitForTimeout(300);
    eq(await p.S('input[data-key="upcoming_count"]:visible, select[data-key="mlb_team"]:visible').count(), 2, "the Today tab has the Today screen's options");
    check((await text(p.S("#setup-hint")))[0].includes("Today screen"), "a line under the tabs says what the tab is for");
    await p.S('[data-action="setup-tab"][data-tab="all"]').click(); await p.waitForTimeout(300);
    eq((await shown()).length, 8, "Everything shows all groups");
    // Find a setting: typing shows every card but only the rows that mention the words; clearing puts the tab back
    await p.S('[data-action="setup-tab"][data-tab="family"]').click(); await p.waitForTimeout(300);
    await p.S("#setup-find").fill("clock"); await p.waitForTimeout(200);
    const visible = () => p.evaluate(() => [...el.shadowRoot.querySelectorAll(".settings .card")].filter((c) => !c.classList.contains("findhide") && !c.closest(".sgroup").hidden).map((c) => c.querySelector("h2")?.textContent.trim()));
    check((await visible()).includes("Name, clock & calendar") && !(await visible()).includes("Chores"), "\"clock\" finds the cards that mention it, across every tab");
    await p.S("#setup-find").fill("24-hour"); await p.waitForTimeout(200);
    eq(await p.evaluate(() => [...el.shadowRoot.querySelectorAll('.settings .card:not(.findhide) > label:not(.findhide)')].map((l) => l.textContent.trim().slice(0, 13))), ["24-hour clock"], "a word that is only in one row shows just that row");
    await p.S("#setup-find").fill("pin"); await p.waitForTimeout(200);
    check((await visible()).includes("Setup PIN"), "\"pin\" finds the PIN card");
    await p.S("#setup-find").fill(""); await p.waitForTimeout(200);
    eq(await shown(), ["family"], "cleared: back to the chosen tab");
    eq(await p.S(".settings .card.findhide").count(), 0, "nothing left hidden");
    await p.S('[data-action="setup-tab"][data-tab="today"]').click(); await p.waitForTimeout(300);
    await p.tab("home"); await p.tab("settings");
    eq(await shown(), ["today"], "the chosen tab is remembered");

    // 7-day Today view: Sunday to Saturday of this week, not today + 6
    await p.tab("home");
    await p.evaluate(() => { el.homeAgenda = false; el.homeDays = 7; el.render(); }); await p.waitForTimeout(400);
    eq(await p.evaluate(() => el.weekStart(new Date()).getDay()), 0, "week starts on Sunday by default");
    eq(await p.evaluate(() => el.shadowRoot.querySelectorAll(".home .tg-col").length), 7, "seven columns");
    const heads = await text(p.S(".home .tg-head > div:not(.tg-gutter)"));
    const sunday = await p.evaluate(() => String(el.weekStart(new Date()).getDate()));
    check(heads[0].includes(sunday), `first column is Sunday the ${sunday}: ${heads[0]}`);
    check(heads.some((h) => /today/i.test(h)), "today is one of the seven columns");
    await p.evaluate(() => { el.homeDays = 3; el.render(); }); await p.waitForTimeout(300);
    check(/today/i.test((await text(p.S(".home .tg-head > div:not(.tg-gutter)")))[0] || ""), "3 days still starts today");

    // Kiosk keyboard: pick the switch, the button turns it on; typing in a box turns it on and leaving turns it off
    await p.evaluate(() => { window.hass.states["switch.touchkio_kitchen_keyboard"] = { state: "off", attributes: { friendly_name: "Kitchen Keyboard" } }; el.hass = { ...window.hass }; });
    await p.tab("settings"); await p.S('[data-action="setup-tab"][data-tab="screens"]').click(); await p.waitForTimeout(300);
    await p.S('select[data-change="kb-entity"]').selectOption("switch.touchkio_kitchen_keyboard"); await p.waitForTimeout(300);
    await p.S('[data-action="kb-show"]').click(); await p.waitForTimeout(200);
    const kb = () => p.evaluate(() => calls.filter((c) => c.svc === "switch.turn_on" || c.svc === "switch.turn_off").map((c) => c.svc));
    eq(await kb(), ["switch.turn_on"], "Show keyboard turns the switch on");
    // once the switch reports on, the same button hides it (a keyboard that won't go away)
    await p.evaluate(() => { window.hass.states["switch.touchkio_kitchen_keyboard"] = { state: "on", attributes: { friendly_name: "Kitchen Keyboard" } }; el.hass = { ...window.hass }; el.render(); });
    await p.waitForTimeout(200);
    eq((await text(p.S('[data-action="kb-show"]')))[0], "⌨ Hide keyboard", "button offers to hide a showing keyboard");
    await p.S('[data-action="kb-show"]').click(); await p.waitForTimeout(200);
    eq(await kb(), ["switch.turn_on", "switch.turn_off"], "Hide keyboard turns the switch off");
    await p.evaluate(() => { window.hass.states["switch.touchkio_kitchen_keyboard"].state = "off"; el.hass = { ...window.hass }; });
    await p.evaluate(() => el.openEventDialog(null, "2026-10-05", 16)); await p.waitForTimeout(300);
    await p.S("#ev-title").focus(); await p.waitForTimeout(100);
    await p.S("#ev-title").blur(); await p.waitForTimeout(600);
    eq(await kb(), ["switch.turn_on", "switch.turn_off", "switch.turn_on", "switch.turn_off"], "typing shows it, leaving the box hides it");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async phone_portrait_today(browser, base) {
    // A phone held upright shows the family cards only on Today; sideways brings the calendar back.
    const p = await open(browser, base, { width: 390, height: 844, ctx: { isMobile: true, hasTouch: true } });
    eq(await p.S(".hcal").count(), 0, "portrait: no calendar on Today");
    eq(await p.S(".hometool").count(), 0, "portrait: no view picker either");
    check((await p.S(".turnhint").count()) === 1, "a hint says to turn the phone");
    check((await p.S(".hside .hchores").count()) >= 1, "chores still there");
    await p.setViewportSize({ width: 844, height: 390 }); await p.waitForTimeout(600);
    eq(await p.S(".hcal").count(), 1, "landscape: calendar is back");
    eq(await p.S(".turnhint").count(), 0, "no hint sideways");
    await p.setViewportSize({ width: 390, height: 844 }); await p.waitForTimeout(600);
    eq(await p.S(".hcal").count(), 0, "upright again: calendar gone again");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async chore_kinds(browser, base) {
    // Chores tab: Chores | Homework share the engine; the editor picks the kind; Today shows kids' chores
    // only unless Setup adds homework.
    const p = await open(browser, base);
    await p.evaluate(() => { localStorage.removeItem("skylight.choreKind"); el.ui.choreKind = null; });
    await p.tab("chores");
    eq(await text(p.S(".kindpick button")), ["✅ Chores", "📚 Homework"], "two kinds on the Chores tab");
    await p.S('[data-action="chore-kind"][data-kind="homework"]').click(); await p.waitForTimeout(300);
    check((await text(p.S(".ccol")))[0].includes("Nothing today"), "homework tab starts empty");
    await p.S('[data-action="new-chore"][data-member="z"]').click(); await p.waitForTimeout(300);
    eq(await p.S(".dialog .kindpick button.on").textContent(), "📚 Homework", "editor opens on the tab's kind");
    await p.S("#c-title").fill("Math worksheet");
    await p.S('[data-action="save-chore"]').click(); await p.waitForTimeout(500);
    eq(await p.evaluate(() => D.chores.at(-1).kind), "homework", "homework saved as its own kind");
    check((await text(p.S(".ccol")))[0].includes("Math worksheet"), "homework shows on the Homework tab");
    await p.S('[data-action="chores-mode"][data-mode="progress"]').click(); await p.waitForTimeout(300);
    check((await text(p.S("h1")))[0].includes("Progress · Homework"), "progress is per kind");
    await p.S('[data-action="chores-mode"][data-mode="day"]').click(); await p.waitForTimeout(200);
    await p.S('[data-action="chore-kind"][data-kind="chore"]').click(); await p.waitForTimeout(300);
    check(!(await text(p.S(".ccol"))).join(" ").includes("Math worksheet"), "homework is not mixed into chores");
    await p.tab("home");
    const home = async () => (await text(p.S(".hchores"))).join(" | ");
    check(!(await home()).includes("Math worksheet"), `Today: chores only by default (${await home()})`);
    await p.evaluate(() => { D.settings.today_kinds = ["chore", "homework"]; push(); }); await p.waitForTimeout(400);
    check((await home()).includes("Math worksheet"), `Today: homework when Setup says so (${await home()})`);
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async list_repeats(browser, base) {
    // A grown-up's list item can repeat like a chore: the ⋯ editor sets the schedule, it shows with 🔁 on its
    // days, checking it off records today, Clear completed leaves it, and it comes back on the next day.
    const p = await open(browser, base, { at: "2026-10-21T10:00:00", setup: () => { // a Wednesday
      D.lists[0].items = [{ id: "i0", text: "Milk", done: false }]; D.members[0].today = "list"; D.members[0].today_list = "groceries"; push(); } });
    await p.tab("lists");
    await p.S("#newitem").fill("Take out trash"); await p.S('[data-action="add-item"]').click(); await wait(p, 300);
    const id = await p.evaluate(() => D.lists[0].items.find((i) => i.text === "Take out trash").id);
    await p.S(`[data-action="edit-item"][data-item="${id}"]`).click(); await wait(p, 300);
    eq(await p.S("#c-repeat").inputValue(), "", "a plain item doesn't repeat");
    await p.S("#c-repeat").selectOption("days"); await wait(p, 200);
    for (const d of [0, 1, 2, 3, 4]) { const box = p.S(`#cd-${d}`); if (!(await box.isChecked())) await box.check(); }
    await p.S('[data-action="save-item"]').click(); await wait(p, 500);
    const it = await p.evaluate(() => D.lists[0].items.find((i) => i.text === "Take out trash"));
    check(it.repeat === "days" && it.days.length === 5 && Array.isArray(it.completions), `schedule saved: ${JSON.stringify(it)}`);
    const row = p.S(`.item[data-key="${id}"]`);
    check((await row.textContent()).includes("🔁"), "repeating badge");
    check(!(await row.getAttribute("class")).includes("later"), "due today (a weekday)");
    await row.locator(".box").click(); await wait(p, 500);
    eq(await p.evaluate(() => D.lists[0].items.find((i) => i.text === "Take out trash").completions), ["2026-10-21"], "checking records today");
    // Real Home Assistant answers the data push before the update's own reply, and the chore engine later still:
    // untick with the engine answering slowly, and the row must follow without anything else changing.
    await p.evaluate(() => { const real = el._hass.callWS.bind(el._hass); el._hass.callWS = (m) => (m.type === "skylight/chores/view" ? new Promise((ok, no) => setTimeout(() => real(m).then(ok, no), 250)) : real(m)); });
    await p.S(`.item[data-key="${id}"] .box`).click(); await wait(p, 700);
    check(!(await p.S(`.item[data-key="${id}"]`).getAttribute("class")).includes("done"), "unticked: shown undone with the engine answering late");
    await p.S(`.item[data-key="${id}"] .box`).click(); await wait(p, 700);
    check((await p.S(`.item[data-key="${id}"]`).getAttribute("class")).includes("done"), "ticked again: shown done with the engine answering late");
    eq(await p.evaluate(() => D.lists[0].items.find((i) => i.text === "Take out trash").completions), ["2026-10-21"], "and recorded once");
    eq(await p.evaluate(() => D.lists[0].items.find((i) => i.text === "Take out trash").done), false, "never 'done' for good");
    check((await p.S(`.item[data-key="${id}"]`).getAttribute("class")).includes("done"), "shown as done today");
    await p.S('.item[data-key="i0"] .box').click(); await wait(p, 300);
    await p.S('[data-action="clear-done"]').click(); await wait(p, 400);
    eq(await p.evaluate(() => D.lists[0].items.map((i) => i.text)), ["Take out trash"], "Clear completed removes Milk, keeps the repeating item");
    // the Today card for the list's owner shows it among the day's items
    await p.tab("home");
    check(((await text(p.S(".hlist")))[0] || "").includes("Take out trash"), "on the Today list card");
    // Saturday: not due, waits at the bottom
    await p.clock.setFixedTime(new Date("2026-10-24T10:00:00")); await p.evaluate(() => { el._cvKey = null; el.render(); }); await wait(p, 400);
    await p.tab("lists");
    check((await p.S(`.item[data-key="${id}"]`).getAttribute("class")).includes("later"), "Saturday: not due, listed under 'Not due today'");
    check(((await text(p.S(`.item[data-key="${id}"] .rep`)))[0] || "").includes("next Mon"), "says when it's next due");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async mealie_calendar_not_twice(browser, base) {
    // With Mealie connected, its own calendar entity (the same plan) isn't drawn beside the live entries.
    const p = await open(browser, base, { setup: () => {
      window.hass.entities = { "calendar.mealie_dinner": { platform: "mealie" } };
      window.hass.states["calendar.mealie_dinner"] = { attributes: { friendly_name: "Mealie Dinner" } };
      D.meal_calendars = ["calendar.mealie_dinner", "calendar.plan_to_eat"]; push();
    } });
    await p.tab("meals"); await p.waitForTimeout(500);
    const asked = await p.evaluate(() => window.APICALLS ? window.APICALLS.filter((u) => u.includes("calendar.mealie_dinner")).length : null);
    const names = (await text(p.S(".meal .synced"))).join("|");
    check(!names.includes("Mealie"), `no synced chips from Mealie's own calendar (${names})`);
    await p.tab("settings"); await p.S('[data-action="setup-tab"][data-tab="meals"]').click(); await p.waitForTimeout(300);
    check((await text(p.S(".settings")))[0].includes("left out while Mealie is connected"), "Setup explains it");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async mealie_dialog_and_drag(browser, base) {
    // The meal editor: nothing listed until you type, results as you type (stale replies dropped), a planned
    // recipe is unmistakable, adding keeps the dialog open for a second recipe; drag a cell to another day.
    const p = await open(browser, base);
    await p.tab("meals");
    const calls = () => p.evaluate(() => window.calls.filter((c) => c.type === "skylight/mealie/recipes").map((c) => c.query));
    // Two cells that are on the grid whatever weekday it is: "tomorrow" is off the grid on Saturdays
    // (the grid shows this week), so use today's dinner as the source and the first other visible day's lunch as the target.
    const today = await p.evaluate(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; });
    // Source: a visible dinner cell with nothing planned (today's dinner is already planned in the fake).
    const tomorrow = await p.evaluate(() => el.shadowRoot.querySelector('.meal.emptymeal[data-slot="dinner"]')?.dataset.date);
    check(!!tomorrow, "the meal grid shows an unplanned dinner");
    const other = await p.evaluate((t) => [...el.shadowRoot.querySelectorAll('.meal[data-slot="lunch"]')].map((c) => c.dataset.date).find((d) => d !== t), tomorrow);
    check(!!other, "the meal grid shows another day's lunch");
    await p.S(`.meal[data-date="${tomorrow}"][data-slot="dinner"]`).click(); await p.waitForTimeout(300);
    eq(await calls(), [], "no search until something is typed");
    eq(await p.S("#mealie-results .rcardmini").count(), 0, "no recipe list without a search");
    check((await text(p.S(".dialog")))[0].includes("Nothing planned yet"), "empty state explained");
    // a slow reply for "pan" must not overwrite the later "taco" results
    await p.evaluate(() => { window.SLOWSEARCH = "pan"; });
    await p.S("#mealie-q").fill("pan"); await p.waitForTimeout(400);
    await p.S("#mealie-q").fill("taco"); await p.waitForTimeout(500);
    eq(await text(p.S("#mealie-results .rcardmini span")), ["Chicken Tacos"], "results for what was typed last");
    await p.waitForTimeout(800); // the slow "pan" reply arrives now
    eq(await text(p.S("#mealie-results .rcardmini span")), ["Chicken Tacos"], "a stale reply is dropped");
    eq(await p.S("#mealie-q").inputValue(), "taco", "typing survived the result redraws");
    await p.S('#mealie-results [data-action="mealie-add"]').first().click(); await p.waitForTimeout(600);
    eq(await p.S(".dialog").count(), 1, "dialog stays open after adding");
    const planned = await text(p.S(".mplan.planned b"));
    check(planned.length === 1 && planned[0].includes("✓") && planned[0].includes("Chicken Tacos"), `planned recipe shown clearly: ${planned}`);
    eq(await p.S("#mealie-results .rcardmini").count(), 0, "search cleared for the next one");
    await p.S("#mealie-q").fill("pancake"); await p.waitForTimeout(600);
    await p.S('#mealie-results [data-action="mealie-add"]').first().click(); await p.waitForTimeout(600);
    eq((await text(p.S(".mplan.planned b"))).length, 2, "two recipes on one meal");
    await p.S('.dialog [data-action="close"]').click(); await p.waitForTimeout(300);
    const cellText = (await text(p.S(`.meal[data-date="${tomorrow}"][data-slot="dinner"]`)))[0] || "";
    check(cellText.includes("Chicken Tacos") && cellText.includes("Pancakes"), `both show in the cell: ${cellText}`);

    // drag that dinner onto another day's lunch
    const from = await p.S(`.meal[data-date="${tomorrow}"][data-slot="dinner"]`).boundingBox();
    const to = await p.S(`.meal[data-date="${other}"][data-slot="lunch"]`).boundingBox();
    await p.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await p.mouse.down();
    await p.mouse.move(from.x + from.width / 2 + 12, from.y + from.height / 2 + 4, { steps: 3 });
    await p.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
    eq(await p.evaluate(() => !!el.shadowRoot.querySelector(".meal.dropover")), true, "target cell highlighted while dragging");
    await p.mouse.up(); await p.waitForTimeout(700);
    const moves = await p.evaluate(() => window.MOVES || []);
    eq(moves.length, 2, "both entries moved");
    check(moves.every((m) => m.date === other && m.slot === "lunch"), `moved to the other day's lunch: ${JSON.stringify(moves)}`);
    eq(await p.evaluate(() => [!!el._mdrag, el.shadowRoot.querySelectorAll(".mealghost, .dragging, .dropover").length]), [false, 0], "nothing left behind after the drop");
    // a drag the page never sees the end of (finger lifted elsewhere, window hidden) is abandoned cleanly
    await p.evaluate(() => { el._mdrag = { cell: el.shadowRoot.querySelector(".meal"), active: true, pid: 99, timer: 0, ghost: null, over: null }; window.dispatchEvent(new Event("blur")); });
    eq(await p.evaluate(() => !!el._mdrag), false, "a lost drag is abandoned when the window loses focus");
    const lunch = (await text(p.S(`.meal[data-date="${other}"][data-slot="lunch"]`)))[0] || "";
    check(lunch.includes("Chicken Tacos") && lunch.includes("Pancakes"), `that lunch now holds them: ${lunch}`);
    eq(await p.S(".dialog").count(), 0, "a drag doesn't open the editor");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async rrule_until_forms(browser, base) {
    // "Repeats until a date": Google wants UNTIL as the end of that day in UTC, Local Calendar the local form,
    // all-day events a plain date; the plain-English text shows the right local day for the UTC form.
    const p = await open(browser, base, { ctx: { timezoneId: "America/New_York" } });
    await p.evaluate(() => { window.hass.entities = { "calendar.family": { platform: "google" }, "calendar.alex": { platform: "local_calendar" } }; el.hass = { ...window.hass }; });
    const r = { freq: "DAILY", interval: 1, days: new Set(), end: "until", until: "2026-12-20", count: 10 };
    eq(await p.evaluate((r) => el._buildRrule({ ...r, days: new Set() }, false, "calendar.family"), r), "FREQ=DAILY;UNTIL=20261221T045959Z", "Google, timed: end of Dec 20 Eastern in UTC");
    eq(await p.evaluate((r) => el._buildRrule({ ...r, days: new Set() }, false, "calendar.alex"), r), "FREQ=DAILY;UNTIL=20261220T235959", "Local Calendar, timed: local form");
    eq(await p.evaluate((r) => el._buildRrule({ ...r, days: new Set() }, true, "calendar.family"), r), "FREQ=DAILY;UNTIL=20261220", "all-day: plain date");
    eq(await p.evaluate((r) => el._buildRrule({ ...r, days: new Set() }, false, "calendar.unknown"), r), "FREQ=DAILY;UNTIL=20261221T045959Z", "unknown calendar: the RFC 5545 form");
    eq(await p.evaluate(() => el._rruleText("FREQ=DAILY;UNTIL=20261221T045959Z")), "every day, until Dec 20, 2026", "UTC until shown as the local day");
    eq(await p.evaluate(() => el._rruleText("FREQ=WEEKLY;BYDAY=TU,TH;UNTIL=20261220")), "every week on Tue, Thu, until Dec 20, 2026", "date until unchanged");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async verse_of_day(browser, base) {
    // Today card, screensaver line, and the Setup section (key, translation, family verses).
    const p = await open(browser, base);
    await p.evaluate(() => { el.ui.alertPop = null; clearInterval(el._alertTimer); el.render(); });
    await p.waitForTimeout(400);
    const hv = (await text(p.S("header .hverse")))[0] || "";
    check(hv.includes("Be strong and courageous") && hv.includes("Joshua 1:9") && hv.includes("ESV"), `verse in the header under the date: ${hv}`);
    eq(await p.S(".verse").count(), 0, "no card while it's in the header");
    await p.evaluate(() => { D.settings.verse_place = "card"; push(); }); await p.waitForTimeout(300);
    const card = (await text(p.S(".verse")))[0] || "";
    check(card.includes("Be strong and courageous") && card.includes("Joshua 1:9") && card.includes("ESV"), `verse card: ${card}`);
    eq(await p.S("header .hverse").count(), 0, "no header verse while it's a card");
    await p.evaluate(() => { D.settings.verse_place = "header"; push(); }); await p.waitForTimeout(300);
    eq(await p.evaluate(() => window.VERSECALLS), 1, "fetched once");
    await p.evaluate(() => el._tickClock()); await p.waitForTimeout(200);
    eq(await p.evaluate(() => window.VERSECALLS), 1, "not fetched again the same day");
    // screensaver: the verse sits under the clock, with the photo's caption still at the bottom
    await p.evaluate(async () => { await el.startSaver(); }); await p.waitForTimeout(400);
    const sv = (await text(p.S("#sv-verse")))[0] || "";
    check(sv.includes("Be strong and courageous") && sv.includes("Joshua 1:9 (ESV)"), `saver verse: ${sv}`);
    await p.evaluate(() => el.stopSaver());
    // Setup: save a key (never echoed back), pick a translation, type family verses
    await p.tab("settings"); await p.waitForTimeout(300);
    await p.S("#esv-key").fill("esv-secret-123");
    await p.S('[data-action="esv-save"]').click(); await p.waitForTimeout(400);
    const cfg = await p.evaluate(() => calls.filter((c) => c.type === "skylight/verse/configure").at(-1));
    eq(cfg?.esv_key, "esv-secret-123", "key sent to the server");
    check((await p.S("#esv-key").getAttribute("placeholder")).includes("saved"), "key shown as saved");
    check(!(await p.content()).includes("esv-secret-123"), "key not echoed into the page");
    await p.S('select[data-key="verse_translation"]').selectOption("net"); await p.waitForTimeout(400);
    eq(await p.evaluate(() => D.settings.verse_translation), "net", "translation saved");
    await p.S("#family-verses").fill("Joshua 24:15\n\nPhilippians 4:13 ");
    await p.S("#family-verses").dispatchEvent("change"); await p.waitForTimeout(400);
    eq(await p.evaluate(() => D.settings.family_verses), ["Joshua 24:15", "Philippians 4:13"], "family verses saved as a list");
    check(await p.evaluate(() => window.VERSECALLS) >= 3, "verse fetched again after Setup changes");
    // off on Today: the card goes away
    await p.S('select[data-change="verse-today"]').selectOption("off"); await p.waitForTimeout(300);
    await p.evaluate(() => { el.ui.tab = "home"; el.render(); });
    eq(await p.S(".verse, header .hverse").count(), 0, "verse hidden when off");
    eq(p.errors, [], "page errors");
    await p.context().close();
  },

  async feels_like_computed(browser, base) {
    // A source with no apparent temperature: "feels like" is worked out from temperature, humidity and wind.
    const p = await open(browser, base);
    await p.evaluate(() => {
      window.hass.states["weather.home"].attributes = { ...window.hass.states["weather.home"].attributes, temperature: 90, humidity: 70, wind_speed: 5, temperature_unit: "°F", wind_speed_unit: "mph" };
      delete window.hass.states["weather.home"].attributes.apparent_temperature;
      const orig = window.hass.callWS;
      window.hass.callWS = async (m) => {
        if (m.type === "call_service" && m.domain === "weather" && m.service_data.type === "hourly") {
          return { response: { "weather.home": { forecast: [...Array(12)].map((_, k) => ({ datetime: new Date(Date.now() + k * 36e5).toISOString(), condition: "sunny", temperature: 20 + k, humidity: 50, wind_speed: 20 })) } } };
        }
        return orig(m);
      };
      el.hass = { ...window.hass }; el.wx = null; el._noForecast = null;
    });
    await p.tab("weather");
    await p.evaluate(() => el._loadWeatherFull(true)); await p.waitForTimeout(800);
    const feels = (await text(p.S(".wnow .hint")))[0] || "";
    check(/Feels like 10[5-7]°/.test(feels), `heat index for 90°F / 70% (NWS table says 106): ${feels}`);
    eq(await p.S(".whourly svg polyline.wfeels").count(), 1, "computed wind chill drawn on the hourly chart");
    const row = (await text(p.S(".wtable tr"))).find((r) => r.startsWith("Feels like")) || "";
    check(/Feels like\s*4°/.test(row.replace(/−/g, "-")), `wind chill for 20°F at 20 mph (NWS table says 4): ${row.slice(0, 40)}`);
    eq(p.errors, [], "page errors");
    await p.context().close();
  },
};

const wanted = process.argv.slice(2);
const names = wanted.length ? wanted : Object.keys(SCENARIOS).filter((n) => n !== "fuzz"); // the random walk runs only when asked for (slow)
const srv = await serve();
const base = `http://localhost:${srv.address().port}/`;
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
let failed = 0;
for (const name of names) {
  const t0 = Date.now();
  try {
    if (!SCENARIOS[name]) throw new Fail(`no scenario "${name}"`);
    await SCENARIOS[name](browser, base);
    console.log(`ok    ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}: ${e instanceof Fail ? e.message : e.stack || e}`);
  }
}
await browser.close();
srv.close();
console.log(failed ? `${failed} of ${names.length} failed` : `all ${names.length} passed`);
process.exit(failed ? 1 : 0);
