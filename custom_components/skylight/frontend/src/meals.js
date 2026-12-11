/* Skylight panel: meals, Mealie and cook mode (methods mixed into SkylightPanel). */

import { PANEL_VERSION, MEAL_SLOTS, ymd, parseYmd, addDays, sameDay, esc } from "./helpers.js?v=1.77.1";

const COOK_IDLE_MS = 60 * 60000; // cook mode asks "Still cooking?" after an hour without a touch
const COOK_ASK_MS = 60000; // and a minute later, with no answer, the screensaver comes on over the recipe
import { keepAwake } from "./wake.js?v=1.77.1";

export class MealsView {
  async _loadMealie() {
    if (!this.mealieOn) return;
    const s = this.weekStart(this.ui.anchor);
    const key = `${ymd(s)}|${this.mealie.selected}`;
    if (key === this._mealieKey) return;
    this._mealieKey = key;
    try {
      const meals = await this._hass.callWS({ type: "skylight/mealie/week", start: ymd(s), end: ymd(addDays(s, 6)) });
      if (key !== this._mealieKey) return;
      this.mealieMeals = meals; this.ui.mealieError = null;
    } catch (e) { this.mealieMeals = []; this.ui.mealieError = e.message; }
    if (this.ui.tab === "meals") this.render();
  }
  mealieFor(date, slot) { return this.mealieMeals.filter((m) => m.date === date && m.slot === slot); }
  mealieName(m) { return m.recipe?.name || m.title || "Meal"; }

  openMealieDialog(date, slot) {
    const label = MEAL_SLOTS.find((x) => x[0] === slot);
    const dlg = {
      type: "mealie", date, slot, results: null, loading: false, query: "", recent: null, editNote: null,
      html: () => {
        const current = this.mealieFor(date, slot);
        const synced = this.syncedMeals(parseYmd(date), slot);
        return `
        <h2>${label[2]} ${label[1]} · ${parseYmd(date).toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" })}</h2>
        <div class="label">Planned${current.length > 1 ? ` (${current.length})` : ""}</div>
        ${current.length || synced.length ? "" : `<p class="hint">Nothing planned yet. Search below, or tap 🎲 for a random recipe.</p>`}
        ${current.map((m) => this._plannedRowHtml(m, dlg)).join("")}
        ${synced.map((e) => `<div class="syncedrow">📅 <b>${esc(this.mealTitle(e))}</b> <small>from ${esc(this.entityName(e.entity))}</small></div>`).join("")}
        <div class="label" style="margin-top:14px">${current.length ? "Add another recipe" : "Add a recipe"}</div>
        <div class="additem"><input id="mealie-q" type="search" placeholder="Type to search your recipes…" value="${esc(dlg.query)}" data-input="mealie-type" data-enter="mealie-search" data-autofocus><button data-action="mealie-search">Search</button><button data-action="mealie-random" title="Random recipe">🎲</button></div>
        <label class="mservadd">🍽 Make it for <input id="mealie-serv" type="number" min="1" max="200" step="1" inputmode="numeric" placeholder="as written"> servings <small>(leave empty for the recipe as written; cook mode scales to this)</small></label>
        <div class="rgrid" id="mealie-results">${this._mealieResultsHtml(dlg)}</div>
        <div id="mealie-recent">${this._mealieRecentHtml(dlg)}</div>
        <details><summary>More options</summary>
          <div class="additem"><input id="mealie-note" placeholder="Just a note, e.g. Leftovers / Eat out" data-enter="mealie-note"><button data-action="mealie-note">Add note</button></div>
          <div class="additem"><input id="mealie-url" placeholder="Import recipe from a website URL"><button data-action="mealie-import">Import &amp; add</button></div>
        </details>
        <div class="actions"><span class="spacer"></span><button class="primary" data-action="close">Done</button></div>`;
      },
    };
    this._openDialog(dlg);
    this._mealieRecent(dlg);
  }
  _servWord(n) { return `${Math.round(n * 10) / 10} serving${n === 1 ? "" : "s"}`; }
  // One planned meal in the day dialog: a recipe (open it, servings to make, move, remove) or a note (edit it).
  _plannedRowHtml(m, dlg) {
    if (dlg.editNote === m.id) {
      return `<div class="mplan planned noteedit"><span class="noimg">📝</span>
        <div class="grow"><input id="mn-title" value="${esc(m.title || "")}" placeholder="Note" data-enter="mealie-note-save"><input id="mn-text" value="${esc(m.text || "")}" placeholder="Details (optional)" data-enter="mealie-note-save"></div>
        <button data-action="mealie-note-cancel">Cancel</button><button class="primary" data-action="mealie-note-save" data-meal="${m.id}">Save</button></div>`;
    }
    const serv = m.recipe ? `<label class="mservrow" title="How many servings to make">🍽 <input type="number" min="1" max="200" step="1" inputmode="numeric" placeholder="as written" value="${m.servings ? esc(String(m.servings)) : ""}" data-change="mealie-serv-set" data-meal="${m.id}"></label>` : "";
    return `<div class="mplan planned">
      ${m.recipe?.image ? `<img src="${m.recipe.image}" alt="">` : `<span class="noimg">📝</span>`}
      <div class="grow" ${m.recipe ? `data-action="view-recipe" data-recipe="${esc(m.recipe.id)}" data-serv="${m.servings || ""}"` : `data-action="mealie-note-edit" data-meal="${m.id}"`}><b>✓ ${esc(this.mealieName(m))}</b>${m.recipe ? `<small>${m.servings ? `Making ${this._servWord(m.servings)} · ` : ""}View recipe ›</small>` : `<small>${m.text ? `${esc(m.text)} · ` : ""}Tap to edit</small>`}</div>
      ${serv}
      ${m.recipe ? "" : `<button class="mv" data-action="mealie-note-edit" data-meal="${m.id}" title="Change the note">✏️ Edit</button>`}
      <button class="mv" data-action="mealie-move-pick" data-meal="${m.id}" title="Move to another day or meal">📅 Move</button>
      <button class="x" data-action="mealie-remove" data-meal="${m.id}" aria-label="Remove">✕</button></div>`;
  }
  // The newest recipes in Mealie, shown before anything is searched: a recipe just sent from a phone
  // (Mealie's share shortcut) is right there with how long ago it arrived, so it's clear it made it in.
  async _mealieRecent(dlg) {
    try {
      const r = await this._hass.callWS({ type: "skylight/mealie/browse", sort: "new", page: 1 });
      dlg.recent = (r?.items || []).slice(0, 6);
    } catch (e) { dlg.recent = []; }
    if (this.ui.dialog === dlg) this._mealieResultsRedraw(dlg);
  }
  _agoText(iso) {
    const t = Date.parse(iso || "");
    if (!t) return "";
    const min = Math.max(0, Math.round((Date.now() - t) / 60000));
    if (min < 1) return "just now";
    if (min < 60) return `${min} min ago`;
    if (min < 24 * 60) return `${Math.round(min / 60)} h ago`;
    const d = Math.round(min / 1440);
    return d < 14 ? `${d} day${d === 1 ? "" : "s"} ago` : new Date(t).toLocaleDateString([], { month: "short", day: "numeric" });
  }

