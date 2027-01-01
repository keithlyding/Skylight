/* Skylight panel: photos and screensaver (methods mixed into SkylightPanel). */

import { parseYmd, esc } from "./helpers.js?v=1.81.2";
import { diag } from "./diag.js?v=1.81.2";

export class PhotosView {

  async uploadPhotos(el) {
    const input = this.shadowRoot.getElementById("photo-input");
    const files = [...(input?.files || [])];
    if (!files.length) { input?.click(); return; }
    el.disabled = true;
    let ok = 0;
    for (const f of files) {
      const fd = new FormData(); fd.append("file", f, f.name);
      try {
        const res = this._hass.fetchWithAuth
          ? await this._hass.fetchWithAuth("/api/skylight/photo", { method: "POST", body: fd })
          : await fetch("/api/skylight/photo", { method: "POST", body: fd, headers: { Authorization: `Bearer ${this._hass.auth.data.access_token}` } });
        if (!res.ok) throw new Error((await res.json()).message || res.statusText);
        ok++;
      } catch (e) { this._toast(`${f.name}: ${e.message}`); }
    }
    input.value = ""; el.disabled = false;
    if (ok) this._toast(`Uploaded ${ok} photo${ok > 1 ? "s" : ""}`);
  }

  _checkIdle() {
    // On a wall display, drift back to "now" after 3 minutes without touches.
    if (this.cook) { this._cookIdleCheck(); return; } // cooking: keep the recipe on screen (but not forever, see meals.js)
    if (!this.ui.dialog && Date.now() - this._lastActivity > 180000 && Date.now() - (this._lastSnap || 0) > 180000) {
      this._lastSnap = Date.now();
      this._scrollGridHome();
    }
    const mins = Number(this.settings.screensaver_minutes || 0);
    if (!mins || this.ui.saver || this.popupHoldsScreen || !this._hasPhotoSource()) return;
    if (Date.now() - this._lastActivity <= mins * 60000) return;
    // An editor or a pick list left open by a tap and forgotten must not keep the screen lit all night.
    if (this.ui.dialog) { diag("idle", `closing ${this.ui.dialog.type} dialog`); this.closeDialog(); }
    if (this.$pick?.firstChild) this.$pick.innerHTML = "";
    this.startSaver();
  }
  _hasPhotoSource() {
    const im = this.data?.immich || {};
    return !!(this.data?.photos?.length || (im.url && im.has_key && (im.albums?.length || im.favorites)));
  }
  async _photoUrls() {
    // Signed Immich URLs expire after 24h; refresh the list hourly.
    if (this._urlCache && Date.now() - this._urlCache.at < 3600000 && this._urlCache.n === (this.data.photos || []).length) return this._urlCache.urls;
    const res = await this._hass.callWS({ type: "skylight/photos/urls" });
    if (res.error) console.warn("Skylight: Immich", res.error);
    const items = res.items || res.urls.map((url) => ({ url })); // server not restarted yet: no captions
    this._urlCache = { at: Date.now(), urls: items, n: (this.data.photos || []).length, error: res.error };
    return items;
  }
  // A reminder or weather alert waiting for OK counts as someone needing the screen: no screensaver over it,
  // except during the family's night hours (nobody is coming to tap OK; it's still there in the morning).
  get popupShowing() { return !!(this.ui.reminderPop?.length || this.ui.alertPop?.length); }
  get popupHoldsScreen() { return this.popupShowing && !this._night; }
  async startSaver() {
    if (this.ui.saver || this.popupHoldsScreen) return;
    this.relock();
    this.ui.saver = true; // guard against double start while loading
    this._placeRadar?.(); // the radar map isn't kept running under the screensaver
    clearTimeout(this._saverLeftTimer); this._saverLeft = false; this.$saver.style.visibility = ""; this.$saver.style.pointerEvents = "";
    this._syncKbButton(); // (no keyboard button over the screensaver)
    let photos = [];
    try { photos = await this._photoUrls(); } catch (e) { console.warn(e); }
    if (!photos.length) {
      this.ui.saver = false;
      this._toast(this._urlCache?.error || "Add photos in the Photos tab first");
      return;
    }
    this._slideOrder = [...photos].sort(() => Math.random() - 0.5);
    this._slideIdx = 0;
    this.$saver.innerHTML = `<div class="saver" data-action="stop-saver">
      <img class="bg" id="sv-bg"><img id="sv-a" class="show"><img id="sv-b">
      <div class="saver-clock"><div id="sv-time"></div><div id="sv-date"></div><div id="sv-ny" class="sv-ny" hidden></div></div>
      <div class="saver-cap" id="sv-cap"></div>${this.renderSaverVerse()}</div>`;
    this._nextSlide(); this._tickClock();
    clearInterval(this._slideTimer);
    this._slideTimer = setInterval(() => this._nextSlide(), Math.max(5, Number(this.settings.photo_seconds || 15)) * 1000);
  }
  // keepLayer: the touch that clears it is still on the glass. The layer is only hidden (and lets touches
  // through) until that finger lifts; pulling it out from under a finger mid-touch is suspected of leaving the
  // kiosk browser making no more clicks (11 Dec 2026).
  stopSaver(keepLayer = false) {
    this.ui.saver = false; clearInterval(this._slideTimer); this._lastActivity = Date.now();
    this._placeRadarSoon?.();
    if (keepLayer) {
      this.$saver.style.visibility = "hidden"; this.$saver.style.pointerEvents = "none"; this._saverLeft = true;
      clearTimeout(this._saverLeftTimer); this._saverLeftTimer = setTimeout(() => this._clearSaverLayer(), 3000); // (a lift never seen)
    } else this._clearSaverLayer();
    this._syncKbButton();
  }
  _clearSaverLayer() {
    clearTimeout(this._saverLeftTimer);
    this._saverLeft = false;
    if (this.ui.saver) return; // started again meanwhile
    this.$saver.innerHTML = ""; this.$saver.style.visibility = ""; this.$saver.style.pointerEvents = "";
  }
  _nextSlide() {
    const a = this.shadowRoot.getElementById("sv-a"), b = this.shadowRoot.getElementById("sv-b"), bg = this.shadowRoot.getElementById("sv-bg");
    if (!a) return;
    const [front, back] = a.classList.contains("show") ? [a, b] : [b, a];
    const item = this._slideOrder[this._slideIdx++ % this._slideOrder.length];
    const src = item.url;
    back.onload = () => {
      back.classList.add("show"); front.classList.remove("show"); bg.src = src;
      const cap = this.shadowRoot.getElementById("sv-cap");
      if (cap) cap.innerHTML = this.settings.photo_captions === false ? "" : this._photoCaption(item);
      this._saverShuffle();
    };
    back.src = src;
  }

