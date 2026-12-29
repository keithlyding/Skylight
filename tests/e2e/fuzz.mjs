// A seeded random walk over the whole app: real touch gestures (drift, long holds, two fingers), typing, swipes,
// pop-ups, data pushes, clock jumps (idle, screensaver, night, midnight), resizes. After every step the page
// must have thrown no error, and every few steps the app must still be workable: a screensaver goes away with a
// tap, a dialog closes, the tabs switch, a redraw finishes. Any failure prints the seed and the steps to replay.
//   FUZZ_SEED=7 FUZZ_STEPS=300 node tests/e2e/run.mjs fuzz
export async function fuzz(p, { seed, steps, wait, log }) {
  let s = seed >>> 0;
  const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const cdp = await p.context().newCDPSession(p);
  const touch = async (x, y, { dx = 0, dy = 0, hold = 60, id = 1 } = {}) => {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id }] });
    for (let i = 1; i <= 4; i++) { if (dx || dy) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + (dx * i) / 4, y: y + (dy * i) / 4, id }] }); await wait(hold / 4); }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await wait(250); await p.waitForTimeout(350); // (real time too: Chrome delivers a tap's click up to 300 ms later, after its double-tap check; the fake clock doesn't move that)
  };
  // A fling keeps scrolling for a while in real time; a tap during it is Chrome's "stop the fling", not a tap
  // (as on any phone). Wait until nothing has scrolled for a moment before the next touch.
  const settle = async () => {
    let last = "";
    for (let i = 0; i < 20; i++) {
      const now = await p.evaluate(() => [...el.shadowRoot.querySelectorAll("*")].filter((e) => e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1).map((e) => `${e.scrollTop}/${e.scrollLeft}`).join(","));
      if (now === last) return;
      last = now; await p.waitForTimeout(120);
    }
  };
  // Everything on screen a finger could land on, inside the panel.
  const targets = () => p.evaluate(() => {
    const vw = innerWidth, vh = innerHeight, out = [];
    const sel = '[data-action], .tab, [data-change], [data-pick], [data-drag], button, input, select, textarea, a, .saver, .item, .ev, .cell, summary';
    for (const e of el.shadowRoot.querySelectorAll(sel)) {
      if (e.disabled || !e.checkVisibility?.({ visibilityProperty: true })) continue;
      const r = e.getBoundingClientRect();
      if (r.width < 4 || r.height < 4 || r.right < 0 || r.bottom < 0 || r.left > vw || r.top > vh) continue;
      const x = Math.max(2, Math.min(vw - 2, r.left + r.width / 2)), y = Math.max(2, Math.min(vh - 2, r.top + r.height / 2));
      // only if it is really the thing under that point (not covered by a dialog or the screensaver)
      const top = el.shadowRoot.elementFromPoint(x, y);
      if (!top || !(top === e || e.contains(top))) continue;
      out.push({ x, y, d: (e.dataset.action || e.dataset.change || e.dataset.pick || e.dataset.tab || e.tagName.toLowerCase()).slice(0, 30) });
    }
    return out;
  });
  const state = () => p.evaluate(() => ({ tab: el.ui.tab, saver: !!el.ui.saver, dialog: el.ui.dialog?.type || null, cook: !!el.cook, pick: !!el.$pick?.firstChild, pops: (el.ui.reminderPop || []).length + (el.ui.alertPop || []).length, errs: p_errs() }));
  await p.evaluate(() => { window.p_errs = () => window.__errs.length; window.__dlg = []; const o = el._openDialog.bind(el); el._openDialog = (d) => { window.__dlg.push(`${d?.type} ${new Error().stack.split("\n").slice(2, 5).map((l) => l.trim().replace(/^at /, "").split("/").pop().split("?")[0]).join(" < ")}`); return o(d); }; });
  const words = ["Milk", "Soccer 🥅", "Dentist at 4", "<b>bold</b>", "it's \"quoted\"", "😀😀😀", "x".repeat(120), "2026-13-45", "-1", "   ", "Pumpkin pie"];
  const run = [];
  const note = (what) => { run.push(what); if (log) console.log("      " + what); };
  const kinds = ["tap", "tap", "tap", "tap", "tap", "tap", "type", "swipe", "clock", "clock", "push", "key", "resize", "scroll", "special"];
  for (let i = 0; i < steps; i++) {
    const kind = pick(kinds);
    try {
      if (kind === "tap") {
        const ts = await targets();
        if (!ts.length) { note("tap: nothing on screen"); continue; }
        const t = pick(ts);
        const how = pick(["clean", "clean", "clean", "drift", "hold", "far", "double", "two"]);
        const o = how === "drift" ? { dx: int(-14, 14), dy: int(-14, 14) } : how === "hold" ? { hold: int(500, 1200) } : how === "far" ? { dy: int(-60, 60), dx: int(-30, 30) } : {};
        note(`tap ${how} ${t.d} @${Math.round(t.x)},${Math.round(t.y)}`);
        await touch(t.x, t.y, o);
        if (how === "double") await touch(t.x, t.y, {});
        if (how === "two") { const u = pick(ts); await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: t.x, y: t.y, id: 1 }, { x: u.x, y: u.y, id: 2 }] }); await wait(80); await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await wait(250); }
      } else if (kind === "type") {
        const w = pick(words);
        const typed = await p.evaluate(() => { const a = el.shadowRoot.activeElement; return a && /^(INPUT|TEXTAREA)$/.test(a.tagName) ? a.id || a.tagName : null; });
        if (!typed) { const ts = (await targets()).filter((t) => t.d === "input" || t.d === "textarea"); if (!ts.length) continue; const t = pick(ts); await touch(t.x, t.y, {}); }
        note(`type "${w.slice(0, 20)}" into ${typed || "a box"}`);
        await p.keyboard.type(w, { delay: 0 });
        if (rnd() < 0.4) await p.keyboard.press("Enter");
        await wait(300);
      } else if (kind === "swipe") {
        const dir = rnd() < 0.5 ? -1 : 1; const y = int(200, 700), x = int(500, 900);
        note(`swipe ${dir < 0 ? "left" : "right"} @${x},${y} on ${await p.evaluate(([x, y]) => { let e = el.shadowRoot.elementFromPoint(x, y); let out = []; while (e && e !== el) { const cs = getComputedStyle(e); out.push(`${e.tagName.toLowerCase()}.${String(e.className).split(" ")[0]}[ta=${cs.touchAction} obx=${cs.overscrollBehaviorX} ox=${cs.overflowX} ${e.scrollWidth}/${e.clientWidth}@${e.scrollLeft}]`); e = e.parentElement; } return out.join(" > ") + ` root=${getComputedStyle(document.documentElement).overscrollBehaviorX}/${document.documentElement.style.overscrollBehaviorX}`; }, [x, y])}`);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] });
        for (let k = 1; k <= 6; k++) { await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + dir * 30 * k, y, id: 1 }] }); await wait(20); }
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await wait(300);
        await settle(); await p.waitForTimeout(1500); // (real time: Chrome drops the tap that lands while a fling is still alive, even one that moved nothing, as on any phone)
      } else if (kind === "clock") {
        const mins = pick([1, 2, 5, 12, 25, 45, 90]);
        note(`clock +${mins} min`);
        await wait(mins * 60000);
      } else if (kind === "push") {
        const what = pick(["reminder", "alert", "data", "weather", "chores"]);
        note(`push ${what}`);
        await p.evaluate((what) => {
          if (what === "reminder") window.remCb({ summary: "Dentist " + Math.random().toFixed(2), message: "Today at 4:00 PM", members: [], end: new Date(Date.now() + 3600000).toISOString() });
          else if (what === "alert") { el.ui.alertPop = [{ id: "a" + Math.random(), event: "Tornado Warning", headline: "Take cover", severity: "Extreme", sent: new Date().toISOString() }]; el.render(); }
          else if (what === "chores") { const c = D.chores[Math.floor(Math.random() * D.chores.length)]; if (c) { c.completions = c.completions.length ? [] : [new Date().toISOString().slice(0, 10)]; } window.push(); }
          else window.push();
        }, what);
        await wait(300);
      } else if (kind === "key") {
        const k = pick(["Escape", "Enter", "Tab", "Backspace", "ArrowDown"]);
        note(`key ${k}`); await p.keyboard.press(k); await wait(150);
      } else if (kind === "resize") {
        const [w, h] = pick([[1536, 864], [390, 844], [1024, 768], [1536, 864]]);
        note(`resize ${w}x${h}`); await p.setViewportSize({ width: w, height: h }); await wait(500);
      } else if (kind === "scroll") {
        note("scroll"); await p.mouse.move(700, 500); await p.mouse.wheel(0, int(-600, 600)); await wait(200);
      } else {
        const what = pick(["saver", "idle", "night", "kbshow", "kbhide", "blur", "midnight"]);
        note(`special ${what}`);
        await p.evaluate(async (what) => {
          if (what === "saver") await el.startSaver();
          else if (what === "idle") { el._lastActivity = Date.now() - 3600000; el._checkIdle(); }
          else if (what === "kbshow") el._kbShow?.(true);
          else if (what === "kbhide") el._kbShow?.(false);
          else if (what === "blur") { window.dispatchEvent(new Event("blur")); document.dispatchEvent(new Event("visibilitychange")); }
        }, what);
        if (what === "night") { await p.evaluate(() => { D.settings.night_start = "00:00"; D.settings.night_end = "23:59"; D.settings.night_dim = true; window.push(); }); await wait(11000); }
        if (what === "midnight") { const ms = await p.evaluate(() => { const d = new Date(); return (24 - d.getHours()) * 3600000 - d.getMinutes() * 60000 + 60000; }); await wait(ms); }
        await wait(300);
      }
    } catch (e) {
      throw new Error(`step ${i} (${run[run.length - 1]}) threw: ${e.message}\n  seed ${seed}\n  ${run.slice(-25).join("\n  ")}`);
    }
    // Still the same page, answering? A failed check isn't a navigation (a real one prints NAVIGATED): after a
    // day-long clock jump under load the page can be busy for a moment. Ask again after 2 s, and say what failed.
    const gone = () => p.evaluate(() => typeof el === "undefined").then((v) => (v ? "the panel is gone (the page navigated)" : null), (e) => `no answer: ${String(e.message || e).split("\n")[0]}`);
    const first = await gone();
    if (first) {
      await p.waitForTimeout(2000);
      const again = await gone();
      if (again) throw new Error(`the page stopped answering after step ${i} (${run[run.length - 1]}): ${again} (first: ${first}) at ${p.url()}\n  seed ${seed}\n  ${run.slice(-25).join("\n  ")}`);
      console.log(`      (after step ${i} the page was slow to answer: ${first})`);
    }
    const st = await state();
    if (st.errs) {
      const errs = await p.evaluate(() => window.__errs);
      throw new Error(`page error after step ${i} (${run[run.length - 1]}): ${errs.join(" | ")}\n  seed ${seed}\n  ${run.slice(-25).join("\n  ")}`);
    }
    if (i % 8 === 7) await workable(i);
  }
  await workable(steps);
  return run;

  // What a finger would land on at the middle of the first element matching `sel` (for the failure message).
  function onTop(sel) {
    return p.evaluate((sel) => { const b = el.shadowRoot.querySelector(sel); if (!b) return "nothing matches"; const r = b.getBoundingClientRect(); const t = el.shadowRoot.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return t ? `${t.tagName.toLowerCase()}.${t.className}`.slice(0, 80) : "nothing"; }, sel);
  }
  // The app must still answer: every overlay goes away, the tabs work, a redraw finishes.
  async function workable(i) {
    const fail = (msg) => { throw new Error(`stuck after step ${i}: ${msg}\n  seed ${seed}\n  ${run.slice(-25).join("\n  ")}`); };
    await p.setViewportSize({ width: 1536, height: 864 }); await wait(300); await settle();
    let st = await state();
    if (st.saver) { // a plain tap in the middle must clear the screensaver
      await touch(760, 430, {}); st = await state();
      if (st.saver) fail("the screensaver did not go away on a tap");
    }
    // Pop-ups sit above everything but the screensaver, pick lists and editors included, so they go first: a person
    // taps OK before reaching what's underneath (a reminder over an open pick list, nightly of 27 Dec 2026).
    for (const pop of ["reminder-dismiss", "alert-dismiss"]) {
      for (let k = 0; k < 4 && (await p.evaluate((a) => !!el.shadowRoot.querySelector(`[data-action="${a}"]`), pop)); k++) {
        const c = await p.evaluate((a) => { const r = el.shadowRoot.querySelector(`[data-action="${a}"]`).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }, pop);
        await touch(c[0], c[1], {});
      }
    }
    if (await p.evaluate(() => !!el.shadowRoot.querySelector(".alertpop"))) fail("a pop-up did not close on OK");
    for (let k = 0; k < 4 && (await state()).pick; k++) { await p.keyboard.press("Escape"); await wait(200); }
    if ((await state()).pick) { const c = await p.evaluate(() => { const b = el.shadowRoot.querySelector('[data-pick="close"]'); const r = b?.getBoundingClientRect(); return r ? [r.left + r.width / 2, r.top + r.height / 2] : null; }); if (c) await touch(c[0], c[1], {}); }
    if ((await state()).pick) fail("the pick list did not close");
    for (let k = 0; k < 3 && (await state()).dialog; k++) {
      // its own Cancel / Done / ✕ first, as a person would (a tap beside a dialog with typing in it keeps it open)
      const c = await p.evaluate(() => { const q = (sel) => [...el.shadowRoot.querySelectorAll(sel)].find((x) => x.getClientRects().length); const b = q('#dialog .dialog [data-action="close"]') || q('#dialog [data-action="pin-cancel"]') || q("#dialog .backdrop"); if (!b) return null; b.scrollIntoView?.({ block: "center" }); const r = b.getBoundingClientRect(); return b.classList.contains("backdrop") ? [4, r.top + 4] : [r.left + r.width / 2, r.top + r.height / 2]; });
      if (c) await touch(c[0], c[1], {}); else await p.keyboard.press("Escape");
      await wait(300);
    }
    st = await state();
    if (st.dialog) fail(`the "${st.dialog}" dialog did not close; on top at its close button: ${await onTop('#dialog .dialog [data-action="close"], #dialog [data-action="pin-cancel"], #dialog .backdrop')}`);
    if (st.cook) { await p.evaluate(() => el.closeCook()); await wait(200); }
    // Timed inside the page: timed from here it included waiting for the page to finish other work first (the
    // timers of a clock jump just before), and a busy CI machine reported a 2006 ms "render" (nightly, 23 Dec 2026)
    // where every screen redraws in a few tens of milliseconds.
    const ok = await p.evaluate(() => { const t0 = performance.now(); try { el.render(); } catch (e) { return String(e); } return Math.round(performance.now() - t0); });
    if (typeof ok !== "number") fail(`render threw: ${ok}`);
    if (ok > 2000) fail(`render took ${ok} ms`);
    for (const tab of ["chores", "home"]) {
      await settle();
      const c = await p.evaluate((t) => { const b = el.shadowRoot.querySelector(`.tab[data-tab="${t}"]`); if (!b) return null; const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }, tab);
      if (!c) fail(`no ${tab} tab button on screen`);
      await p.evaluate(() => { window.__ev = []; if (!window.__evOn) { window.__evOn = true; for (const t of ["pointerdown", "pointerup", "pointercancel", "click", "touchstart", "touchend", "touchcancel", "contextmenu"]) el.shadowRoot.addEventListener(t, (e) => window.__ev.push(`${t}:${e.target.tagName}:${e.defaultPrevented ? "PREVENTED" : ""}${e.cancelable === false ? "uncancelable" : ""}`), true); for (const t of ["touchstart", "touchend", "touchcancel", "click"]) document.addEventListener(t, (e) => window.__ev.push(`doc-${t}:${e.defaultPrevented ? "PREVENTED" : ""}`), true); } });
      await touch(c[0], c[1], {});
      if ((await state()).tab !== tab) {
        console.log("      tab tap events:", JSON.stringify(await p.evaluate(() => window.__ev)), "tab before:", await p.evaluate(() => el.ui.tab), "hasFocus", await p.evaluate(() => document.hasFocus()), "active", await p.evaluate(() => `${document.activeElement?.tagName}/${el.shadowRoot.activeElement?.tagName}`));
        await p.evaluate(() => { window.__ev = []; }); await touch(c[0], c[1], {});
        console.log("      second try:", await p.evaluate(() => el.ui.tab), JSON.stringify(await p.evaluate(() => window.__ev)));
      }
      if ((await state()).tab !== tab) fail(`tapping the ${tab} tab did not switch to it (on ${(await state()).tab}); ${await p.evaluate(([x, y]) => { const e = el.shadowRoot.elementFromPoint(x, y); return `under the finger: ${e?.tagName}.${e?.className} action=${e?.closest("[data-action]")?.dataset.action}; suppress=${(el._suppressClickUntil || 0) - Date.now()}ms tapClick=${(el._tapClickUntil || 0) - Date.now()}ms fingerDown=${el._fingerDown} renderWhenUp=${el._renderWhenUp} dialog=${el.ui.dialog?.type} pick=${!!el.$pick.firstChild} active=${el.shadowRoot.activeElement?.tagName}; dialogs opened: ${(window.__dlg || []).slice(-3).join(" | ")}`; }, c)}`);
    }
  }
}