  // The results grid alone: redrawn as you type, so the box you're typing in is never replaced.
  _mealieResultsHtml(dlg) {
    if (dlg.loading) return `<p class="hint">Searching…</p>`;
    if (!dlg.results) return "";
    return (dlg.results || []).map((r) => `
          <button class="rcardmini" data-action="mealie-add" data-recipe="${esc(r.id)}">
            ${r.image ? `<img src="${r.image}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : ""}<span>${esc(r.name)}</span></button>`).join("")
      || `<p class="hint">No recipes match "${esc(dlg.query)}".</p>`;
  }
  // Before anything is searched: the newest recipes (see _mealieRecent).
  _mealieRecentHtml(dlg) {
    if (dlg.results || dlg.loading || !dlg.recent?.length) return "";
    return `<div class="label">Just added to Mealie</div><div class="rgrid">${dlg.recent.map((r) => `
          <button class="rcardmini" data-action="mealie-add" data-recipe="${esc(r.id)}">
            ${r.image ? `<img src="${r.image}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : ""}<span>${esc(r.name)}${r.added ? `<small class="ago">added ${esc(this._agoText(r.added))}</small>` : ""}</span></button>`).join("")}</div>`;
  }
  _mealieResultsRedraw(dlg) {
    if (this.ui.dialog !== dlg) return;
    const box = this.shadowRoot.getElementById("mealie-results");
    if (box) box.innerHTML = this._mealieResultsHtml(dlg);
    const recent = this.shadowRoot.getElementById("mealie-recent");
    if (recent) recent.innerHTML = this._mealieRecentHtml(dlg);
  }

  // Live search as you type (a short pause), with stale replies dropped so an older, slower answer never
  // overwrites a newer one.
  _mealieTyped(value) {
    const dlg = this.ui.dialog;
    if (dlg?.type !== "mealie") return;
    dlg.query = value;
    clearTimeout(this._mealieTimer);
    if (!value.trim()) { dlg.results = null; dlg.loading = false; this._mealieResultsRedraw(dlg); return; }
    this._mealieTimer = setTimeout(() => this._mealieSearch(), 350);
  }
  async _mealieSearch() {
    const dlg = this.ui.dialog;
    if (dlg?.type !== "mealie") return;
    clearTimeout(this._mealieTimer);
    const q = (this.shadowRoot.getElementById("mealie-q")?.value ?? dlg.query).trim();
    dlg.query = q;
    if (!q) { dlg.results = null; dlg.loading = false; this._mealieResultsRedraw(dlg); return; }
    const req = (dlg.req = (dlg.req || 0) + 1);
    dlg.loading = true; this._mealieResultsRedraw(dlg);
    let results;
    try { results = await this._ws({ type: "skylight/mealie/recipes", query: q }); }
    catch (e) { results = []; }
    if (req !== dlg.req || this.ui.dialog !== dlg) return; // a newer search is on its way
    dlg.results = results; dlg.loading = false;
    this._mealieResultsRedraw(dlg);
  }

  // Add to the plan; the dialog stays open so another recipe can be added to the same meal.
  async _mealieSet(extra) {
    const dlg = this.ui.dialog;
    const serv = Number(this.shadowRoot.getElementById("mealie-serv")?.value || 0);
    const servings = !extra.note_title && serv > 0 ? serv : undefined;
    await this._ws({ type: "skylight/mealie/set", date: dlg.date, slot: dlg.slot, ...extra, ...(servings ? { servings } : {}) });
    await this._reloadMealie();
    if (this.ui.dialog === dlg) {
      dlg.query = ""; dlg.results = null;
      const q = this.shadowRoot.getElementById("mealie-q"); if (q) q.value = "";
      const n = this.shadowRoot.getElementById("mealie-note"); if (n && extra.note_title) { n.value = ""; n.defaultValue = ""; }
      this.renderDialog();
    }
    this._toast(`${extra.random ? "Random recipe added" : extra.note_title ? "Note added" : "Added to the plan"}${servings ? ` for ${this._servWord(servings)}` : ""}`);
  }
  async _mealieNoteSave(id) {
    const dlg = this.ui.dialog;
    const title = this.shadowRoot.getElementById("mn-title")?.value.trim() || "";
    const text = this.shadowRoot.getElementById("mn-text")?.value.trim() || "";
    if (!title) { this._toast("Type a note first"); return; }
    try { await this._ws({ type: "skylight/mealie/update_note", mealplan_id: Number(id), title, text }); }
    catch (e) { return; } // _ws showed the error; the typing stays
    await this._reloadMealie();
    if (this.ui.dialog === dlg) { dlg.editNote = null; this.renderDialog(); }
    this._toast("Note saved");
  }
  async _mealieServSet(el) {
    const meal = this.mealieMeals.find((m) => String(m.id) === String(el.dataset.meal));
    if (!meal) return;
    const n = Number(el.value || 0);
    const servings = n > 0 ? Math.min(200, n) : null;
    await this._ws({ type: "skylight/mealie/servings", mealplan_id: Number(meal.id), date: meal.date, servings });
    meal.servings = servings; this._todayMeals = null;
    if (this.ui.dialog?.type === "mealie") this.renderDialog();
    if (this.ui.tab === "meals") this.render();
    this._toast(servings ? `Making ${this._servWord(servings)}` : "Back to the recipe as written");
  }

  // ---------- edit a recipe from cook mode (saved back to Mealie) ----------
  // Ingredients: one per line; steps: one per paragraph. A line starting with # is a section title in both.
  _recipeEditText(r) {
    const lines = (items, sep) => { let sec = null; const out = []; for (const x of items) { if ((x.section || "") !== (sec ?? "") && x.section) out.push(`# ${x.section}`); sec = x.section || ""; out.push(x.text); } return out.join(sep); };
    return { name: r.name || "", yield: r.yield || "", desc: r.description || "", ings: lines(r.ingredients, "\n"), steps: lines(r.steps, "\n\n") };
  }
  _recipeEditorHtml(c) {
    const e = c.edit;
    return `<div class="ckedit">
      <label>Title<input id="re-name" value="${esc(e.name)}" data-fresh="1"></label>
      <div class="ckedit2"><label>Makes<input id="re-yield" value="${esc(e.yield)}" placeholder="e.g. 4 servings"></label>
        <label>Description<input id="re-desc" value="${esc(e.desc)}"></label></div>
      <label>Ingredients <small>one per line, starting with the amount (2 limes, 1 1/2 cups flour) so it scales · a line starting with # is a section title</small>
        <textarea id="re-ings" rows="10">${esc(e.ings)}</textarea></label>
      <label>Steps <small>one step per paragraph (blank line between) · # for a section title</small>
        <textarea id="re-steps" rows="12">${esc(e.steps)}</textarea></label>
      <div class="actions"><button data-action="recipe-edit-cancel">Cancel</button><span class="spacer"></span><button class="primary" data-action="recipe-edit-save">Save to Mealie</button></div>
    </div>`;
  }
  async _recipeEditSave() {
    const c = this.cook; if (!c?.r || !c.edit) return;
    const $ = (id) => this.$cook.querySelector(`#${id}`);
    const name = $("re-name").value.trim();
    if (!name) { this._toast("The recipe needs a title"); return; }
    const ingredients = $("re-ings").value.split("\n").map((l) => l.trim()).filter(Boolean);
    const steps = []; // one step per paragraph; a "# Section" line may sit right above its first step
    for (const para of $("re-steps").value.split(/\n\s*\n/)) {
      const lines = para.split("\n").map((l) => l.trim()).filter(Boolean);
      while (lines.length && lines[0].startsWith("#")) steps.push(lines.shift());
      if (lines.length) steps.push(lines.join("\n"));
    }
    let res;
    try { res = await this._ws({ type: "skylight/mealie/save_recipe", recipe: c.r.slug || c.key, name, description: $("re-desc").value.trim(), yield: $("re-yield").value.trim(), ingredients, steps }); }
    catch (e) { return; } // _ws showed the error; the editor stays open with the text
    this._cookMemo = null; this._todayMeals = null; this.browse = null;
    this._toast("Saved to Mealie");
    await this.openCook(res.slug || c.key);
    this._reloadMealie();
  }