  // Burn-in guard: the clock, caption and verse never sit on the same pixels for long. Every photo they
  // move between four arrangements (verse top or bottom; clock and caption swap corners) and get a small
  // random nudge, so no text stays put for more than one photo. Phones keep their fixed safe-area layout.
  _saverShuffle() {
    const saver = this.shadowRoot.querySelector(".saver");
    if (!saver || this.isPhone) return;
    const n = this._slideIdx % 4;
    saver.classList.remove("lay-0", "lay-1", "lay-2", "lay-3"); saver.classList.add(`lay-${n}`);
    const nudge = () => `${Math.round(Math.random() * 48 - 24)}px`;
    saver.style.setProperty("--sx", nudge()); saver.style.setProperty("--sy", nudge());
  }

  // How people's names show on photos: "first" (the default), "full" or "off" (false from the old on/off switch).
  _peopleMode() {
    const v = this.settings.photo_people;
    return v === false || v === "off" ? "off" : v === "full" ? "full" : "first";
  }
  // "June 14, 2024 · Estes Park, Colorado" (either part may be missing).
  _photoCaption(item) {
    const parts = [];
    if (item.taken && /^\d{4}-\d{2}-\d{2}$/.test(item.taken)) {
      const d = parseYmd(item.taken);
      parts.push(`<span>📅 ${esc(d.toLocaleDateString([], { month: "long", day: "numeric", year: "numeric" }))}</span>`);
    }
    if (item.place) parts.push(`<span>📍 ${esc(item.place)}</span>`);
    // People Immich recognized and named (Setup > Photos > Names of who's in the photo): first names, full
    // names or none. Two people with the same first name keep their full names, so it's clear who's who.
    const mode = this._peopleMode();
    if (mode !== "off" && item.people?.length) {
      const first = (n) => String(n).trim().split(/\s+/)[0];
      const counts = {};
      for (const n of item.people) counts[first(n)] = (counts[first(n)] || 0) + 1;
      const shown = mode === "full" ? item.people : item.people.map((n) => (counts[first(n)] > 1 ? n : first(n)));
      const names = shown.length > 4 ? `${shown.slice(0, 4).join(", ")} +${shown.length - 4}` : shown.join(", ");
      parts.push(`<span>👥 ${esc(names)}</span>`);
    }
    return parts.join("");
  }

