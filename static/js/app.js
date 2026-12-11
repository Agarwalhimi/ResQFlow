/* =========================================================
   ResQFlow - main JavaScript
   Traffic-aware route planning and signal optimization

   Sections
     1. Helpers & state
     2. Map
     3. Traffic signals (live colours, countdown, info card)
     4. Road problem reports
     5. Routes: draw, cards, compare, details
     6. Location search
     7. Accounts, history, settings
     8. Navigation & start-up
   ========================================================= */

(function () {
  "use strict";

  /* =======================================================
     1. HELPERS & STATE
     ======================================================= */

  const $ = (id) => document.getElementById(id);

  const DEFAULT_CENTER = [30.3165, 78.0322];   // Dehradun
  const SETTINGS_KEY = "resqflow.settings.v2";
  const MIN_SIGNAL_ZOOM = 13;

  const state = {
    map: null,
    street: null,
    satellite: null,
    isSatellite: false,

    // layer groups
    gRoutes: null, gTraffic: null, gMarkers: null,
    gRouteSignals: null, gAreaSignals: null, gIncidents: null, gUser: null,

    settings: { mode: "normal", traffic: true, signals: true, panel: true, reports: true },
    routeVisible: true,

    start: null, end: null,          // {lat, lng, name}
    pickTarget: null,                // "start" | "end" | "report"
    data: null,                      // last /api/route response
    selected: 0,
    sort: "best",
    order: [],

    routeSignals: new Map(),         // id -> {data, marker, pred, routeIndex}
    areaSignals: new Map(),
    openSignalId: null,
    areaBox: null,
    areaTimer: null,
    incidentTimer: null,
    incidentMarkers: new Map(),

    clockOffset: 0,                  // server time - browser time, in ms
    user: null,
    authMode: "login",
    afterAuth: null,
    report: { type: "accident", lat: null, lng: null, label: "Map centre" },
    suggestTimers: {},
    suggestions: { start: [], end: [], map: [] },
    suggestIndex: { start: -1, end: -1, map: -1 },
    busy: false,
  };

  const esc = (v) => (v === null || v === undefined ? "" : String(v).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])));

  /* seconds -> "45 sec", "12 min", "1 h 05 min" */
  function fmtDur(seconds) {
    seconds = Math.max(0, Number(seconds) || 0);
    if (seconds < 60) return Math.max(0, Math.round(seconds)) + " sec";
    const mins = Math.round(seconds / 60);
    if (mins < 60) return mins + " min";
    return Math.floor(mins / 60) + " h " + String(mins % 60).padStart(2, "0") + " min";
  }

  function fmtDist(m) {
    m = Number(m) || 0;
    return m >= 1000 ? (m / 1000).toFixed(1) + " km" : Math.max(10, Math.round(m)) + " m";
  }

  const pad2 = (n) => String(n).padStart(2, "0");

  function fmtClock(epochSec, withSeconds) {
    const d = new Date(epochSec * 1000);
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + (withSeconds ? ":" + pad2(d.getSeconds()) : "");
  }

  function timeAgo(iso) {
    const t = Date.parse(iso);
    if (!t) return "";
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 90) return "just now";
    if (s < 3600) return Math.round(s / 60) + " min ago";
    if (s < 86400) return Math.round(s / 3600) + " h ago";
    return Math.round(s / 86400) + " d ago";
  }

  /* Time as the server sees it. Signal colours are a function of the
     clock, so the browser and server must agree on what "now" is. */
  const nowSec = () => (Date.now() + state.clockOffset) / 1000;

  async function api(path, options) {
    options = options || {};
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeout || 30000);
    const init = {
      method: options.method || "GET",
      headers: {},
      credentials: "same-origin",
      signal: controller.signal,
    };
    if (options.body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    let response;
    try {
      response = await fetch(path, init);
    } catch (err) {
      clearTimeout(timer);
      const e = new Error(err.name === "AbortError"
        ? "The request took too long. Check your connection and try again."
        : "Could not reach the ResQFlow server. Is it running?");
      e.network = true;
      throw e;
    }
    clearTimeout(timer);
    let data = {};
    try { data = await response.json(); } catch (_) { /* non-JSON error page */ }
    if (data && data.server_time) state.clockOffset = data.server_time * 1000 - Date.now();
    if (!response.ok || data.ok === false) {
      const e = new Error(data.error || "Request failed (" + response.status + ").");
      e.status = response.status;
      e.data = data;
      throw e;
    }
    return data;
  }

  /* messages ------------------------------------------------ */

  function showMessage(text, isError) {
    const box = $("message");
    if (!text) { box.classList.add("hidden"); box.classList.remove("error"); box.textContent = ""; return; }
    box.textContent = text;
    box.classList.toggle("error", !!isError);
    box.classList.remove("hidden");
  }

  let toastTimer;
  function toast(text, kind) {
    const el = $("toast");
    el.textContent = text;
    el.className = "toast" + (kind ? " " + kind : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3600);
  }

  function setModalMessage(id, text, isError) {
    const box = $(id);
    if (!text) { box.classList.add("hidden"); return; }
    box.textContent = text;
    box.classList.toggle("error", !!isError);
    box.classList.remove("hidden");
  }

  function openModal(id) { $(id).classList.remove("hidden"); }
  function closeModal(id) { $(id).classList.add("hidden"); }

  /* =======================================================
     2. MAP
     ======================================================= */

  function divIcon(html, size, className) {
    return L.divIcon({
      className: className || "",
      html: html,
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2],
    });
  }

  function initMap() {
    const map = L.map("map", { zoomControl: false, preferCanvas: true, attributionControl: true });
    state.map = map;
    window.map = map;               // used by the landing-page script

    let view = { center: DEFAULT_CENTER, zoom: 12 };
    try {
      const saved = JSON.parse(localStorage.getItem("resqflow.view") || "null");
      if (saved && Array.isArray(saved.center) && saved.zoom) view = saved;
    } catch (_) { /* ignore */ }
    map.setView(view.center, view.zoom);

    state.street = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
      { maxZoom: 19, attribution: "&copy; OpenStreetMap contributors" }).addTo(map);
    state.satellite = L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      { maxZoom: 19, attribution: "Tiles &copy; Esri" });

    state.gRoutes = L.layerGroup().addTo(map);
    state.gTraffic = L.layerGroup().addTo(map);
    state.gIncidents = L.layerGroup().addTo(map);
    state.gAreaSignals = L.layerGroup().addTo(map);
    state.gRouteSignals = L.layerGroup().addTo(map);
    state.gMarkers = L.layerGroup().addTo(map);
    state.gUser = L.layerGroup().addTo(map);

    map.on("click", onMapClick);
    map.on("moveend", () => {
      try {
        const c = map.getCenter();
        localStorage.setItem("resqflow.view", JSON.stringify({ center: [c.lat, c.lng], zoom: map.getZoom() }));
      } catch (_) { /* ignore */ }
      scheduleAreaSignals();
      scheduleIncidents();
    });
  }

  function onMapClick(event) {
    if (!state.pickTarget) return;
    const target = state.pickTarget;
    state.pickTarget = null;
    state.map.getContainer().style.cursor = "";
    const { lat, lng } = event.latlng;

    if (target === "report") {
      state.report.lat = lat; state.report.lng = lng;
      state.report.label = lat.toFixed(5) + ", " + lng.toFixed(5);
      updateReportLocation();
      openModal("reportModal");
      return;
    }
    showMessage("Reading " + (target === "start" ? "starting point" : "destination") + "…");
    api("/api/reverse-geocode?lat=" + lat + "&lng=" + lng)
      .then((d) => { setLocation(target, { lat, lng, name: d.place.name }); showMessage(""); })
      .catch(() => { setLocation(target, { lat, lng, name: lat.toFixed(5) + ", " + lng.toFixed(5) }); showMessage(""); });
  }

  function startPicking(target, hint) {
    state.pickTarget = target;
    state.map.getContainer().style.cursor = "crosshair";
    toast(hint || "Click the map to choose the " + (target === "start" ? "starting point" : "destination") + ".");
    if (window.innerWidth <= 800) {
      $("searchPanel").classList.add("hidden");
      $("reopenPanel").classList.remove("hidden");
    }
  }

  function cancelPicking() {
    if (!state.pickTarget) return;
    state.pickTarget = null;
    state.map.getContainer().style.cursor = "";
  }

  function toggleSatellite() {
    state.isSatellite = !state.isSatellite;
    const map = state.map;
    if (state.isSatellite) { map.removeLayer(state.street); state.satellite.addTo(map); }
    else { map.removeLayer(state.satellite); state.street.addTo(map); }
    const card = $("satelliteToggle");
    card.classList.toggle("active", state.isSatellite);
    card.setAttribute("aria-pressed", String(state.isSatellite));
    card.querySelector("strong").textContent = state.isSatellite ? "Map" : "Satellite";
    card.querySelector(".map-style-copy span").textContent = state.isSatellite ? "Street view" : "Map view";
  }

  function locateUser(onFound, silent) {
    if (!navigator.geolocation) { toast("Your browser does not support location.", "error"); return; }
    if (!silent) toast("Finding your location…");
    navigator.geolocation.getCurrentPosition((pos) => {
      onFound({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy });
    }, (err) => {
      const text = err.code === 1
        ? "Location permission was denied. Allow it in your browser to use this feature."
        : "Could not get your location. Try picking a point on the map instead.";
      toast(text, "error");
    }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 });
  }

  function showUserMarker(lat, lng) {
    state.gUser.clearLayers();
    L.marker([lat, lng], { icon: divIcon('<div class="user-marker"></div>', 24), zIndexOffset: 600 })
      .bindTooltip("You are here", { direction: "top", offset: [0, -9] })
      .addTo(state.gUser);
  }

  /* =======================================================
     3. TRAFFIC SIGNALS
     ======================================================= */

  /* Same formula as resqflow/signals.py: the colour is a pure function of
     the clock, so we can tick every second without asking the server. */
  function phaseAt(p, t) {
    const pos = (((t + p.offset) % p.cycle) + p.cycle) % p.cycle;
    let st, left;
    if (pos < p.green) { st = "GREEN"; left = p.green - pos; }
    else if (pos < p.green + p.yellow) { st = "YELLOW"; left = p.green + p.yellow - pos; }
    else { st = "RED"; left = p.cycle - pos; }
    const next = { GREEN: "YELLOW", YELLOW: "RED", RED: "GREEN" }[st];
    return { state: st, left: left, next: next, changesAt: t + left, pos: pos };
  }

  function upcoming(p, t, count) {
    const dur = { GREEN: p.green, YELLOW: p.yellow, RED: p.red };
    const first = phaseAt(p, t);
    const out = [{ state: first.state, from: t, to: first.changesAt }];
    let st = first.next, at = first.changesAt;
    while (out.length < count) {
      out.push({ state: st, from: at, to: at + dur[st] });
      at += dur[st];
      st = { GREEN: "YELLOW", YELLOW: "RED", RED: "GREEN" }[st];
    }
    return out;
  }

  const STATE_TEXT = {
    GREEN: "GREEN · go",
    YELLOW: "YELLOW · get ready to stop",
    RED: "RED · stop",
  };

  function signalIcon(st, onRoute) {
    return divIcon('<div class="sig-icon ' + st.toLowerCase() + (onRoute ? " on-route" : "") + '"><i></i></div>',
      onRoute ? 26 : 20, "sig-wrap");
  }

  function signalLabel(sig) {
    return sig.name && !/^Junction \d+$/.test(sig.name) ? sig.name : "Traffic signal " + sig.id.slice(1, 5);
  }

  function makeSignalMarker(entry, onRoute) {
    const sig = entry.data;
    const ph = phaseAt(sig.profile, nowSec());
    entry.lastState = ph.state;
    const marker = L.marker([sig.lat, sig.lng], {
      icon: signalIcon(ph.state, onRoute),
      zIndexOffset: onRoute ? 900 : 500,
      keyboard: true,
      title: signalLabel(sig),
    });
    marker.bindTooltip(() => {
      const p = phaseAt(sig.profile, nowSec());
      return signalLabel(sig) + " · " + p.state + " · " + Math.ceil(p.left) + " s";
    }, { direction: "top", offset: [0, -10] });
    marker.on("click", (e) => {
      if (e && e.originalEvent && e.originalEvent.stopPropagation) e.originalEvent.stopPropagation();
      openSignalCard(sig.id);
    });
    entry.marker = marker;
    entry.onRoute = onRoute;
    return marker;
  }

  /* signals along the selected route (large markers) */
  function drawRouteSignals() {
    state.gRouteSignals.clearLayers();
    state.routeSignals.clear();
    if (!state.data) { updateSignalLayerVisibility(); return; }
    const route = state.data.routes[state.selected];
    route.signals.forEach((s, i) => {
      const entry = { data: s, pred: s.prediction, order: i + 1, routeIndex: state.selected };
      state.routeSignals.set(s.id, entry);
      state.gRouteSignals.addLayer(makeSignalMarker(entry, true));
    });
    // an area marker for the same signal would be a duplicate
    state.routeSignals.forEach((_, id) => {
      const dup = state.areaSignals.get(id);
      if (dup) { state.gAreaSignals.removeLayer(dup.marker); state.areaSignals.delete(id); }
    });
    updateSignalLayerVisibility();
  }

  function updateSignalLayerVisibility() {
    const on = state.settings.signals;
    [state.gRouteSignals, state.gAreaSignals].forEach((g) => {
      if (on && !state.map.hasLayer(g)) g.addTo(state.map);
      if (!on && state.map.hasLayer(g)) state.map.removeLayer(g);
    });
    $("signalsToggle").classList.toggle("active", on);
    if (!on) closeSignalCard();
  }

  /* signals in the current map view (small markers) */
  function scheduleAreaSignals() {
    clearTimeout(state.areaTimer);
    state.areaTimer = setTimeout(loadAreaSignals, 450);
  }

  async function loadAreaSignals() {
    if (!state.settings.signals || !state.map) return;
    const map = state.map;
    if (map.getZoom() < MIN_SIGNAL_ZOOM) {
      state.gAreaSignals.clearLayers();
      state.areaSignals.clear();
      state.areaBox = null;
      return;
    }
    const b = map.getBounds();
    const box = { s: b.getSouth(), w: b.getWest(), n: b.getNorth(), e: b.getEast(), z: map.getZoom() };
    const prev = state.areaBox;
    if (prev && box.s >= prev.s && box.w >= prev.w && box.n <= prev.n && box.e <= prev.e) return;
    try {
      const d = await api("/api/signals?south=" + box.s + "&west=" + box.w + "&north=" + box.n + "&east=" + box.e,
        { timeout: 15000 });
      state.areaBox = box;
      if (state.areaSignals.size > 500) { state.gAreaSignals.clearLayers(); state.areaSignals.clear(); }
      d.signals.forEach((s) => {
        if (state.routeSignals.has(s.id) || state.areaSignals.has(s.id)) return;
        const entry = { data: s };
        state.areaSignals.set(s.id, entry);
        state.gAreaSignals.addLayer(makeSignalMarker(entry, false));
      });
    } catch (_) { /* the layer is optional: stay quiet */ }
  }

  /* --- the info card --------------------------------------- */

  function findSignal(id) { return state.routeSignals.get(id) || state.areaSignals.get(id); }

  function openSignalCard(id) {
    const entry = findSignal(id);
    if (!entry) return;
    state.openSignalId = id;
    const sig = entry.data;
    const p = sig.profile;

    $("signalKicker").textContent = entry.onRoute
      ? "Signal " + entry.order + " on your route"
      : "Traffic signal";
    $("signalName").textContent = signalLabel(sig);

    const sourceText = {
      osm: "OpenStreetMap",
      estimated: "Estimated along route",
      sample: "Sample junction",
    }[sig.source] || "Map data";
    $("signalFacts").innerHTML =
      fact("Full cycle", p.cycle + " s") + fact("Green", p.green + " s") +
      fact("Yellow", p.yellow + " s") + fact("Red", p.red + " s") +
      '<div class="fact wide"><span>Location source</span><b>' + esc(sourceText) + "</b></div>";

    // proportional phase bar
    const bar = $("phaseBar");
    bar.querySelector(".g").style.flexGrow = p.green;
    bar.querySelector(".y").style.flexGrow = p.yellow;
    bar.querySelector(".r").style.flexGrow = p.red;

    $("signalDisclaimer").textContent = sig.source === "osm"
      ? "Signal location is from OpenStreetMap. Timings are simulated by ResQFlow (fixed-time model), not live controller data."
      : "Position and timings are estimated by ResQFlow (fixed-time model), not live controller data.";

    const arrival = $("signalArrival");
    if (entry.pred) {
      const pr = entry.pred;
      const tone = pr.state_on_arrival.toLowerCase();
      const waitText = pr.state_on_arrival === "GREEN"
        ? "no stop needed"
        : "expect to wait ≈ " + fmtDur(pr.wait_s) + (state.data && state.data.mode !== "normal" ? " (with emergency priority)" : "");
      arrival.innerHTML = '<b>If you leave now:</b> you reach this signal at <b>' + fmtClock(pr.arrive_at, true) +
        '</b> on <span class="chip ' + tone + '">' + pr.state_on_arrival + "</span> — " + waitText + ".";
      arrival.classList.remove("hidden");
    } else {
      arrival.classList.add("hidden");
    }

    $("signalCard").classList.remove("hidden");
    renderSignalCard();
  }

  function fact(label, value) { return '<div class="fact"><span>' + label + "</span><b>" + value + "</b></div>"; }

  function closeSignalCard() {
    state.openSignalId = null;
    $("signalCard").classList.add("hidden");
  }

  function renderSignalCard() {
    const entry = state.openSignalId && findSignal(state.openSignalId);
    if (!entry) return;
    const p = entry.data.profile;
    const t = nowSec();
    const ph = phaseAt(p, t);
    const tone = ph.state.toLowerCase();

    $("signalLamp").className = "signal-lamp " + tone;
    const st = $("signalState");
    st.textContent = STATE_TEXT[ph.state];
    st.className = "signal-state " + tone;
    $("signalCountdown").innerHTML =
      "Changes to <b class=\"" + ph.next.toLowerCase() + '">' + ph.next + "</b> in <b>" +
      Math.ceil(ph.left) + " s</b> · at <b>" + fmtClock(ph.changesAt, true) + "</b>";
    $("phaseNeedle").style.left = (ph.pos / p.cycle * 100).toFixed(2) + "%";

    $("signalTimeline").innerHTML = upcoming(p, t, 4).map((seg, i) =>
      '<div class="tl ' + seg.state.toLowerCase() + '"><i></i><span>' +
      (i === 0 ? "Now" : fmtClock(seg.from, true)) + "</span><b>" + seg.state + "</b><small>" +
      (i === 0 ? "until " + fmtClock(seg.to, true) : Math.round(seg.to - seg.from) + " s") + "</small></div>").join("");
  }

  /* --- once per second ---------------------------------------- */

  function tick() {
    const t = nowSec();
    [state.routeSignals, state.areaSignals].forEach((reg) => {
      reg.forEach((entry) => {
        const ph = phaseAt(entry.data.profile, t).state;
        if (ph !== entry.lastState) {
          entry.lastState = ph;
          entry.marker.setIcon(signalIcon(ph, entry.onRoute));
        }
      });
    });
    renderSignalCard();
    renderSignalListLive(t);
  }

  /* --- list inside the route details ------------------------- */

  function renderSignalList() {
    const list = $("signalList");
    const route = state.data && state.data.routes[state.selected];
    if (!route) { list.innerHTML = ""; return; }
    $("signalListCount").textContent = route.signal_count + (route.signal_count === 1 ? " signal" : " signals");

    if (!route.signals.length) {
      list.innerHTML = '<div class="signal-empty">No traffic signals were found on this route.</div>';
    } else {
      list.innerHTML = route.signals.map((s, i) => {
        const pr = s.prediction;
        const arrive = pr
          ? "arrive " + fmtClock(pr.arrive_at, false) + " → <b class=\"" + pr.state_on_arrival.toLowerCase() + '">' +
            pr.state_on_arrival + "</b>" + (pr.wait_s > 0 ? " · wait " + fmtDur(pr.wait_s) : "")
          : "";
        return '<button type="button" class="signal-row" data-signal="' + esc(s.id) + '">' +
          '<i class="sig-dot" data-live-dot="' + esc(s.id) + '"></i>' +
          "<span><b>" + (i + 1) + ". " + esc(signalLabel(s)) + "</b><small>" + fmtDist(s.route_offset_m) +
          " from start · " + arrive + "</small></span>" +
          '<em data-live-text="' + esc(s.id) + '">—</em></button>';
      }).join("");
    }

    const tip = $("signalTip");
    const opt = route.signal_optimization;
    if (route.signals.length && opt) {
      tip.innerHTML = opt.delay_s > 0
        ? "💡 <b>Signal optimisation:</b> leaving about <b>" + opt.delay_s + " s later</b> is predicted to save roughly <b>" +
          fmtDur(opt.saving_s) + "</b> of waiting at these signals."
        : "✓ <b>Signal optimisation:</b> leaving now is already close to the best timing for these signals.";
      tip.classList.remove("hidden");
    } else {
      tip.classList.add("hidden");
    }
    renderSignalListLive(nowSec());
  }

  function renderSignalListLive(t) {
    const list = $("signalList");
    if (!list || !list.children.length) return;
    list.querySelectorAll("[data-live-text]").forEach((el) => {
      const entry = state.routeSignals.get(el.getAttribute("data-live-text"));
      if (!entry) return;
      const ph = phaseAt(entry.data.profile, t);
      el.textContent = ph.state + " " + Math.ceil(ph.left) + "s";
      el.className = ph.state.toLowerCase();
    });
    list.querySelectorAll("[data-live-dot]").forEach((el) => {
      const entry = state.routeSignals.get(el.getAttribute("data-live-dot"));
      if (entry) el.className = "sig-dot " + phaseAt(entry.data.profile, t).state.toLowerCase();
    });
  }

  /* =======================================================
     4. ROAD PROBLEM REPORTS
     ======================================================= */

  const INCIDENT_EMOJI = { accident: "🚗", roadblock: "⛔", waterlogging: "🌊", construction: "🚧" };

  function scheduleIncidents() {
    clearTimeout(state.incidentTimer);
    state.incidentTimer = setTimeout(loadIncidents, 500);
  }

  async function loadIncidents() {
    if (!state.map) return;
    try {
      const b = state.map.getBounds();
      const d = await api("/api/incidents?south=" + (b.getSouth() - 0.05) + "&west=" + (b.getWest() - 0.05) +
        "&north=" + (b.getNorth() + 0.05) + "&east=" + (b.getEast() + 0.05));
      drawIncidents(d.incidents);
    } catch (_) { /* optional layer */ }
  }

  function drawIncidents(list) {
    state.gIncidents.clearLayers();
    state.incidentMarkers.clear();
    list.forEach((inc) => {
      const circle = L.circle([inc.lat, inc.lng], {
        radius: inc.radius_m, color: "#df3f45", weight: 1, fillColor: "#df3f45", fillOpacity: 0.12, interactive: false,
      });
      const marker = L.marker([inc.lat, inc.lng], {
        icon: divIcon('<div class="incident-marker ' + esc(inc.type) + '">' + (INCIDENT_EMOJI[inc.type] || "⚠") + "</div>", 30),
        zIndexOffset: 800,
        title: inc.label,
      });
      marker.bindPopup(incidentPopup(inc), { minWidth: 210 });
      state.gIncidents.addLayer(circle);
      state.gIncidents.addLayer(marker);
      state.incidentMarkers.set(inc.id, marker);
    });
    updateReportsVisibility();
  }

  function incidentPopup(inc) {
    return '<div class="incident-popup"><strong>' + (INCIDENT_EMOJI[inc.type] || "⚠") + " " + esc(inc.title) + "</strong>" +
      "<small>" + esc(inc.label) + " · reported " + esc(timeAgo(inc.created_at)) + " · " + inc.confirmations +
      (inc.confirmations === 1 ? " confirmation" : " confirmations") + "</small>" +
      (inc.description ? "<p>" + esc(inc.description) + "</p>" : "") +
      '<div class="incident-actions"><button type="button" data-incident-confirm="' + inc.id + '">Still there</button>' +
      '<button type="button" data-incident-resolve="' + inc.id + '">Cleared</button></div></div>';
  }

  function updateReportsVisibility() {
    const on = state.settings.reports;
    if (on && !state.map.hasLayer(state.gIncidents)) state.gIncidents.addTo(state.map);
    if (!on && state.map.hasLayer(state.gIncidents)) state.map.removeLayer(state.gIncidents);
    $("reportsToggle").classList.toggle("active", on);
  }

  function requireLogin(message, then) {
    if (state.user) { then(); return; }
    state.afterAuth = then;
    openAuth("login", message);
  }

  function openReport() {
    requireLogin("Sign in to report a road problem.", () => {
      const c = state.map.getCenter();
      if (state.report.lat === null) { state.report.lat = c.lat; state.report.lng = c.lng; }
      $("reportTitle").value = "";
      $("reportDesc").value = "";
      setModalMessage("reportMessage", "");
      updateReportLocation();
      openModal("reportModal");
    });
  }

  function updateReportLocation() {
    $("reportLocationText").textContent = state.report.label;
    document.querySelectorAll("#reportTypes .report-type").forEach((b) =>
      b.classList.toggle("active", b.dataset.type === state.report.type));
  }

  function setReportCentre() {
    const c = state.map.getCenter();
    state.report.lat = c.lat; state.report.lng = c.lng; state.report.label = "Map centre";
    updateReportLocation();
  }

  async function submitReport(event) {
    event.preventDefault();
    const r = state.report;
    if (r.lat === null) { setReportCentre(); }
    const button = $("reportSubmit");
    button.disabled = true;
    try {
      const d = await api("/api/incidents", {
        method: "POST",
        body: { type: r.type, title: $("reportTitle").value, description: $("reportDesc").value, lat: r.lat, lng: r.lng },
      });
      closeModal("reportModal");
      toast(d.merged ? "Added to an existing report nearby — thanks for confirming." : "Report submitted. It now affects route scores.", "ok");
      state.report.lat = null;
      state.map.setView([d.incident.lat, d.incident.lng], Math.max(state.map.getZoom(), 15));
      await loadIncidents();
      if (state.data) findRoutes(null, { refresh: true });   // re-score routes with the new report
    } catch (err) {
      if (err.status === 401) { closeModal("reportModal"); state.user = null; setUser(null); openAuth("login", "Please sign in again."); }
      else setModalMessage("reportMessage", err.message, true);
    } finally {
      button.disabled = false;
    }
  }

  async function incidentAction(kind, id) {
    requireLogin("Sign in to update a report.", async () => {
      try {
        await api("/api/incidents/" + id + "/" + kind, { method: "POST" });
        state.map.closePopup();
        toast(kind === "resolve" ? "Marked as cleared. Thanks!" : "Thanks for confirming.", "ok");
        loadIncidents();
      } catch (err) { toast(err.message, "error"); }
    });
  }

  /* =======================================================
     5. ROUTES
     ======================================================= */

  const TRAFFIC_COLOR = { FREE: "#1aa064", LOW: "#6cbf45", MEDIUM: "#e9a51c", HIGH: "#e35a45", BLOCKED: "#a9242a" };
  const TRAFFIC_TEXT = { FREE: "Free flow", LOW: "Light", MEDIUM: "Moderate", HIGH: "Heavy" };
  const ROUTE_GREEN = "#188b57";
  const ROUTE_BLUE = "#176fe5";

  function routeName(route, index) {
    return route.status === "RECOMMENDED" ? "Recommended route" : "Alternative route " + String.fromCharCode(64 + index);
  }

  function setLocation(target, loc) {
    state[target] = loc;
    $(target + "Input").value = loc.name;
    $(target + "Suggestions").classList.add("hidden");
    previewPoints();
    if (window.innerWidth <= 800 && $("searchPanel").classList.contains("hidden")) showHomeView();
  }

  /* start/end pins while no route is shown yet */
  function previewPoints() {
    if (state.data) return;
    state.gMarkers.clearLayers();
    ["start", "end"].forEach((t) => {
      const p = state[t];
      if (!p) return;
      L.marker([p.lat, p.lng], { icon: divIcon('<div class="' + (t === "start" ? "start" : "end") + '-marker"></div>', 24), zIndexOffset: 700 })
        .bindTooltip(p.name, { direction: "top", offset: [0, -9] }).addTo(state.gMarkers);
    });
    if (state.start && state.end) {
      state.map.fitBounds([[state.start.lat, state.start.lng], [state.end.lat, state.end.lng]], fitPadding());
    } else if (state[state.start ? "start" : "end"]) {
      const p = state.start || state.end;
      state.map.setView([p.lat, p.lng], Math.max(state.map.getZoom(), 13));
    }
  }

  function fitPadding() {
    const desktop = window.innerWidth > 800;
    return desktop
      ? { paddingTopLeft: [500, 100], paddingBottomRight: [130, 60], maxZoom: 16 }
      : { padding: [30, 30], maxZoom: 16 };
  }

  function clearRoute() {
    state.gRoutes.clearLayers();
    state.gTraffic.clearLayers();
    state.gMarkers.clearLayers();
    state.gRouteSignals.clearLayers();
    state.routeSignals.clear();
    state.data = null;
    state.selected = 0;
    closeSignalCard();
    $("routeResults").classList.add("hidden");
    $("detailSheet").classList.add("hidden");
    $("routeCompare").classList.add("hidden");
    $("compareBtn").setAttribute("aria-expanded", "false");
    $("routingSource").textContent = "Ready for a route";
    showMessage("");
  }

  async function findRoutes(event, opts) {
    if (event && event.preventDefault) event.preventDefault();
    opts = opts || {};
    if (state.busy) return;
    const startText = $("startInput").value.trim();
    const endText = $("endInput").value.trim();
    if (!startText || !endText) {
      showMessage(!startText ? "Please choose a starting point." : "Please choose a destination.", true);
      return;
    }
    const mode = $("mode").value;
    const body = {
      mode: mode,
      emergency_type: $("emergencyType").value,
      local_minutes: new Date().getHours() * 60 + new Date().getMinutes(),
    };
    body.start = state.start && state.start.name === startText ? state.start : null;
    body.end = state.end && state.end.name === endText ? state.end : null;
    if (opts.refresh) body.save = false;
    body.start_text = startText;
    body.end_text = endText;

    setBusy(true);
    showMessage("Finding the best routes…");
    try {
      const d = await api("/api/route", { method: "POST", body: body, timeout: 60000 });
      state.start = d.start; state.end = d.end;
      $("startInput").value = d.start.name; $("endInput").value = d.end.name;
      state.data = d;
      const keep = opts.refresh ? Math.min(state.selected, d.routes.length - 1) : 0;
      state.selected = keep;
      renderResults();
      drawRoutes();
      selectRoute(keep, { fit: !opts.refresh });
      showMessage("");
      if (d.routing_source === "offline") {
        showMessage("Live road routing (OSRM) could not be reached, so these are estimated paths. Connect to the internet for real roads.", true);
      }
      loadIncidents();
    } catch (err) {
      showMessage(err.message, true);
    } finally {
      setBusy(false);
    }
  }

  function setBusy(on) {
    state.busy = on;
    $("routeBtn").disabled = on;
    document.querySelector("#routeBtn .button-spinner").classList.toggle("hidden", !on);
    document.querySelector("#routeBtn > span:last-child").textContent = on ? "Searching…" : "Find routes";
  }

  /* --- drawing --------------------------------------------- */

  function toLatLngs(coords) { return coords.map((c) => [c[1], c[0]]); }

  function drawRoutes() {
    state.gRoutes.clearLayers();
    state.gTraffic.clearLayers();
    state.gMarkers.clearLayers();
    const d = state.data;
    if (!d) return;

    d.routes.forEach((r, i) => {
      const line = L.polyline(toLatLngs(r.geometry.coordinates), {
        color: r.status === "RECOMMENDED" ? ROUTE_GREEN : ROUTE_BLUE,
        weight: 6, opacity: 0.35, lineCap: "round", lineJoin: "round",
      });
      line.routeIndex = i;
      line.on("click", () => selectRoute(i));
      state.gRoutes.addLayer(line);

      r.traffic_segments.forEach((seg) => {
        if (seg.coordinates.length < 2) return;
        const tl = L.polyline(toLatLngs(seg.coordinates), {
          color: TRAFFIC_COLOR[seg.level] || ROUTE_BLUE, weight: 5, opacity: 0.4,
          lineCap: "butt", interactive: false,
          dashArray: seg.level === "BLOCKED" ? "2 7" : null,
        });
        tl.routeIndex = i;
        state.gTraffic.addLayer(tl);
      });
    });

    [["start", "start"], ["end", "end"]].forEach(([key, cls]) => {
      const p = d[key];
      L.marker([p.lat, p.lng], { icon: divIcon('<div class="' + cls + '-marker"></div>', 24), zIndexOffset: 700 })
        .bindTooltip(p.name, { direction: "top", offset: [0, -9] }).addTo(state.gMarkers);
    });
    updateTrafficVisibility();
  }

  function updateTrafficVisibility() {
    const on = state.settings.traffic;
    if (on && !state.map.hasLayer(state.gTraffic)) state.gTraffic.addTo(state.map);
    if (!on && state.map.hasLayer(state.gTraffic)) state.map.removeLayer(state.gTraffic);
    $("trafficToggle").classList.toggle("active", on);
    $("trafficCard").classList.toggle("hidden", !on);
  }

  function updateRouteLinesVisibility() {
    const on = state.routeVisible;
    if (on && !state.map.hasLayer(state.gRoutes)) state.gRoutes.addTo(state.map);
    if (!on && state.map.hasLayer(state.gRoutes)) state.map.removeLayer(state.gRoutes);
    $("routeToggle").classList.toggle("active", on);
  }

  function styleSelected() {
    state.gRoutes.eachLayer((l) => {
      const sel = l.routeIndex === state.selected;
      l.setStyle({ weight: sel ? 9 : 6, opacity: sel ? 0.9 : 0.28 });
      if (sel && l.bringToFront) l.bringToFront();
    });
    state.gTraffic.eachLayer((l) => {
      const sel = l.routeIndex === state.selected;
      l.setStyle({ weight: sel ? 6 : 4, opacity: sel ? 0.95 : 0.3 });
      if (sel && l.bringToFront) l.bringToFront();
    });
  }

  /* --- cards ------------------------------------------------ */

  const SORTS = [
    ["best", "Best", (a, b) => a.score - b.score],
    ["fastest", "Fastest", (a, b) => a.estimated_duration_s - b.estimated_duration_s],
    ["shortest", "Shortest", (a, b) => a.distance_km - b.distance_km],
    ["signals", "Fewest signals", (a, b) => a.signal_count - b.signal_count || a.score - b.score],
  ];

  function sortedIndexes() {
    const sorter = SORTS.find((s) => s[0] === state.sort)[2];
    return state.data.routes.map((r, i) => i).sort((a, b) => sorter(state.data.routes[a], state.data.routes[b]));
  }

  function renderResults() {
    const d = state.data;
    const count = d.routes.length;
    $("resultsTitle").textContent = count + (count === 1 ? " route found" : " routes found");
    $("resultsSubtitle").textContent = capital(d.mode) + " mode" + (d.mode !== "normal" ? " · " + d.emergency_type : "") +
      " · traffic model for " + pad2(Math.floor(d.model.local_minutes / 60)) + ":" + pad2(d.model.local_minutes % 60);
    $("routingSource").textContent = d.routing_source === "osrm"
      ? "OSRM road routing · estimated traffic"
      : "Estimated paths (offline) · estimated traffic";
    $("routeResults").classList.remove("hidden");
    renderCards();
    renderCompare();
  }

  const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  function renderCards() {
    const d = state.data;
    $("routeCards").innerHTML = sortedIndexes().map((i) => {
      const r = d.routes[i];
      const rec = r.status === "RECOMMENDED";
      const issues = r.incidents.length;
      return '<article class="route-card' + (rec ? " recommended" : "") + (i === state.selected ? " selected" : "") +
        '" data-route="' + i + '">' +
        '<div class="route-top"><div class="route-title">' + routeName(r, i) + "</div>" +
        '<span class="route-badge ' + (r.blocked ? "red" : rec ? "green" : "blue") + '">' +
        (r.blocked ? "BLOCKED" : rec ? "BEST" : "OPTION") + "</span></div>" +
        '<div class="route-meta"><span><strong>' + r.distance_km + " km</strong></span>" +
        "<span><strong>" + fmtDur(r.estimated_duration_s) + "</strong></span>" +
        "<span>" + esc(TRAFFIC_TEXT[r.traffic] || r.traffic) + " traffic</span></div>" +
        '<div class="route-tags">' + r.tags.map((t) => "<em>" + esc(t) + "</em>").join("") +
        (issues ? '<em class="warn">⚠ ' + issues + (issues === 1 ? " problem" : " problems") + "</em>" : "") + "</div>" +
        '<div class="route-card-footer"><span class="route-score">Score ' + Math.round(r.score) + " · " +
        r.signal_count + (r.signal_count === 1 ? " signal" : " signals") +
        (r.signal_count ? " · wait ≈ " + fmtDur(r.signal_delay_s) : "") + "</span>" +
        '<button class="route-start" type="button" data-start-route="' + i + '">View route</button></div></article>';
    }).join("");

    const sortLabel = SORTS.find((s) => s[0] === state.sort)[1];
    $("sortBtn").firstChild.textContent = sortLabel + " ";
  }

  /* --- comparison table ------------------------------------ */

  function renderCompare() {
    const d = state.data;
    const routes = d.routes;
    const rows = [
      ["Estimated time", (r) => fmtDur(r.estimated_duration_s), (r) => r.estimated_duration_s],
      ["Distance", (r) => r.distance_km + " km", (r) => r.distance_km],
      ["Traffic", (r) => TRAFFIC_TEXT[r.traffic] || r.traffic, (r) => ["FREE", "LOW", "MEDIUM", "HIGH"].indexOf(r.traffic)],
      ["Traffic delay", (r) => fmtDur(r.traffic_delay_s), (r) => r.traffic_delay_s],
      ["Signals", (r) => r.signal_count, (r) => r.signal_count],
      ["Signal wait", (r) => fmtDur(r.signal_delay_s), (r) => r.signal_delay_s],
      ["Road problems", (r) => r.incidents.length ? r.incidents.map((i) => i.label).join(", ") : "None", (r) => r.incidents.length],
      ["Problem delay", (r) => fmtDur(r.incident_delay_s), (r) => r.incident_delay_s],
      ["Score (lower is better)", (r) => Math.round(r.score), (r) => r.score],
    ];
    let html = "<table><thead><tr><th></th>" + routes.map((r, i) =>
      '<th class="' + (i === state.selected ? "sel" : "") + '">' + (r.status === "RECOMMENDED" ? "Best" : String.fromCharCode(64 + i)) + "</th>").join("") +
      "</tr></thead><tbody>";
    rows.forEach(([label, show, val]) => {
      const values = routes.map(val);
      const best = Math.min.apply(null, values);
      const allSame = values.every((v) => v === best);
      html += "<tr><th>" + label + "</th>" + routes.map((r, i) =>
        '<td class="' + (!allSame && values[i] === best ? "best" : "") + '">' + esc(show(r)) + "</td>").join("") + "</tr>";
    });
    $("routeCompare").innerHTML = html + "</tbody></table>" +
      '<p class="compare-note">Green = best value in each row. Time includes estimated traffic, predicted signal waits and road problems.</p>';
  }

  /* --- selected route / details ----------------------------- */

  function selectRoute(index, options) {
    const d = state.data;
    if (!d || !d.routes[index]) return;
    state.selected = index;
    const r = d.routes[index];

    document.querySelectorAll(".route-card").forEach((c) => c.classList.toggle("selected", Number(c.dataset.route) === index));
    renderCompare();
    styleSelected();
    drawRouteSignals();
    closeSignalCard();

    $("detailTitle").textContent = routeName(r, index);
    const arrive = fmtClock(nowSec() + r.estimated_duration_s, false);
    $("detailSubtitle").textContent = "Arrive ≈ " + arrive + " · " + capital(d.mode) +
      (d.mode !== "normal" ? " (" + d.emergency_type + ")" : "") +
      (r.source === "offline" ? " · estimated path" : "");
    const badge = $("detailBadge");
    badge.textContent = r.blocked ? "BLOCKED" : r.status === "RECOMMENDED" ? "RECOMMENDED" : "ALTERNATIVE";
    badge.className = "route-badge " + (r.blocked ? "red" : r.status === "RECOMMENDED" ? "green" : "blue");

    $("sumDistance").textContent = r.distance_km + " km";
    $("sumTime").textContent = fmtDur(r.estimated_duration_s);
    const traffic = $("sumTraffic");
    traffic.textContent = TRAFFIC_TEXT[r.traffic] || r.traffic;
    traffic.className = r.traffic === "HIGH" ? "bad" : r.traffic === "MEDIUM" ? "warn" : "good";
    $("sumSignals").textContent = r.signal_count;
    $("sumDelay").textContent = fmtDur(r.signal_delay_s);

    const factors = [
      ["Base travel time", fmtDur(r.base_duration_s)],
      ["Traffic delay", fmtDur(r.traffic_delay_s)],
      ["Signal wait (predicted)", fmtDur(r.signal_delay_s)],
      ["Road problems", r.incidents.length ? r.incidents.length + " · +" + fmtDur(r.incident_delay_s) : "None reported"],
      ["Traffic segments", (r.traffic_counts.HIGH || 0) + " heavy · " + (r.traffic_counts.MEDIUM || 0) + " moderate" +
        (r.traffic_counts.BLOCKED ? " · " + r.traffic_counts.BLOCKED + " blocked" : "")],
      ["Route score", Math.round(r.score)],
    ];
    $("factorRows").innerHTML = factors.map((f) => '<div class="factor"><span>' + esc(f[0]) + "</span><b>" + esc(f[1]) + "</b></div>").join("");

    const srcText = r.signal_source === "osm"
      ? "Signal positions from OpenStreetMap; colours and timings are simulated by ResQFlow."
      : "Signal positions are estimated along the route; colours and timings are simulated by ResQFlow.";
    $("signalNote").textContent = r.signal_count + (r.signal_count === 1 ? " signal. " : " signals. ") + srcText +
      " Click a signal on the map to see its colour and next change.";

    renderDirections(r);
    renderSignalList();
    renderIncidentWarnings(r);

    // On phones the details sheet would cover the search panel, so it only
    // opens when the user taps "View route" (options.collapse).
    const phone = window.innerWidth <= 800;
    if (!phone || (options && options.collapse) || !$("detailSheet").classList.contains("hidden")) {
      $("detailSheet").classList.remove("hidden");
    }
    if (options && options.fit) {
      const bounds = L.latLngBounds(toLatLngs(r.geometry.coordinates));
      state.map.fitBounds(bounds, fitPadding());
    }
    if (window.innerWidth <= 800 && options && options.collapse) {
      $("searchPanel").classList.add("hidden");
      $("reopenPanel").classList.remove("hidden");
    }
  }

  function renderIncidentWarnings(r) {
    let box = $("routeWarnings");
    if (!box) {
      box = document.createElement("div");
      box.id = "routeWarnings";
      box.className = "route-warnings";
      $("detailSheet").querySelector(".metric-grid").insertAdjacentElement("afterend", box);
    }
    if (!r.incidents.length) { box.classList.add("hidden"); box.innerHTML = ""; return; }
    box.classList.remove("hidden");
    box.innerHTML = r.incidents.map((i) => '<button type="button" data-focus-incident="' + i.id + '">' +
      (INCIDENT_EMOJI[i.type] || "⚠") + " <b>" + esc(i.label) + "</b> " + esc(i.title) + " · " + fmtDist(i.route_offset_m) + " from start</button>").join("");
  }

  function renderDirections(r) {
    const steps = r.directions || [];
    $("directionCount").textContent = steps.length + (steps.length === 1 ? " step" : " steps");
    $("turnList").innerHTML = steps.slice(0, 40).map((s, i) =>
      "<div><i>" + (i + 1) + "</i><span>" + esc(s.instruction) + "</span><small>" + (s.distance_m ? fmtDist(s.distance_m) : "") + "</small></div>").join("");
  }

  /* =======================================================
     6. LOCATION SEARCH
     ======================================================= */

  function setupLocationInput(target) {
    const input = $(target + "Input");
    input.addEventListener("input", () => {
      state[target] = null;
      clearTimeout(state.suggestTimers[target]);
      const value = input.value.trim();
      if (value.length < 2) { $(target + "Suggestions").classList.add("hidden"); return; }
      state.suggestTimers[target] = setTimeout(() => searchPlaces(target, value), 380);
    });
    input.addEventListener("keydown", (e) => handleSuggestKeys(e, target));
    input.addEventListener("focus", () => {
      if (state.suggestions[target].length && !state[target]) $(target + "Suggestions").classList.remove("hidden");
    });
  }

  async function searchPlaces(target, value) {
    const box = target === "map" ? $("mapSearchSuggestions") : $(target + "Suggestions");
    try {
      const c = state.map.getCenter();
      const d = await api("/api/geocode?q=" + encodeURIComponent(value) + "&lat=" + c.lat + "&lng=" + c.lng, { timeout: 12000 });
      const input = target === "map" ? $("mapSearch") : $(target + "Input");
      if (input.value.trim() !== value) return;    // user kept typing
      state.suggestions[target] = d.results;
      state.suggestIndex[target] = -1;
      renderSuggestions(target, box, d.source);
    } catch (err) {
      box.innerHTML = '<div class="suggestion-empty">' + esc(err.message) + "</div>";
      box.classList.remove("hidden");
    }
  }

  function renderSuggestions(target, box, source) {
    const list = state.suggestions[target];
    if (!list.length) {
      box.innerHTML = '<div class="suggestion-empty">No places found. Try another name, or pick a point on the map.</div>';
    } else {
      box.innerHTML = list.map((p, i) =>
        '<button type="button" class="suggestion-item" data-suggest="' + target + ":" + i + '">' +
        '<span class="suggestion-pin">⌖</span><span><b>' + esc(p.name) + "</b><small>" + esc(p.display) + "</small></span></button>").join("") +
        (source === "gazetteer" ? '<div class="suggestion-empty">Offline place list — online search is unreachable.</div>' : "");
    }
    box.classList.remove("hidden");
  }

  function handleSuggestKeys(e, target) {
    const box = target === "map" ? $("mapSearchSuggestions") : $(target + "Suggestions");
    const items = box.querySelectorAll(".suggestion-item");
    if (e.key === "Escape") { box.classList.add("hidden"); return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!items.length) return;
      e.preventDefault();
      const dir = e.key === "ArrowDown" ? 1 : -1;
      state.suggestIndex[target] = (state.suggestIndex[target] + dir + items.length) % items.length;
      items.forEach((el, i) => { el.style.background = i === state.suggestIndex[target] ? "#eef5ff" : ""; });
    } else if (e.key === "Enter" && state.suggestIndex[target] >= 0 && items.length) {
      e.preventDefault();
      pickSuggestion(target, state.suggestIndex[target]);
    }
  }

  function pickSuggestion(target, index) {
    const p = state.suggestions[target][index];
    if (!p) return;
    if (target === "map") {
      $("mapSearchSuggestions").classList.add("hidden");
      $("mapSearch").value = p.name;
      state.map.setView([p.lat, p.lng], 15);
      L.marker([p.lat, p.lng], { icon: divIcon('<div class="end-marker"></div>', 24) }).bindTooltip(p.name).addTo(state.gUser).openTooltip();
    } else {
      setLocation(target, { lat: p.lat, lng: p.lng, name: p.name });
    }
  }

  function useMyLocationAsStart() {
    locateUser((pos) => {
      showUserMarker(pos.lat, pos.lng);
      api("/api/reverse-geocode?lat=" + pos.lat + "&lng=" + pos.lng)
        .then((d) => setLocation("start", { lat: pos.lat, lng: pos.lng, name: d.place.name }))
        .catch(() => setLocation("start", { lat: pos.lat, lng: pos.lng, name: "My location" }));
    });
  }

  function swapLocations() {
    const a = $("startInput"), b = $("endInput");
    const t = a.value; a.value = b.value; b.value = t;
    const s = state.start; state.start = state.end; state.end = s;
    previewPoints();
  }

  /* =======================================================
     7. ACCOUNTS, HISTORY, SETTINGS
     ======================================================= */

  function setUser(user) {
    state.user = user;
    $("signInBtn").classList.toggle("hidden", !!user);
    $("accountBtn").classList.toggle("hidden", !user);
    if (user) {
      const initial = (user.name || user.email || "U").trim().charAt(0).toUpperCase();
      $("accountBtn").textContent = initial;
      $("popoverAvatar").textContent = initial;
      $("popoverName").textContent = user.name;
      $("popoverEmail").textContent = user.email;
    }
    $("accountPopover").classList.add("hidden");
  }

  async function checkUser() {
    try { const d = await api("/api/auth/me"); setUser(d.user); } catch (_) { setUser(null); }
  }

  function openAuth(mode, message) {
    switchAuthMode(mode || "login");
    setModalMessage("authMessage", message || "", false);
    openModal("authModal");
    setTimeout(() => $(mode === "register" ? "authName" : "authEmail").focus(), 50);
  }

  function switchAuthMode(mode) {
    state.authMode = mode;
    $("loginTab").classList.toggle("active", mode === "login");
    $("registerTab").classList.toggle("active", mode === "register");
    $("nameField").classList.toggle("hidden", mode !== "register");
    $("authSubmit").textContent = mode === "login" ? "Sign in" : "Create account";
    $("authPassword").setAttribute("autocomplete", mode === "login" ? "current-password" : "new-password");
    setModalMessage("authMessage", "");
  }

  async function submitAuth(event) {
    event.preventDefault();
    const body = { email: $("authEmail").value.trim(), password: $("authPassword").value };
    if (state.authMode === "register") body.name = $("authName").value.trim();
    const button = event.target.querySelector("button[type=submit]");
    button.disabled = true;
    try {
      const d = await api("/api/auth/" + (state.authMode === "login" ? "login" : "register"), { method: "POST", body: body });
      setUser(d.user);
      $("authPassword").value = "";
      closeModal("authModal");
      toast(state.authMode === "login" ? "Welcome back, " + d.user.name + "!" : "Account created. Welcome, " + d.user.name + "!", "ok");
      const next = state.afterAuth;
      state.afterAuth = null;
      if (next) next();
    } catch (err) {
      setModalMessage("authMessage", err.message, true);
    } finally {
      button.disabled = false;
    }
  }

  async function logout() {
    try { await api("/api/auth/logout", { method: "POST" }); } catch (_) { /* ignore */ }
    setUser(null);
    closeModal("historyModal");
    toast("Signed out.");
  }

  async function openHistory() {
    if (!state.user) { state.afterAuth = openHistory; openAuth("login", "Sign in to see your saved routes."); return; }
    try {
      const d = await api("/api/history");
      renderHistory(d.items);
      openModal("historyModal");
    } catch (err) {
      if (err.status === 401) { setUser(null); state.afterAuth = openHistory; openAuth("login", "Please sign in again."); }
      else toast(err.message, "error");
    }
  }

  function renderHistory(items) {
    const list = $("historyList");
    if (!items.length) { list.innerHTML = '<div class="empty-state">No saved routes yet. Search for a route and it will appear here.</div>'; return; }
    list.innerHTML = '<div class="history-tools"><button type="button" class="text-button" id="historyClear">Clear all</button></div>' +
      items.map((it) => '<div class="history-item" data-history="' + it.id + '"><div><b>' + esc(it.start_text) + " → " + esc(it.destination_text) + "</b><small>" +
        esc(capital(it.mode)) + " · " + esc(it.emergency_type || "General") +
        (it.best_distance_km ? " · " + it.best_distance_km + " km · " + fmtDur(it.best_duration_s) : "") +
        (it.best_signals !== null && it.best_signals !== undefined ? " · " + it.best_signals + " signals" : "") +
        " · " + esc(new Date(it.created_at).toLocaleString()) + "</small></div>" +
        '<span class="history-actions"><button type="button" class="text-button" data-history-open="' + it.id + '">Open again</button>' +
        '<button type="button" class="text-button danger" data-history-delete="' + it.id + '" aria-label="Delete">✕</button></span></div>').join("");
    list._items = items;
  }

  function reopenHistory(id) {
    const items = $("historyList")._items || [];
    const it = items.find((x) => x.id === id);
    if (!it) return;
    closeModal("historyModal");
    state.start = it.start_lat !== null ? { lat: it.start_lat, lng: it.start_lng, name: it.start_text } : null;
    state.end = it.end_lat !== null ? { lat: it.end_lat, lng: it.end_lng, name: it.destination_text } : null;
    $("startInput").value = it.start_text;
    $("endInput").value = it.destination_text;
    setRouteMode(it.mode);
    $("emergencyType").value = it.emergency_type || "General";
    showHomeView();
    findRoutes();
  }

  async function historyAction(kind, id) {
    try {
      if (kind === "clear") await api("/api/history", { method: "DELETE" });
      else await api("/api/history/" + id, { method: "DELETE" });
      const d = await api("/api/history");
      renderHistory(d.items);
    } catch (err) { toast(err.message, "error"); }
  }

  /* settings ---------------------------------------------- */

  function loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null");
      if (saved && typeof saved === "object") Object.assign(state.settings, saved);
    } catch (_) { /* ignore */ }
    applySettings();
  }

  function applySettings() {
    const s = state.settings;
    setRouteMode(s.mode);
    updateTrafficVisibility();
    updateSignalLayerVisibility();
    updateReportsVisibility();
    $("searchPanel").classList.toggle("hidden", !s.panel);
    $("reopenPanel").classList.toggle("hidden", s.panel);
    scheduleAreaSignals();
  }

  function openSettings() {
    const s = state.settings;
    $("settingsMode").value = s.mode;
    $("settingsTraffic").checked = s.traffic;
    $("settingsSignals").checked = s.signals;
    $("settingsPanel").checked = s.panel;
    $("settingsReports").checked = s.reports;
    openModal("settingsModal");
  }

  function saveSettings() {
    state.settings = {
      mode: $("settingsMode").value,
      traffic: $("settingsTraffic").checked,
      signals: $("settingsSignals").checked,
      panel: $("settingsPanel").checked,
      reports: $("settingsReports").checked,
    };
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings)); } catch (_) { /* private mode */ }
    applySettings();
    closeModal("settingsModal");
    toast("Settings saved.", "ok");
  }

  function setRouteMode(mode) {
    if (!["normal", "emergency", "vip", "disaster"].includes(mode)) mode = "normal";
    $("mode").value = mode;
    document.querySelectorAll(".mode-pill").forEach((p) => p.classList.toggle("active", p.dataset.mode === mode));
    $("emergencyRow").classList.toggle("hidden", mode === "normal");
  }

  /* Dijkstra demo ----------------------------------------- */

  async function openAlgo() {
    closeModal("settingsModal");
    openModal("algoModal");
    try {
      const d = await api("/api/dijkstra?source=0&target=5");
      fillAlgoSelects(d.nodes);
      drawAlgo(d);
    } catch (err) { $("algoResult").textContent = err.message; }
  }

  function fillAlgoSelects(nodes) {
    ["algoSource", "algoTarget"].forEach((id, k) => {
      const sel = $(id);
      if (sel.options.length) return;
      nodes.forEach((n) => sel.add(new Option("Node " + n, n)));
      sel.value = k === 0 ? nodes[0] : nodes[nodes.length - 1];
    });
  }

  async function runAlgo() {
    try {
      const d = await api("/api/dijkstra?source=" + $("algoSource").value + "&target=" + $("algoTarget").value);
      drawAlgo(d);
    } catch (err) { $("algoResult").textContent = err.message; }
  }

  function drawAlgo(d) {
    const n = d.nodes.length;
    const pos = {};
    d.nodes.forEach((node, i) => {
      const a = (i / n) * Math.PI * 2 - Math.PI / 2;
      pos[node] = [180 + 130 * Math.cos(a), 120 + 90 * Math.sin(a)];
    });
    const onPath = new Set();
    if (d.found) for (let i = 0; i < d.path.length - 1; i++) onPath.add(d.path[i] + "-" + d.path[i + 1]), onPath.add(d.path[i + 1] + "-" + d.path[i]);
    let svg = "";
    d.edges.forEach((e) => {
      const [a, b, w] = e, hot = onPath.has(a + "-" + b);
      svg += '<line x1="' + pos[a][0] + '" y1="' + pos[a][1] + '" x2="' + pos[b][0] + '" y2="' + pos[b][1] +
        '" class="' + (hot ? "edge hot" : "edge") + '"/><text x="' + (pos[a][0] + pos[b][0]) / 2 + '" y="' + ((pos[a][1] + pos[b][1]) / 2 - 3) + '" class="w">' + w + "</text>";
    });
    d.nodes.forEach((node) => {
      const hot = d.found && d.path.includes(node);
      svg += '<circle cx="' + pos[node][0] + '" cy="' + pos[node][1] + '" r="13" class="' + (hot ? "node hot" : "node") + '"/><text x="' +
        pos[node][0] + '" y="' + (pos[node][1] + 4) + '" class="n">' + node + "</text>";
    });
    $("algoGraph").innerHTML = svg;
    $("algoResult").innerHTML = d.found
      ? "<b>Shortest path:</b> " + d.path.join(" → ") + " &nbsp;·&nbsp; <b>cost:</b> " + d.cost +
        " &nbsp;·&nbsp; <small>computed by the " + (d.engine === "c" ? "C program (dsa_algorithms)" : "Python fallback") + "</small>"
      : "No path between these nodes.";
  }

  /* =======================================================
     8. NAVIGATION & START-UP
     ======================================================= */

  function setActiveNav(view) {
    const ids = { home: "sideHomeBtn", map: "sideMapBtn", history: "sideHistoryBtn", settings: "sideSettingsBtn" };
    const mobile = { home: "mobileHomeBtn", map: "mobileMapBtn", history: "mobileHistoryBtn", settings: "mobileSettingsBtn" };
    document.querySelectorAll("[data-workspace-nav]").forEach((b) => b.classList.toggle("active", b.dataset.workspaceNav === view));
    document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.id === ids[view]));
    document.querySelectorAll(".mobile-nav button").forEach((b) => b.classList.toggle("active", b.id === mobile[view]));
  }

  function refreshMapSize() { setTimeout(() => state.map && state.map.invalidateSize({ pan: false }), 120); }

  function showHomeView() {
    setActiveNav("home");
    $("searchPanel").classList.remove("hidden");
    $("reopenPanel").classList.add("hidden");
    refreshMapSize();
  }

  function showMapView() {
    setActiveNav("map");
    $("searchPanel").classList.add("hidden");
    $("reopenPanel").classList.remove("hidden");
    refreshMapSize();
  }

  function connect() {
    $("routeForm").addEventListener("submit", findRoutes);
    $("clearBtn").addEventListener("click", clearRoute);
    $("swapLocations").addEventListener("click", swapLocations);
    $("startLocate").addEventListener("click", useMyLocationAsStart);
    document.querySelectorAll(".field-action[data-target]").forEach((b) =>
      b.addEventListener("click", () => startPicking(b.dataset.target)));
    setupLocationInput("start");
    setupLocationInput("end");

    // map search box
    $("mapSearch").addEventListener("input", () => {
      clearTimeout(state.suggestTimers.map);
      const v = $("mapSearch").value.trim();
      if (v.length < 2) { $("mapSearchSuggestions").classList.add("hidden"); return; }
      state.suggestTimers.map = setTimeout(() => searchPlaces("map", v), 380);
    });
    $("mapSearch").addEventListener("keydown", (e) => handleSuggestKeys(e, "map"));

    // suggestion + route-card + misc delegated clicks
    document.addEventListener("click", (e) => {
      const t = e.target;
      const sug = t.closest("[data-suggest]");
      if (sug) { const [target, i] = sug.dataset.suggest.split(":"); pickSuggestion(target, Number(i)); return; }

      const startBtn = t.closest("[data-start-route]");
      if (startBtn) { e.stopPropagation(); selectRoute(Number(startBtn.dataset.startRoute), { fit: true, collapse: true }); return; }
      const card = t.closest(".route-card");
      if (card) { selectRoute(Number(card.dataset.route)); return; }

      const row = t.closest("[data-signal]");
      if (row) {
        const entry = state.routeSignals.get(row.dataset.signal);
        if (entry) { state.map.setView([entry.data.lat, entry.data.lng], Math.max(state.map.getZoom(), 16)); openSignalCard(entry.data.id); }
        return;
      }
      const focus = t.closest("[data-focus-incident]");
      if (focus) {
        const m = state.incidentMarkers.get(Number(focus.dataset.focusIncident));
        if (m) { state.map.setView(m.getLatLng(), Math.max(state.map.getZoom(), 16)); m.openPopup(); }
        return;
      }
      const conf = t.closest("[data-incident-confirm]");
      if (conf) { incidentAction("confirm", conf.dataset.incidentConfirm); return; }
      const res = t.closest("[data-incident-resolve]");
      if (res) { incidentAction("resolve", res.dataset.incidentResolve); return; }

      const hOpen = t.closest("[data-history-open]");
      if (hOpen) { reopenHistory(Number(hOpen.dataset.historyOpen)); return; }
      const hDel = t.closest("[data-history-delete]");
      if (hDel) { historyAction("delete", hDel.dataset.historyDelete); return; }
      if (t.closest("#historyClear")) { historyAction("clear"); return; }

      // outside-click closers
      if (!t.closest(".map-search")) $("mapSearchSuggestions").classList.add("hidden");
      if (!t.closest(".account-popover") && !t.closest("#accountBtn")) $("accountPopover").classList.add("hidden");
      ["start", "end"].forEach((k) => {
        if (!t.closest("#" + k + "Input") && !t.closest("#" + k + "Suggestions")) $(k + "Suggestions").classList.add("hidden");
      });
    });

    // mode pills
    document.querySelectorAll(".mode-pill").forEach((p) => p.addEventListener("click", () => setRouteMode(p.dataset.mode)));

    // sort + compare
    $("sortBtn").addEventListener("click", () => {
      if (!state.data) return;
      const i = SORTS.findIndex((s) => s[0] === state.sort);
      state.sort = SORTS[(i + 1) % SORTS.length][0];
      renderCards();
    });
    $("compareBtn").addEventListener("click", () => {
      const box = $("routeCompare");
      const open = box.classList.toggle("hidden") === false;
      $("compareBtn").setAttribute("aria-expanded", String(open));
      $("compareBtn").textContent = open ? "Hide compare" : "Compare";
    });

    // panels
    $("collapsePanel").addEventListener("click", () => { $("searchPanel").classList.add("hidden"); $("reopenPanel").classList.remove("hidden"); refreshMapSize(); });
    $("reopenPanel").addEventListener("click", showHomeView);
    $("closeDetails").addEventListener("click", () => { $("detailSheet").classList.add("hidden"); closeSignalCard(); });
    $("brandHome").addEventListener("click", (e) => { e.preventDefault(); showHomeView(); });

    // map layer toggles
    $("routeToggle").addEventListener("click", () => { state.routeVisible = !state.routeVisible; updateRouteLinesVisibility(); });
    $("trafficToggle").addEventListener("click", () => { state.settings.traffic = !state.settings.traffic; updateTrafficVisibility(); });
    $("signalsToggle").addEventListener("click", () => { state.settings.signals = !state.settings.signals; updateSignalLayerVisibility(); if (state.settings.signals) { state.areaBox = null; scheduleAreaSignals(); } });
    $("reportsToggle").addEventListener("click", () => { state.settings.reports = !state.settings.reports; updateReportsVisibility(); });

    const sat = $("satelliteToggle");
    sat.addEventListener("click", toggleSatellite);
    sat.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleSatellite(); } });

    $("zoomIn").addEventListener("click", () => state.map.zoomIn());
    $("zoomOut").addEventListener("click", () => state.map.zoomOut());
    $("locateBtn").addEventListener("click", () => locateUser((p) => { showUserMarker(p.lat, p.lng); state.map.setView([p.lat, p.lng], 15); }));
    $("reportBtn").addEventListener("click", openReport);

    // signal card
    $("signalCardClose").addEventListener("click", closeSignalCard);

    // reports
    document.querySelectorAll("#reportTypes .report-type").forEach((b) =>
      b.addEventListener("click", () => { state.report.type = b.dataset.type; updateReportLocation(); }));
    $("reportForm").addEventListener("submit", submitReport);
    $("reportCentre").addEventListener("click", setReportCentre);
    $("reportHere").addEventListener("click", () => locateUser((p) => {
      state.report.lat = p.lat; state.report.lng = p.lng; state.report.label = "My location"; updateReportLocation();
    }));
    $("reportPick").addEventListener("click", () => { closeModal("reportModal"); startPicking("report", "Click the map where the problem is."); });

    // nav (desktop, top, mobile)
    $("sideHomeBtn").addEventListener("click", showHomeView);
    $("sideMapBtn").addEventListener("click", showMapView);
    $("sideHistoryBtn").addEventListener("click", () => { setActiveNav("history"); openHistory(); });
    $("sideSettingsBtn").addEventListener("click", () => { setActiveNav("settings"); openSettings(); });
    $("mobileHomeBtn").addEventListener("click", showHomeView);
    $("mobileMapBtn").addEventListener("click", showMapView);
    $("mobileHistoryBtn").addEventListener("click", () => { setActiveNav("history"); openHistory(); });
    $("mobileSettingsBtn").addEventListener("click", () => { setActiveNav("settings"); openSettings(); });
    $("historyBtn").addEventListener("click", openHistory);
    $("popoverHistory").addEventListener("click", () => { $("accountPopover").classList.add("hidden"); openHistory(); });

    // account
    $("signInBtn").addEventListener("click", () => openAuth("login"));
    $("accountBtn").addEventListener("click", (e) => { e.stopPropagation(); $("accountPopover").classList.toggle("hidden"); });
    $("logoutBtn").addEventListener("click", logout);
    $("loginTab").addEventListener("click", () => switchAuthMode("login"));
    $("registerTab").addEventListener("click", () => switchAuthMode("register"));
    $("authForm").addEventListener("submit", submitAuth);

    // settings + algorithm demo
    $("saveSettings").addEventListener("click", saveSettings);
    $("openAlgo").addEventListener("click", openAlgo);
    $("algoRun").addEventListener("click", runAlgo);

    // modals: close buttons + backdrop + Escape
    document.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => closeModal(b.dataset.close)));
    document.querySelectorAll(".modal").forEach((m) => m.addEventListener("mousedown", (e) => { if (e.target === m) m.classList.add("hidden"); }));
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      cancelPicking();
      document.querySelectorAll(".modal:not(.hidden)").forEach((m) => m.classList.add("hidden"));
      closeSignalCard();
    });

    window.addEventListener("resize", () => state.map && state.map.invalidateSize({ pan: false }));
  }

  function init() {
    initMap();
    loadSettings();
    connect();
    checkUser();
    setActiveNav("home");
    loadIncidents();
    scheduleAreaSignals();
    setInterval(tick, 1000);
    api("/api/time").catch(() => { /* clock sync is best-effort */ });
    // Re-sync the clock now and then so long sessions stay accurate.
    setInterval(() => api("/api/time").catch(() => {}), 5 * 60 * 1000);

    if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
      window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();

  // exposed for debugging in the browser console
  window.ResQFlow = { state: state, phaseAt: phaseAt };
})();