  // ---------- move a planned meal to any day (the grid shows one week, so dragging can't reach next week) ----------
  openMealMoveDialog(mealId, fromDate, fromSlot) {
    const meal = this.mealieMeals.find((m) => String(m.id) === String(mealId));
    const a = parseYmd(fromDate);
    const dlg = {
      type: "mealmove", meal: mealId, slot: fromSlot, from: fromDate, month: new Date(a.getFullYear(), a.getMonth(), 1),
      html: () => `<h2>Move ${esc(meal ? this.mealieName(meal) : "this meal")}</h2>
        <p class="hint">Pick the meal, then tap the day.</p>
        <div class="seg mvslots">${MEAL_SLOTS.map(([k, l, ic]) => `<button class="${dlg.slot === k ? "on" : ""}" data-action="mealmove-slot" data-slot="${k}">${ic} ${l}</button>`).join("")}</div>
        ${this._monthGridHtml(dlg.month, { pick: "mealmove-day", nav: "mealmove-month", selected: parseYmd(dlg.from) })}
        <div class="actions"><span class="spacer"></span><button data-action="close">Cancel</button></div>`,
    };
    this._openDialog(dlg);
  }
  async _mealMoveTo(date, slot) {
    const dlg = this.ui.dialog;
    if (dlg?.type !== "mealmove" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    if (date === dlg.from && slot === dlg.slot) { this.closeDialog(); return; }
    try {
      await this._ws({ type: "skylight/mealie/move", mealplan_id: Number(dlg.meal), date, slot });
      this.closeDialog();
      this.ui.anchor = parseYmd(date); // show the week it went to
      await this._reloadMealie(); this.render();
      this._toast(`Moved to ${MEAL_SLOTS.find((x) => x[0] === slot)?.[1].toLowerCase() || slot} on ${parseYmd(date).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })}`);
    } catch (e) { await this._reloadMealie(); }
  }

  // ---------- drag a planned meal to another day or row ----------
  _mealDragStart(e) {
    if (this._mdrag) this._mealDragAbort(); // a drag whose end we never saw (second finger, lost pointer): start clean
    const cell = e.target.closest?.(".meal:not(.emptymeal)[data-date]");
    if (!cell || this.ui.dialog || (e.pointerType === "mouse" && e.button !== 0)) return;
    const ids = this.mealieFor(cell.dataset.date, cell.dataset.slot).map((m) => m.id).filter((id) => id !== undefined && id !== null);
    if (!ids.length) return; // synced (calendar) meals and plain notes can't be moved
    const g = { cell, ids, from: { date: cell.dataset.date, slot: cell.dataset.slot }, x0: e.clientX, y0: e.clientY, pid: e.pointerId, active: false, over: null };
    this._mdrag = g;
    // Touch: hold a moment first (a quick tap still opens the editor). Mouse: moving a little starts it.
    if (e.pointerType !== "mouse") g.timer = setTimeout(() => this._mealDragActivate(e), 280);
  }
  _mealDragActivate(e) {
    const g = this._mdrag;
    if (!g || g.active) return;
    g.active = true;
    // No pointer capture: the ghost ignores pointer events and drop targets come from measured rects, so
    // the page's own listeners see every move. (Capturing a touch pointer has been seen to leave the kiosk
    // browser unable to focus text boxes afterwards.)
    g.cell.classList.add("dragging");
    const ghost = g.cell.cloneNode(true);
    ghost.classList.add("mealghost"); ghost.classList.remove("dragging");
    ghost.style.width = `${g.cell.getBoundingClientRect().width}px`;
    this.$app.appendChild(ghost);
    g.ghost = ghost;
    // Where every cell is (measured once; no hit-testing through shadow roots, see test_frontend_static).
    g.cells = [...this.$app.querySelectorAll(".meal[data-date]")].map((c) => [c, c.getBoundingClientRect()]);
    this._mealDragMove(e);
    if (navigator.vibrate) try { navigator.vibrate(15); } catch (err) { /* not supported */ }
  }
  _mealDragMove(e) {
    const g = this._mdrag;
    if (!g || e.pointerId !== g.pid) return;
    if (!g.active) {
      if (Math.hypot(e.clientX - g.x0, e.clientY - g.y0) > (e.pointerType === "mouse" ? 6 : 14)) {
        if (e.pointerType === "mouse") this._mealDragActivate(e);
        else { clearTimeout(g.timer); this._mdrag = null; } // a touch scroll, not a drag
      }
      return;
    }
    e.preventDefault();
    g.ghost.style.transform = `translate(${e.clientX - g.ghost.offsetWidth / 2}px, ${e.clientY - 30}px)`;
    const hit = g.cells.find(([, r]) => e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom);
    const under = hit?.[0];
    const target = under && (under.dataset.date !== g.from.date || under.dataset.slot !== g.from.slot) ? under : null;
    if (target !== g.over) { g.over?.classList.remove("dropover"); target?.classList.add("dropover"); g.over = target; }
  }
  // Drop everything about the current drag without moving anything (pointer lost, window hidden, stale state).
  _mealDragAbort() {
    const g = this._mdrag;
    if (!g) return;
    clearTimeout(g.timer);
    this._mdrag = null;
    if (!g.active) return;
    g.cell.classList.remove("dragging"); g.ghost?.remove(); g.over?.classList.remove("dropover");
  }
  async _mealDragEnd(e) {
    const g = this._mdrag;
    if (!g || (e && e.pointerId !== g.pid)) return;
    const to = g.active && g.over && e?.type !== "pointercancel" ? { date: g.over.dataset.date, slot: g.over.dataset.slot } : null;
    if (g.active) this._suppressClickUntil = Date.now() + 300;
    this._mealDragAbort();
    if (!to) return;
    try {
      for (const id of g.ids) await this._ws({ type: "skylight/mealie/move", mealplan_id: Number(id), ...to });
      await this._reloadMealie();
      this._toast(`Moved to ${MEAL_SLOTS.find((x) => x[0] === to.slot)?.[1].toLowerCase() || to.slot} on ${parseYmd(to.date).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })}`);
    } catch (err) { await this._reloadMealie(); }
  }

  // ---------- Mealie: recipe browser ----------
  async _loadOrganizers() {
    if (this._orgLoaded) return;
    this._orgLoaded = true;
    try { this.mealieOrg = await this._hass.callWS({ type: "skylight/mealie/organizers" }); }
    catch (e) { this.mealieOrg = { categories: [], tags: [] }; }
    if (this.ui.tab === "meals") this.render();
  }
  async _browse(more = false) {
    const b = this.browse || (this.browse = { query: "", category: "", tag: "", sort: "name", items: null, page: 0, pages: 1 });
    const page = more ? b.page + 1 : 1;
    const req = (b.req = (b.req || 0) + 1);
    b.loading = true; if (!more) b.items = null;
    if (this.ui.tab === "meals") this.render();
    try {
      const msg = { type: "skylight/mealie/browse", query: b.query, sort: b.sort, page };
      if (b.category) msg.category = b.category;
      if (b.tag) msg.tag = b.tag;
      const r = await this._hass.callWS(msg);
      if (req !== b.req) return;
      b.items = more ? [...(b.items || []), ...r.items] : r.items;
      b.page = r.page; b.pages = r.total_pages; b.total = r.total; b.error = null;
    } catch (e) {
      if (req !== b.req) return;
      b.error = /unknown command/i.test(e.message || "") ? `Restart Home Assistant to finish updating ${this.appName}.` : e.message; b.items = b.items || [];
    }
    b.loading = false;
    if (this.ui.tab === "meals") this.render();
  }
  renderRecipes() {
    this._loadOrganizers();
    if (!this.browse) this._browse();
    const b = this.browse;
    const org = this.mealieOrg || { categories: [], tags: [] };
    const cats = org.categories.slice(0, 30);
    return `<div class="rbrowse">
      <div class="rbar">
        <input id="rb-q" type="search" placeholder="Search recipes or ingredients…" value="${esc(b.query)}" data-enter="rb-search">
        <select data-change="rb-sort" aria-label="Sort">${[["name", "A–Z"], ["new", "Newest"], ["rating", "Top rated"], ["updated", "Recently edited"]].map(([v, l]) => `<option value="${v}" ${b.sort === v ? "selected" : ""}>${l}</option>`).join("")}</select>
        ${org.tags.length ? `<select data-change="rb-tag" aria-label="Tag"><option value="">All tags</option>${org.tags.map((t) => `<option value="${esc(t.slug)}" ${b.tag === t.slug ? "selected" : ""}>${esc(t.name)}</option>`).join("")}</select>` : ""}
      </div>
      ${cats.length ? `<div class="seg rcats"><button class="${!b.category ? "on" : ""}" data-action="rb-cat" data-cat="">All</button>${cats.map((c) => `<button class="${b.category === c.slug ? "on" : ""}" data-action="rb-cat" data-cat="${esc(c.slug)}">${esc(c.name)}</button>`).join("")}</div>` : ""}
      ${b.error ? `<p class="hint">⚠️ ${esc(b.error)}</p>` : ""}
      <div class="rbgrid">${(b.items || []).map((r) => `<div class="rbcard" role="button" tabindex="0" data-action="cook" data-recipe="${esc(r.slug || r.id)}">
          <div class="rbimg">${r.image ? `<img src="${esc(r.image)}" alt="" loading="lazy" onerror="this.remove()">` : ""}<span>🍽️</span></div>
          <b>${esc(r.name)}</b><small>${[r.total_time ? `⏱ ${esc(r.total_time)}` : "", r.rating ? "★".repeat(Math.round(r.rating)) : ""].filter(Boolean).join(" · ")}</small></div>`).join("")}</div>
      ${b.loading ? `<p class="hint center">Loading recipes…</p>` : b.items && !b.items.length ? `<p class="hint center">No recipes found.</p>` : ""}
      ${!b.loading && b.items && b.page < b.pages ? `<div class="center"><button data-action="rb-more">Show more${b.total ? ` (${b.items.length} of ${b.total})` : ""}</button></div>` : ""}
    </div>`;
  }

  // Hidden delete: hold a recipe picture for 5 s to show its Delete button for 15 s.
  _delShown(key) { return this._delReveal?.key === key && Date.now() < this._delReveal.until; }
  _holdStart(e) {
    const t = e.target.closest?.("[data-hold]");
    if (!t || !e.isPrimary || e.target.closest(".rbdel")) return;
    this._holdCancel();
    const key = t.dataset.hold;
    t.classList.add("holding");
    this._hold = { key, el: t, x: e.clientX, y: e.clientY, timer: setTimeout(() => {
      this._hold = null; t.classList.remove("holding");
      this._holdFired = true; // the finger lifting mustn't open the recipe (see pointerup)
      this._delReveal = { key, until: Date.now() + 15000 };
      clearTimeout(this._delHideTimer);
      this._delHideTimer = setTimeout(() => { this._delReveal = null; this._refreshRecipeViews(); }, 15000);
      if (navigator.vibrate) try { navigator.vibrate(40); } catch (err) { /* not supported */ }
      this._refreshRecipeViews();
    }, 5000) };
  }
  _holdMove(e) {
    const h = this._hold;
    if (h && Math.hypot(e.clientX - h.x, e.clientY - h.y) > 12) this._holdCancel(); // scrolling, not holding
  }
  _holdCancel() {
    if (!this._hold) return;
    clearTimeout(this._hold.timer); this._hold.el.classList.remove("holding"); this._hold = null;
  }
  _refreshRecipeViews() {
    if (this.cook?.r) this.renderCook();
  }

  // ---------- Mealie: cook mode ----------
  async openCook(key, { servings: planned = null } = {}) {
    keepAwake(true, "cook"); // from the tap that opened it (iPhone needs that)
    planned = Number(planned) > 0 ? Number(planned) : null;
    this.cook = { loading: true, key };
    this.renderCook();
    try {
      const r = await this._ws({ type: "skylight/mealie/cook", recipe: key });
      if (this.cook?.key !== key) return;
      const m = this._cookMemo;
      const back = m && m.key === key && Date.now() - m.at < 6 * 3600000 ? m : null; // reopened: ticks and step come back
      this.cook = { key, r, servings: (r.servings && planned) || r.servings || null, planned, mult: 1, step: back ? Math.min(back.step, Math.max(0, r.steps.length - 1)) : 0, got: new Set(back ? back.got : []), qr: false };
    } catch (e) {
      if (this.cook?.key !== key) return;
      this.cook = { key, error: /unknown command/i.test(e.message || "") ? `Restart Home Assistant to finish updating ${this.appName}.` : e.message };
    }
    this.renderCook();
  }
  closeCook() {
    const c = this.cook;
    if (c?.r) this._cookMemo = { key: c.key, got: [...c.got], step: c.step, at: Date.now() }; // ticks survive a reopen (6 h)
    clearInterval(this._cookAskTimer); this._cookAskTimer = null;
    keepAwake(false, "cook"); this.cook = null; this.$cook.innerHTML = ""; this._lastActivity = Date.now();
  }
  // A recipe left open isn't a person at the screen: after an hour without a touch, ask "Still cooking?" for a
  // minute (any tap keeps it). With no answer the photo screensaver comes on over the recipe, which stays open
  // underneath: a tap on the screensaver brings it straight back. (Without a photo source the recipe closes.)
  _cookIdleCheck() {
    const c = this.cook;
    if (!c?.r || this.ui.saver || c.edit) return; // never redraw over someone's typing
    const now = Date.now();
    if (c.ask) {
      if (this._lastActivity > c.ask.since) { this._cookKeep(); return; } // someone touched the screen
      if (now >= c.ask.until) this._cookRest();
      return;
    }
    if (now - this._lastActivity >= COOK_IDLE_MS) {
      c.ask = { since: now, until: now + COOK_ASK_MS };
      this.renderCook();
      clearInterval(this._cookAskTimer);
      this._cookAskTimer = setInterval(() => { // the countdown, once a second
        const left = this.$cook?.querySelector("#ck-left");
        if (!this.cook?.ask || !left) { clearInterval(this._cookAskTimer); this._cookAskTimer = null; return; }
        left.textContent = String(Math.max(0, Math.ceil((this.cook.ask.until - Date.now()) / 1000)));
        if (Date.now() >= this.cook.ask.until) this._cookIdleCheck();
      }, 1000);
    }
  }
  async _cookRest() {
    this._cookKeep(); // the question is answered by silence: the recipe stays, the screen rests
    if (this._hasPhotoSource()) { await this.startSaver(); return; }
    this.closeCook(); this._toast("Cook mode closed after an hour without a touch");
  }
  _cookKeep() {
    if (!this.cook) return;
    this.cook.ask = null; this._lastActivity = Date.now();
    clearInterval(this._cookAskTimer); this._cookAskTimer = null;
    this.renderCook();
  }
  _cookFactor() {
    const c = this.cook;
    return c.r.servings && c.servings ? c.servings / c.r.servings : c.mult;
  }
  _fmtQty(q) {
    if (q >= 10) return String(Math.round(q));
    const whole = Math.floor(q + 1e-9), frac = q - whole;
    const fr = [[0, ""], [1 / 8, "⅛"], [1 / 4, "¼"], [1 / 3, "⅓"], [3 / 8, "⅜"], [1 / 2, "½"], [5 / 8, "⅝"], [2 / 3, "⅔"], [3 / 4, "¾"], [7 / 8, "⅞"], [1, ""]];
    const [v, sym] = fr.reduce((best, x) => (Math.abs(x[0] - frac) < Math.abs(best[0] - frac) ? x : best));
    if (Math.abs(v - frac) > 0.04) return String(Math.round(q * 100) / 100);
    const w = v === 1 ? whole + 1 : whole;
    return w && sym ? `${w} ${sym}` : sym || String(w);
  }
  _ingText(i, f) {
    if (!i.scalable || f === 1) return esc(i.text);
    const q = i.qty * f, plural = q > 1;
    const unit = plural ? i.unit_plural || i.unit : i.unit;
    const food = plural && !unit ? i.food_plural || i.food : i.food;
    return `<b>${this._fmtQty(q)}</b> ${esc([unit, food].filter(Boolean).join(" "))}${i.note ? `, ${esc(i.note)}` : ""}`;
  }
  renderCook() {
    if (!this.$cook) return;
    const c = this.cook;
    if (!c) { this.$cook.innerHTML = ""; return; }
    const shell = (inner) => `<div class="cook" role="dialog" aria-label="Cook mode">${inner}</div>`;
    if (c.loading || c.error) {
      this.$cook.innerHTML = shell(`<div class="cktop"><h2>${c.error ? "Couldn't open the recipe" : "Loading recipe…"}</h2><span class="spacer"></span><button class="ckx" data-action="cook-close">✕ Close</button></div>
        ${c.error ? `<p class="hint" style="padding:0 24px">${esc(c.error)}</p>` : ""}`);
      return;
    }
    const r = c.r, f = this._cookFactor();
    const unscalable = f !== 1 && r.ingredients.some((i) => !i.scalable && /\d/.test(i.text));
    const serv = r.servings
      ? `<div class="ckserv"><button data-action="cook-serv" data-d="-1" aria-label="Fewer servings">−</button><span><b>${Math.round(c.servings * 10) / 10}</b> servings${c.servings !== r.servings ? `<small>recipe makes ${Math.round(r.servings * 10) / 10}</small>` : ""}</span><button data-action="cook-serv" data-d="1" aria-label="More servings">+</button><button class="reset" data-action="cook-serv" data-d="0" ${c.servings !== r.servings ? "" : `style="visibility:hidden" disabled tabindex="-1" aria-hidden="true"`}>As written</button></div>`
      : `<div class="seg ckmult">${[0.5, 1, 1.5, 2, 3].map((m) => `<button class="${c.mult === m ? "on" : ""}" data-action="cook-mult" data-m="${m}">×${m === 0.5 ? "½" : m === 1.5 ? "1½" : m}</button>`).join("")}</div>`;
    let lastSec = null;
    const ings = r.ingredients.map((i, k) => {
      const head = i.section && i.section !== lastSec ? `<h4>${esc(i.section)}</h4>` : "";
      lastSec = i.section || lastSec;
      return `${head}<button class="ckii ${c.got.has(k) ? "got" : ""}" data-action="cook-ing" data-k="${k}"><span class="box">${c.got.has(k) ? "✓" : ""}</span><span>${this._ingText(i, f)}</span></button>`;
    }).join("");
    let lastStepSec = null;
    const steps = r.steps.map((s, k) => {
      const head = s.section && s.section !== lastStepSec ? `<h4>${esc(s.section)}</h4>` : "";
      lastStepSec = s.section || lastStepSec;
      return `${head}<button class="ckstep ${k === c.step ? "on" : k < c.step ? "past" : ""}" data-action="cook-step" data-k="${k}"><span class="num">${k + 1}</span><p>${esc(s.text)}</p></button>`;
    }).join("");
    // Rebuilding the screen resets scroll positions; remember them so it doesn't jump to the top.
    const kept = [".ckbody", ".ckings", ".cksteps"].map((sel) => this.$cook.querySelector(sel)?.scrollTop || 0);
    const times = [r.prep_time ? `Prep ${esc(r.prep_time)}` : "", r.cook_time ? `Cook ${esc(r.cook_time)}` : "", r.total_time ? `Total ${esc(r.total_time)}` : ""].filter(Boolean).join(" · ");
    this.$cook.innerHTML = shell(`
      <div class="cktop">
        <div class="ckimg holdable" data-hold="${esc(r.slug || r.id)}">${r.image ? `<img src="${esc(r.image)}" alt="" draggable="false" onerror="this.remove()">` : ""}<span>🍽️</span>
          ${this._delShown(r.slug || r.id) ? `<button class="rbdel" data-action="recipe-delete" data-recipe="${esc(r.slug || r.id)}" data-name="${esc(r.name)}">🗑 Delete</button>` : ""}</div>
        <div class="cktitle"><h2>${esc(r.name)}</h2>${times ? `<small>⏱ ${times}</small>` : ""}</div>
        <span class="spacer"></span>
        ${serv}
        ${r.link ? `<button data-action="cook-qr" title="Open on your phone">📱 On my phone</button>` : ""}
        ${c.edit ? "" : `<button data-action="recipe-edit" title="Change the title, ingredients or steps">✏️ Edit</button>`}
        <button class="ckx" data-action="cook-close">✕ Close</button>
      </div>
      ${c.edit ? this._recipeEditorHtml(c) : `<div class="ckbody">
        <section class="ckings"><h3>Ingredients <small>${c.got.size}/${r.ingredients.length}</small></h3>
          ${c.planned && !r.servings ? `<p class="hint">Planned for ${this._servWord(c.planned)}, but this recipe doesn't say how many it makes, so nothing is scaled. Add it under ✏️ Edit → Makes.</p>` : ""}
          ${unscalable ? `<p class="hint">Some amounts are plain text in Mealie and aren't scaled.</p>` : ""}
          ${ings || `<p class="hint">None listed</p>`}
          ${r.notes.length ? `<h3>Notes</h3>${r.notes.map((n) => `<p class="cknote">${n.title ? `<b>${esc(n.title)}:</b> ` : ""}${esc(n.text)}</p>`).join("")}` : ""}
        </section>
        <section class="cksteps"><h3>Steps${r.steps.length ? ` <small>${Math.min(c.step + 1, r.steps.length)} of ${r.steps.length}</small>` : ""}</h3>
          ${steps || `<p class="hint">No steps in this recipe.${r.source ? ` <br>Source: ${esc(r.source)}` : ""}</p>`}</section>
      </div>`}
      ${r.steps.length && !c.edit ? `<div class="cknav"><button data-action="cook-prev" ${c.step <= 0 ? "disabled" : ""}>‹ Back</button>
        <span>Step ${c.step + 1} of ${r.steps.length}</span>
        <button class="primary" data-action="${c.step >= r.steps.length - 1 ? "cook-close" : "cook-next"}">${c.step >= r.steps.length - 1 ? "Done 🎉" : "Next ›"}</button></div>` : ""}
      ${c.ask ? `<div class="ckask" data-action="cook-keep"><div class="ckaskcard"><h3>Still cooking?</h3>
        <p>Nobody has touched the screen for an hour. The screensaver starts in <b id="ck-left">${Math.max(0, Math.ceil((c.ask.until - Date.now()) / 1000))}</b> seconds; the recipe will still be here when you tap the screen.</p>
        <div class="ckaskbtns"><button class="primary" data-action="cook-keep">Keep cooking</button><button data-action="cook-close">Close the recipe</button></div></div></div>` : ""}
      ${c.qr ? `<div class="ckqr" data-action="cook-qr"><div class="ckqrcard"><h3>Scan with your phone</h3><div class="qrbox">${c.qrSvg || "…"}</div>
        <p class="hint">Opens this recipe in Mealie. Your phone must be able to reach Mealie (same Wi-Fi, or a link set in Setup → Mealie).</p><small class="qrurl">${esc(r.link)}</small></div></div>` : ""}`);
    [".ckbody", ".ckings", ".cksteps"].forEach((sel, i) => { const el = this.$cook.querySelector(sel); if (el) el.scrollTop = kept[i]; });
    const on = this.$cook.querySelector(".ckstep.on");
    if (on && c.scrollStep) { on.scrollIntoView({ block: "center", behavior: "smooth" }); c.scrollStep = false; }
  }
  async _cookQr() {
    const c = this.cook;
    c.qr = !c.qr;
    if (c.qr && !c.qrSvg) {
      try {
        const m = await import(new URL(`qrcode.js?v=${PANEL_VERSION}`, new URL("..", import.meta.url)).href);
        const q = m.default(0, "M"); q.addData(c.r.link); q.make();
        c.qrSvg = q.createSvgTag({ cellSize: 6, margin: 4, scalable: true });
      } catch (e) { c.qrSvg = `<p class="hint">Couldn't make the QR code.</p>`; }
    }
    this.renderCook();
  }

  // ---------- setup PIN ----------
  get pinSet() { return !!this.data?.security?.pin_set; }
  get unlocked() { return !this.pinSet || (this._unlockUntil || 0) > Date.now(); }

  openMealDialog(date, slot) {
    const current = this.data.meals?.[date]?.[slot] || "";
    const label = MEAL_SLOTS.find((s) => s[0] === slot);
    const recent = [...new Set(Object.values(this.data.meals || {}).map((m) => m[slot]).filter(Boolean))].slice(-8);
    const synced = this.syncedMeals(parseYmd(date), slot);
    this._openDialog({
      type: "meal", date, slot,
      html: () => `
        <h2>${label[2]} ${label[1]} · ${parseYmd(date).toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" })}</h2>
        ${synced.map((e) => `<div class="syncedrow">📅 <b>${esc(this.mealTitle(e))}</b> <small>from ${esc(this.entityName(e.entity))}</small>${e.description ? `<p class="hint">${esc(e.description).slice(0, 300)}</p>` : ""}</div>`).join("")}
        ${synced.length ? `<p class="hint">Synced meals are edited in their own app (e.g. Plan to Eat). You can add an extra note below.</p>` : ""}
        <label>What's on the menu?<input id="mealtext" value="${esc(current)}" data-autofocus data-enter="save-meal" placeholder="Tacos"></label>
        ${recent.length ? `<div class="label">Recent</div><div class="chips">${recent.map((r) => `<button class="chip" onclick="this.getRootNode().getElementById('mealtext').value=this.textContent">${esc(r)}</button>`).join("")}</div>` : ""}
        <div class="actions"><span class="spacer"></span>
          <button data-action="close">Cancel</button>
          <button class="primary" data-action="save-meal">Save</button></div>`,
    });
  }

  mealSlot(ev) {
    const entityText = `${ev.entity} ${this.entityName(ev.entity)}`.toLowerCase();
    const summary = ev.summary.toLowerCase();
    for (const text of [entityText, summary]) {
      for (const [slot] of MEAL_SLOTS) if (text.includes(slot)) return slot;
      if (text.includes("supper")) return "dinner";
    }
    if (ev.allDay) return "dinner";
    const h = ev.start.getHours() + ev.start.getMinutes() / 60;
    return h < 10.5 ? "breakfast" : h < 15 ? "lunch" : h < 17 ? "snack" : "dinner";
  }
  mealTitle(ev) { return ev.summary.replace(/^\s*(breakfast|lunch|dinner|supper|snacks?)\s*[:\-–]\s*/i, ""); }

  // Mealie's own calendar entities (calendar.mealie_*) mirror the plan the panel already shows live; with
  // Mealie connected they'd draw every meal twice, and lag behind a move until Home Assistant polls them.
  _isMealieCal(e) { return this._hass.entities?.[e]?.platform === "mealie" || /^calendar\.mealie/i.test(e); }
  async _loadMealEvents() {
    const cals = (this.data.meal_calendars || []).filter((e) => this._hass.states[e] && !(this.mealieOn && this._isMealieCal(e)));
    const s = this.weekStart(this.ui.anchor), e = addDays(s, 7);
    const key = `${ymd(s)}|${cals.join(",")}`;
    if (key === this._mealKey) return;
    this._mealKey = key;
    const res = await Promise.all(cals.map(async (entity) => {
      try {
        const evs = await this._hass.callApi("GET", `calendars/${entity}?start=${encodeURIComponent(s.toISOString())}&end=${encodeURIComponent(e.toISOString())}`);
        return evs.map((x) => this._normalizeEvent(x, entity));
      } catch (err) { console.warn("Skylight: meal calendar failed", entity, err); return []; }
    }));
    if (key !== this._mealKey) return;
    this.mealEvents = res.flat();
    if (this.ui.tab === "meals") this.render();
  }
  syncedMeals(day, slot) {
    return this.mealEvents.filter((e) => sameDay(e.start, day) && this.mealSlot(e) === slot);
  }

  renderMeals() {
    const toggle = this.mealieOn ? `<div class="seg mealsview"><button class="${this.ui.mealsView !== "recipes" ? "on" : ""}" data-action="meals-view" data-view="week">📅 Meal plan</button><button class="${this.ui.mealsView === "recipes" ? "on" : ""}" data-action="meals-view" data-view="recipes">📖 Recipes</button></div>` : "";
    if (this.mealieOn && this.ui.mealsView === "recipes") return `<div class="toolbar"><div class="nav"><h1>Recipes</h1></div>${toggle}</div>${this.renderRecipes()}`;
    this._loadMealEvents();
    this._loadMealie();
    const [s] = [this.weekStart(this.ui.anchor)];
    const days = [...Array(7)].map((_, i) => addDays(s, i));
    if (this.isPhone) return this.renderMealsPhone(days, toggle);
    return `<div class="toolbar"><div class="nav"><button class="icon" data-action="prev">‹</button><button data-action="today">This week</button><button class="icon" data-action="next">›</button><button class="icon" data-action="jump" title="Go to a date" aria-label="Go to a date">📅</button>
      <h1>Meals · ${s.toLocaleDateString([], { month: "short", day: "numeric", ...(s.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}) })}</h1></div>
      ${toggle}</div>
      ${this.ui.mealieError ? `<p class="hint">⚠️ Mealie: ${esc(this.ui.mealieError)}</p>` : ""}
      <div class="meals">
        <div class="mrow head"><div></div>${days.map((d) => `<div class="${sameDay(d, new Date()) ? "today" : ""}">${d.toLocaleDateString([], { weekday: "short" })} <b>${d.getDate()}</b></div>`).join("")}</div>
        ${MEAL_SLOTS.map(([slot, label, icon]) => `<div class="mrow">
          <div class="slot">${icon}<span>${label}</span></div>
          ${days.map((d) => {
            const t = this.mealieOn ? "" : this.data.meals?.[ymd(d)]?.[slot];
            const synced = this.syncedMeals(d, slot);
            const mm = this.mealieOn ? this.mealieFor(ymd(d), slot) : [];
            const has = t || synced.length || mm.length;
            const img = mm.find((m) => m.recipe?.image)?.recipe.image;
            return `<button class="meal ${has ? "" : "emptymeal"} ${img ? "withimg" : ""} ${sameDay(d, new Date()) ? "today" : ""}" data-action="edit-meal" data-date="${ymd(d)}" data-slot="${slot}" >
              ${img ? `<img class="mbg" src="${esc(img)}" alt="" onerror="this.parentNode.classList.remove('withimg');this.remove()">` : ""}
              ${mm.map((m) => `<span class="mname">${esc(this.mealieName(m))}${m.servings ? `<small class="mserv"> · 🍽 ${Math.round(m.servings * 10) / 10}</small>` : ""}</span>`).join("")}
              ${synced.map((e) => `<span class="synced">${esc(this.mealTitle(e))}</span>`).join("")}${t ? `<span>${esc(t)}</span>` : ""}${has ? "" : "+"}</button>`;
          }).join("")}
        </div>`).join("")}
      </div>`;
  }

  // Phone: one card per day with its meals listed, instead of the 7-column grid.
  renderMealsPhone(days, toggle) {
    const s = days[0];
    return `<div class="toolbar"><div class="nav"><button class="icon" data-action="prev">‹</button><button data-action="today">This week</button><button class="icon" data-action="next">›</button><button class="icon" data-action="jump" title="Go to a date" aria-label="Go to a date">📅</button>
      <h1>${s.toLocaleDateString([], { month: "short", day: "numeric", ...(s.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}) })}</h1></div>${toggle}</div>
      ${this.ui.mealieError ? `<p class="hint">⚠️ Mealie: ${esc(this.ui.mealieError)}</p>` : ""}
      <div class="pmeals">${days.map((d) => `<section class="pmday ${sameDay(d, new Date()) ? "today" : ""}">
        <h3>${d.toLocaleDateString([], { weekday: "long" })} <small>${d.toLocaleDateString([], { month: "short", day: "numeric" })}</small></h3>
        ${MEAL_SLOTS.map(([slot, label, icon]) => {
          const t = this.mealieOn ? "" : this.data.meals?.[ymd(d)]?.[slot];
          const synced = this.syncedMeals(d, slot);
          const mm = this.mealieOn ? this.mealieFor(ymd(d), slot) : [];
          const img = mm.find((m) => m.recipe?.image)?.recipe.image;
          const names = [...mm.map((m) => esc(this.mealieName(m)) + (m.servings ? ` (🍽 ${Math.round(m.servings * 10) / 10})` : "")), ...synced.map((e) => esc(this.mealTitle(e))), ...(t ? [esc(t)] : [])];
          return `<button class="pmslot ${names.length ? "" : "pmempty"}" data-action="edit-meal" data-date="${ymd(d)}" data-slot="${slot}">
            <span class="pmicon">${img ? `<img src="${esc(img)}" alt="" onerror="this.replaceWith('${icon}')">` : icon}</span>
            <span class="pmtext"><small>${label}</small>${names.length ? `<b>${names.join(" · ")}</b>` : `<b class="add">+ Add</b>`}</span></button>`;
        }).join("")}
      </section>`).join("")}</div>`;
  }

  renderMealieSettings() {
    const m = this.mealie || { entries: [] };
    const todos = Object.keys(this._hass.states).filter((e) => e.startsWith("todo.") && !this._ownTodo(e)).sort();
    const linked = new Set(this.data.linked_todos || []);
    return `<section class="card">
      <h2>Mealie</h2>
      ${m.entries.length ? `
        <p class="hint">✅ Connected. The Meals tab reads and writes your Mealie meal plan: tap a meal slot to search recipes, pick a random one, or add a note.</p>
        <label class="inline">Link for phones (QR codes) <input placeholder="Optional, e.g. https://mealie.example.com" value="${esc(this.settings.mealie_phone_url || "")}" data-change="mealie-phone-url"></label>
        <p class="hint">The recipe QR code in cook mode uses the Mealie address Home Assistant uses. If your phone reaches Mealie by a different address, enter it here.</p>
        ${m.entries.length > 1 ? `<label class="inline">Mealie server <select data-change="mealie-entry">${m.entries.map((e) => `<option value="${e.entry_id}" ${e.entry_id === m.selected ? "selected" : ""}>${esc(e.title)}</option>`).join("")}</select></label>` : ""}`
        : `<p class="hint">Not connected. An admin adds it once: Home Assistant → Settings → Devices &amp; Services → Add Integration → <b>Mealie</b> (needs your Mealie URL and an API token from Mealie → User profile → API Tokens). Then reload this page.</p>`}
      <div class="label">Shopping &amp; to-do lists to show in the Lists tab</div>
      <div class="checklist">${todos.map((e) => `<label class="check"><input type="checkbox" data-change="linked-todo" data-entity="${e}" ${linked.has(e) ? "checked" : ""}> ${esc(this.entityName(e))}</label>`).join("") || `<p class="hint">No to-do lists in Home Assistant.</p>`}</div>
    </section>`;
  }
}