  renderPhotos() {
    const photos = this.data.photos || [];
    // Uploaded photos need login: use the signed URLs the server hands out.
    const signed = {};
    for (const i of this._urlCache?.urls || []) if (i.name) signed[i.name] = i.url;
    const stale = !this._urlCache || Date.now() - this._urlCache.at > 3600000; // signed links last 24 h; refresh hourly
    if ((stale || photos.some((p) => !signed[p])) && photos.length && !this._photoUrlsLoading && Date.now() - (this._photoUrlsTried || 0) > 60000) {
      this._photoUrlsLoading = true; this._photoUrlsTried = Date.now(); // at most one try a minute (no loop if it fails)
      this._urlCache = null;
      this._photoUrls().catch(() => {}).finally(() => { this._photoUrlsLoading = false; if (this.ui.tab === "settings") this.render(); });
    }
    const uploads = this.settings.allow_uploads !== false;
    return `<div class="toolbar"><div class="nav"><h2>Photos</h2></div>
      <div>${uploads ? `<input type="file" id="photo-input" accept="image/*" multiple hidden data-change="upload-photos">
        <button data-action="upload-photos">⬆ Upload</button>` : ""}
        <button class="primary" data-action="start-saver" ${this._hasPhotoSource() ? "" : "disabled"}>▶ Slideshow</button></div></div>
      ${this.data.immich?.url && this.data.immich?.has_key ? `<p class="hint">📷 Also showing ${[
        this.data.immich.albums?.length ? `${this.data.immich.albums.length} Immich album${this.data.immich.albums.length > 1 ? "s" : ""}` : "",
        this.data.immich.favorites ? "Immich favorites" : "",
      ].filter(Boolean).join(" + ") || "no Immich albums yet"}. Change under Photos from Immich below.</p>` : ""}
      ${photos.length ? `<div class="pgrid">${photos.map((p) => `<div class="ph">${signed[p] ? `<img loading="lazy" src="${esc(signed[p])}">` : ""}<button class="x" data-action="delete-photo" data-name="${esc(p)}">✕</button></div>`).join("")}</div>`
        : this._hasPhotoSource() ? "" : `<p class="hint">No photos yet. ${uploads ? "Upload photos from this tablet or your phone (open the " + this.appName + " panel in the Home Assistant app)." : "Photo uploads are turned off (Display → Allow photo uploads)."} They play as a screensaver when nobody is using the display. Or connect Immich below.</p>`}`;
  }

  renderImmichSettings() {
    const im = this.data.immich || {};
    const draft = this.ui.immichDraft || {};
    if (!this.ui.immichAlbums && im.url && im.has_key && !this._immichTried) {
      this._immichTried = true;
      this._hass.callWS({ type: "skylight/immich/albums" })
        .then((a) => { this.ui.immichAlbums = a; if (this.ui.tab === "settings") this.render(); })
        .catch((e) => { this.ui.immichError = e.message; if (this.ui.tab === "settings") this.render(); });
    }
    const albums = this.ui.immichAlbums || [];
    const chosen = new Set(im.albums || []);
    return `<section class="card">
      <h2>Photos from Immich</h2>
      <label>Immich server URL<input id="im-url" value="${esc(draft.url ?? im.url ?? "")}" placeholder="http://192.168.1.20:2283"></label>
      <label>API key<input id="im-key" type="password" autocomplete="off" value="${esc(draft.key ?? "")}" placeholder="${im.has_key ? "•••••• saved (leave blank to keep)" : "Immich → Account Settings → API Keys"}"></label>
      <div class="actions" style="margin-top:4px"><button data-action="immich-load">Load albums</button></div>
      ${this.ui.immichError && !albums.length ? `<p class="hint">⚠️ ${esc(this.ui.immichError)}</p>` : ""}
      ${albums.length ? `<div class="label">Albums to show</div><div class="checklist">${albums.map((a) => `<label class="check"><input type="checkbox" class="im-album" value="${esc(a.id)}" ${chosen.has(a.id) ? "checked" : ""}> ${esc(a.name)} <small class="hint">${a.count} items</small></label>`).join("")}</div>` : ""}
      <label class="check"><input type="checkbox" id="im-fav" ${im.favorites ? "checked" : ""}> Include my Immich favorites</label>
      <div class="actions"><span class="spacer"></span><button class="primary" data-action="immich-save">Save Immich settings</button></div>
    </section>`;
  }
}
