"use strict";

// ---------- small helpers ----------
const $ = (sel) => document.querySelector(sel);

/** Build a DOM node. Strings become text nodes, so listing content is never parsed as HTML. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") el.className = value;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key in el && key !== "list") el[key] = value;
    else el.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

async function api(path, options = {}) {
  if (options.body && typeof options.body !== "string") {
    options.body = JSON.stringify(options.body);
    options.headers = { "Content-Type": "application/json" };
  }
  const resp = await fetch(path, options);
  if (!resp.ok) {
    let detail = resp.statusText;
    try { detail = (await resp.json()).detail || detail; } catch (_) { /* not JSON */ }
    throw new Error(detail);
  }
  return resp.json();
}

let toastTimer;
function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

const money = (n) => (n === null || n === undefined ? "—" : "$" + Number(n).toLocaleString());
const SOURCE_NAMES = { craigslist: "Craigslist", rentcom: "Rent.com", rentcast: "RentCast", watch: "Watched page", mail: "Email alert" };
// How the last read of a watched page went: [badge style, short name].
const WATCH_STATES = { ok: ["good", "Read OK"], empty: ["good", "No vacancies"], partial: ["warn", "Partly read"],
  blocked: ["bad", "Blocked"], incomplete: ["warn", "Came back empty"], failed: ["bad", "Not read"] };
const RUN_STATUS = { partial: "partly checked", failed: "failed" };

/** What went wrong in a hunt, one line per search or page that could not be checked. */
function runProblems(summary) {
  const out = [];
  for (const [name, src] of Object.entries(summary?.sources || {})) {
    const label = SOURCE_NAMES[name] || name;
    if (src.error && !(src.problems || []).length) out.push(`${label}: ${src.error}`);
    for (const problem of src.problems || []) out.push(`${label}: ${problem}`);
  }
  return out;
}
const STATUS_NAMES = { new: "New", seen: "Seen", contacted: "Contacted", touring: "Touring",
  applied: "Applied", rejected: "Not interested" };

function bedsText(l) {
  const one = (b) => (b === 0 ? "Studio" : `${b} bd`);
  if (l.beds_min === null) return "";
  if (l.beds_max === null || l.beds_max === l.beds_min) return one(l.beds_min);
  return `${l.beds_min === 0 ? "Studio" : l.beds_min}–${l.beds_max} bd`;
}

function ago(iso) {
  if (!iso) return "";
  const hours = (Date.now() - new Date(iso).getTime()) / 36e5;
  if (hours < 1) return "just now";
  if (hours < 24) return `${Math.round(hours)}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

// ---------- state ----------
const TABS = [["matches", "Matches"], ["new", "New"], ["favorites", "Favorites"],
  ["pipeline", "In progress"], ["all", "All"], ["hidden", "Hidden"]];
const VISITOR_TABS = ["matches", "new", "all"];
const state = { view: "matches", listings: [], counts: {}, wasRunning: false, mapOn: false, admin: false, local: false,
  places: [],        // people/places to show distance to (owner only)
  center: null,      // {lat, lng, label, radius} when the current search is "near" somewhere
  byId: {} };        // every listing seen so far, for labelling #ids in chat
let sessionId = localStorage.getItem("renthunt-session");
if (!sessionId) {
  sessionId = "s" + Date.now().toString(36);
  localStorage.setItem("renthunt-session", sessionId);
}

// ---------- overview / status ----------
function renderTabs() {
  const tabs = TABS.filter(([key]) => state.admin || VISITOR_TABS.includes(key));
  $("#tabs").replaceChildren(...tabs.map(([key, label]) =>
    h("button", { class: key === state.view ? "active" : "", onclick: () => { state.view = key; renderTabs(); loadListings(); } },
      label, h("span", { class: "n" }, state.counts[key] ?? ""))));
}

async function loadOverview() {
  let o;
  try { o = await api("/api/overview"); } catch (_) { $("#status").textContent = "Server not reachable"; return; }
  state.counts = o.counts;
  renderTabs();
  renderTowns(o.towns || []);
  renderPlaces(o.places || []);
  state.maxRent = o.max_rent;
  const status = $("#status");
  status.classList.toggle("running", o.running);
  $("#btn-hunt").disabled = o.running;
  if (o.running) {
    status.textContent = o.step || "Hunting…";
  } else {
    const parts = [];
    if (o.last_run) parts.push(`${o.last_run.trigger === "quick" ? "Last quick check" : "Last hunt"} ${ago(o.last_run.finished_at || o.last_run.started_at)}` +
      (o.last_run.status !== "ok" ? ` (${RUN_STATUS[o.last_run.status] || o.last_run.status})` : ""));
    const problems = o.last_run && o.last_run.status !== "ok" ? runProblems(o.last_run.summary) : [];
    status.title = problems.length ? "Could not be checked on the last hunt:\n" + problems.join("\n") : "Hunt status";
    const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const soonest = o.next_quick && (!o.next_run || o.next_quick < o.next_run) ? o.next_quick : null;
    parts.push(o.next_run
      ? (soonest ? `quick check at ${clock(soonest)} · full hunt at ${clock(o.next_run)}` : `next at ${clock(o.next_run)}`)
      : "schedule off");
    status.textContent = parts.join(" · ");
  }
  if (state.wasRunning && !o.running) {
    const found = o.last_run?.summary?.new_matches ?? 0;
    toast((found ? `Hunt finished: ${found} new match${found === 1 ? "" : "es"}` : "Hunt finished: nothing new") +
      (o.last_run && o.last_run.status !== "ok" ? ". Some searches could not be checked." : ""));
    loadListings();
  }
  state.wasRunning = o.running;
  $("#ai-status").textContent = o.ai.ok
    ? (o.ai.model_installed ? o.ai.model : `${o.ai.model} is not installed`)
    : "offline";
}

// ---------- listings ----------
function filterQuery() {
  const q = new URLSearchParams({ view: state.view, sort: $("#f-sort").value });
  if ($("#f-text").value.trim()) q.set("text", $("#f-text").value.trim());
  if ($("#f-town").value) q.set("towns", $("#f-town").value);
  if ($("#f-source").value) q.set("sources", $("#f-source").value);
  if ($("#f-max").value) q.set("max_price", $("#f-max").value);
  const [minBeds, maxBeds] = $("#f-beds").value.split("-");
  if (minBeds) q.set("min_beds", minBeds);
  if (maxBeds) q.set("max_beds", maxBeds);
  if (state.admin && $("#f-near").value.trim()) {
    q.set("near", $("#f-near").value.trim());
    if ($("#f-radius").value) q.set("radius_miles", $("#f-radius").value);
  }
  if ($("#f-now").getAttribute("aria-pressed") === "true") q.set("available_now", "true");
  if ($("#f-cats").getAttribute("aria-pressed") === "true") q.set("cats_ok", "true");
  return q;
}

const setToggle = (button, on) => button.setAttribute("aria-pressed", on ? "true" : "false");

/** Pick a value in a select, adding the option when the list does not have it yet. */
function setSelect(select, value, label) {
  if (![...select.options].some((o) => o.value === value)) select.append(h("option", { value }, label || value));
  select.value = value;
}

function clearFilters() {
  for (const id of ["f-text", "f-near", "f-max"]) $("#" + id).value = "";
  for (const id of ["f-town", "f-beds", "f-source", "f-radius"]) $("#" + id).value = "";
  $("#f-sort").value = "score";
  setToggle($("#f-now"), false);
  setToggle($("#f-cats"), false);
}

/** Set the whole filter bar from a filter object (from the assistant or smart search). */
function applyFilters(f) {
  clearFilters();
  if (f.view && (state.admin || VISITOR_TABS.includes(f.view))) { state.view = f.view; renderTabs(); }
  $("#f-text").value = f.text || f.keywords || "";
  if (f.towns?.length) setSelect($("#f-town"), f.towns.join(","), f.towns.join(" + "));
  if (f.min_beds !== undefined || f.max_beds !== undefined) {
    const lo = f.min_beds ?? "", hi = f.max_beds ?? "";
    const label = lo === hi ? (lo === 0 ? "Studio" : `${lo} beds`) : hi === "" ? `${lo}+ beds` : lo === "" ? `up to ${hi} beds` : `${lo}–${hi} beds`;
    setSelect($("#f-beds"), `${lo}-${hi}`, label);
  }
  if (f.max_price) $("#f-max").value = f.max_price;
  if (f.near) {
    $("#f-near").value = f.near;
    if (f.radius_miles) setSelect($("#f-radius"), String(f.radius_miles), `within ${f.radius_miles} mi`);
  }
  if (f.sort && [...$("#f-sort").options].some((o) => o.value === f.sort)) $("#f-sort").value = f.sort;
  setToggle($("#f-now"), !!f.available_now);
  setToggle($("#f-cats"), !!f.cats_ok);
}

/** The active filters as removable chips, so it is always clear what the list is showing. */
function renderChips() {
  const chips = [];
  const chip = (label, clear) => chips.push(h("button", { class: "fchip", title: "Remove this filter",
    onclick: () => { clear(); loadListings(); } }, label, h("span", {}, "✕")));
  const selected = (id) => $("#" + id).selectedOptions[0]?.textContent;
  if ($("#f-text").value.trim()) chip(`“${$("#f-text").value.trim()}”`, () => { $("#f-text").value = ""; });
  if (state.center) chip(`within ${state.center.radius} mi of ${state.center.label}`, () => { $("#f-near").value = ""; $("#f-radius").value = ""; });
  if ($("#f-town").value) chip(selected("f-town"), () => { $("#f-town").value = ""; });
  if ($("#f-beds").value) chip(selected("f-beds"), () => { $("#f-beds").value = ""; });
  if ($("#f-max").value) chip(`up to ${money($("#f-max").value)}`, () => { $("#f-max").value = ""; });
  if ($("#f-source").value) chip(selected("f-source"), () => { $("#f-source").value = ""; });
  if ($("#f-now").getAttribute("aria-pressed") === "true") chip("available now", () => setToggle($("#f-now"), false));
  if ($("#f-cats").getAttribute("aria-pressed") === "true") chip("cats OK", () => setToggle($("#f-cats"), false));
  const bar = $("#chips");
  bar.hidden = !chips.length;
  if (chips.length) bar.replaceChildren(h("span", { class: "muted" }, "Showing:"), ...chips,
    h("button", { class: "link", onclick: () => { clearFilters(); loadListings(); } }, "Clear all"));
}

let smartBusy = false;
async function smartSearch() {
  const text = $("#f-text").value.trim();
  if (!text || smartBusy) return;
  smartBusy = true;
  const button = $("#btn-smart");
  button.disabled = true;
  button.textContent = "Thinking…";
  try {
    const { filters } = await api("/api/smart-search", { method: "POST", body: { text } });
    if (!Object.keys(filters).length) { toast("I couldn't turn that into filters, so it stays a text search"); }
    else { applyFilters(filters); if (filters.near) setMap(true); }
    await loadListings();
  } catch (err) { toast(err.message); }
  smartBusy = false;
  button.disabled = false;
  button.textContent = "✨ Smart search";
}

let loadSeq = 0;
async function loadListings() {
  const seq = ++loadSeq;
  try {
    const data = await api("/api/listings?" + filterQuery());
    if (seq !== loadSeq) return;  // a newer search has already been sent
    state.listings = data.listings;
    state.center = data.center || null;
    for (const l of data.listings) state.byId[l.id] = l;
    const sortBy = $("#f-sort").value;
    if (sortBy.startsWith("near:") && !state.center) {
      const place = state.places.find((p) => p.name === sortBy.slice(5));
      if (place) state.listings.sort((a, b) => (milesTo(a, place) ?? 999) - (milesTo(b, place) ?? 999));
    }
    renderChips();
    $("#result-count").textContent = `${data.total} listing${data.total === 1 ? "" : "s"}`;
    renderGrid();
    if (state.mapOn) renderMap();
  } catch (err) { if (seq === loadSeq) toast(err.message); }
}

function flagBadges(l) {
  const out = [];
  if (l.status === "new" && l.is_match) out.push(h("span", { class: "badge new" }, "NEW"));
  if (!l.active) out.push(h("span", { class: "badge bad" }, "No longer listed"));
  else if (l.unverified) out.push(h("span", { class: "badge warn",
    title: "The last hunt could not check the search or page this came from, so it may no longer be available." }, "Availability unverified"));
  if (l.avail === "now") out.push(h("span", { class: "badge now", title: "Can be moved into right away" }, "⚡ Available now"));
  else if (l.avail === "soon") out.push(h("span", { class: "badge", title: l.available || "" }, `Available ${l.available || "soon"}`));
  if (l.cats_ok === "yes") out.push(h("span", { class: "badge cats" }, "🐾 Cats OK"));
  else if (l.cats_ok === "one") out.push(h("span", { class: "badge warn", title: "The listing mentions a one-cat or one-pet limit" }, "🐾 One-cat limit?"));
  else if (l.cats_ok === "unknown" && l.flags.includes("pet policy unknown")) out.push(h("span", { class: "badge warn pets-unknown",
    title: "The listing does not say whether cats are allowed. Ask before applying." }, "🐾 Cats? Not stated"));
  for (const flag of l.flags) {
    if (flag === "pet policy unknown") continue;  // shown as its own badge above
    const kind = flag.startsWith("possible scam") ? "bad" : flag.startsWith("price drop") ? "good" : "warn";
    out.push(h("span", { class: "badge " + kind, title: flag }, flag.split(":")[0]));
  }
  if (!["new", "seen"].includes(l.status)) out.push(h("span", { class: "badge good" }, STATUS_NAMES[l.status]));
  out.push(h("span", { class: "badge" }, SOURCE_NAMES[l.source] || l.source));
  return out;
}

async function patchListing(id, patch, quiet) {
  try {
    const updated = await api(`/api/listings/${id}`, { method: "PATCH", body: patch });
    if (!quiet) { loadListings(); loadOverview(); }
    return updated;
  } catch (err) { toast(err.message); }
}

function renderCard(l) {
  const price = l.match_price ?? l.price;
  const range = l.price_max && l.price_max > price;
  const stop = (fn) => (event) => { event.stopPropagation(); fn(); };
  const distance = l.distance;
  return h("article", { class: "card" + (l.active ? "" : " inactive"), id: "card-" + l.id, onclick: () => openDetail(l.id) },
    h("div", { class: "photo", style: l.images[0] ? `background-image:url("${encodeURI(l.images[0])}")` : "" },
      l.images[0] ? "" : "🏠"),
    l.is_match ? h("div", { class: "score", title: "Match score out of 100" }, l.score) : null,
    h("div", { class: "body" },
      h("div", { class: "top" },
        h("span", { class: "price" }, (range ? "from " : "") + money(price)),
        l.pet_rent ? h("span", { class: "was pet", title: "Monthly pet rent the listing states, for all your cats" }, `+${money(l.pet_rent)} pets`) : null,
        l.price_prev && l.price_prev > l.price ? h("span", { class: "was" }, money(l.price_prev)) : null),
      h("div", { class: "facts" }, [bedsText(l), l.baths ? `${l.baths} ba` : "", l.sqft ? `${l.sqft} sq ft` : "",
        l.town || ""].filter(Boolean).join(" · "),
        distance !== undefined ? h("span", { class: "dist" }, ` · ${distance} mi away`) : null),
      h("div", { class: "title" }, l.title),
      h("div", { class: "why" }, (l.is_match ? l.reasons.slice(1) : l.reasons).join(" · ")),
      h("div", { class: "badges" }, placeBadges(l), flagBadges(l), h("span", { class: "badge" }, ago(l.posted_at || l.first_seen))),
      h("div", { class: "actions" },
        state.admin ? h("button", { class: "fav" + (l.favorite ? " on" : ""), title: "Favorite",
          onclick: stop(() => patchListing(l.id, { favorite: !l.favorite })) }, l.favorite ? "♥ Saved" : "♡ Save") : null,
        state.admin ? h("button", { title: "Hide this listing",
          onclick: stop(() => patchListing(l.id, { hidden: !l.hidden })) }, l.hidden ? "Unhide" : "Hide") : null,
        h("div", { class: "spacer" }),
        h("button", { title: "Open the original listing", onclick: stop(() => window.open(l.url, "_blank", "noopener")) }, "Open ↗"))));
}

function renderGrid() {
  const grid = $("#grid");
  if (!state.listings.length) {
    const firstRun = !state.counts.all;
    grid.replaceChildren(h("div", { class: "empty" }, firstRun
      ? "No listings yet. Press “Hunt now” to run the first search (it takes a couple of minutes)."
      : "Nothing here with these filters."));
    return;
  }
  grid.replaceChildren(...state.listings.map(renderCard));
}

// ---------- proximity to saved people and places ----------
function milesTo(l, place) {
  if (l.lat === null || l.lng === null) return null;
  const rad = Math.PI / 180;
  const a = Math.sin((place.lat - l.lat) * rad / 2) ** 2
    + Math.cos(l.lat * rad) * Math.cos(place.lat * rad) * Math.sin((place.lng - l.lng) * rad / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(a));
}
const PLACE_COLOR = "#7c3aed";
const HOME_COLOR = "#0e7490";
const nearness = (d) => (d <= 2 ? "close" : d <= 5 ? "mid" : "far");

/** One pill per saved place: a dot coloured by distance, the name, the miles, and a small gauge. */
function placeBadges(l) {
  return state.places.map((place) => {
    const d = milesTo(l, place);
    if (d === null) return null;
    const fill = Math.max(8, Math.round(100 * (1 - Math.min(d, 10) / 10)));
    return h("span", { class: "badge prox " + nearness(d) + (place.home ? " home" : ""), title: `${d.toFixed(1)} miles from ${place.name} (${place.label})` },
      h("span", { class: "dot" }), `${place.name} ${d < 10 ? d.toFixed(1) : Math.round(d)} mi`,
      h("span", { class: "gauge" }, h("span", { style: `width:${fill}%` })));
  });
}

function renderPlaces(places) {
  const changed = JSON.stringify(places) !== JSON.stringify(state.places);
  state.places = places;
  const select = $("#f-sort");
  $("#sort-home").hidden = !places.some((p) => p.home);
  const others = places.filter((p) => !p.home);
  const wanted = others.map((p) => "near:" + p.name);
  const have = [...select.options].filter((o) => o.value.startsWith("near:")).map((o) => o.value);
  if (wanted.join("|") !== have.join("|")) {
    const current = select.value;
    for (const option of [...select.options]) if (option.value.startsWith("near:")) option.remove();
    for (const p of others) select.append(h("option", { value: "near:" + p.name }, `Closest to ${p.name}`));
    select.value = [...select.options].some((o) => o.value === current) ? current : "score";
  }
  $("#near-list").replaceChildren(...places.map((p) => h("option", { value: p.name })));
  if (changed && state.listings.length) { renderGrid(); if (state.mapOn) renderMap(); }
}

// ---------- map ----------
let map, markerLayer;
const markers = {};

/** Bring one listing forward: flash its card and open its pin, or open the detail view. */
function focusListing(id) {
  const card = document.getElementById("card-" + id);
  if (!card || isMobile()) { openDetail(id); return; }
  card.scrollIntoView({ behavior: "smooth", block: "center" });
  card.classList.add("flash");
  setTimeout(() => card.classList.remove("flash"), 2500);
  if (state.mapOn && markers[id]) markers[id].openPopup();
}

function setMap(on) {
  state.mapOn = on;
  $("#map").hidden = !on;
  $("#btn-map").textContent = on ? "Hide map" : "Map";
  if (on) renderMap();
}
function renderMap() {
  if (!window.L) { toast("The map library could not be loaded (offline?)"); return; }
  if (!map) {
    map = L.map("map").setView([42.65, -71.25], 11);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png",
      { maxZoom: 18, attribution: "© OpenStreetMap contributors" }).addTo(map);
    markerLayer = L.layerGroup().addTo(map);
  }
  markerLayer.clearLayers();
  for (const id of Object.keys(markers)) delete markers[id];
  const points = [];
  const center = state.center;
  const spot = !!center || state.listings.length <= 25;  // few enough results to label every pin
  if (center && !center.saved) {
    L.circle([center.lat, center.lng], { radius: center.radius * 1609.34, color: "#1d4ed8", weight: 1, fillOpacity: 0.04, interactive: false }).addTo(markerLayer);
    L.circleMarker([center.lat, center.lng], { radius: 9, color: "#fff", fillColor: "#1d4ed8", fillOpacity: 1, weight: 3 })
      .bindTooltip(center.label, { permanent: true, direction: "bottom", className: "home" }).addTo(markerLayer);
    points.push([center.lat, center.lng]);
  }
  for (const place of state.places) {  // home and each saved person/place, with 2- and 5-mile rings
    const color = place.home ? HOME_COLOR : PLACE_COLOR;
    for (const [ringMiles, opacity] of [[2, 0.10], [5, 0.05]]) {
      L.circle([place.lat, place.lng], { radius: ringMiles * 1609.34, color, weight: 1, dashArray: "4 4",
        fillColor: color, fillOpacity: opacity, interactive: false }).addTo(markerLayer);
    }
    L.circleMarker([place.lat, place.lng], { radius: 9, color: "#fff", fillColor: color, fillOpacity: 1, weight: 3 })
      .bindTooltip(place.home ? "🏠 Home now" : place.name, { permanent: true, direction: "bottom", className: "place" })
      .bindPopup(`${place.name} · ${place.label}. Rings mark 2 and 5 miles.`).addTo(markerLayer);
  }
  for (const l of state.listings) {
    if (l.lat === null || l.lng === null) continue;
    const color = l.score >= 75 ? "#067647" : l.score >= 50 ? "#b45309" : "#667085";
    const popup = h("div", {},
      h("strong", {}, `${money(l.match_price ?? l.price)} · ${bedsText(l)}`), h("br"),
      l.title.slice(0, 70), h("br"),
      h("a", { href: "#", onclick: (e) => { e.preventDefault(); openDetail(l.id); } }, "Details"));
    const marker = L.circleMarker([l.lat, l.lng], spot
      ? { radius: 10, color: "#fff", fillColor: "#0f766e", fillOpacity: 1, weight: 2 }
      : { radius: 8, color, fillColor: color, fillOpacity: 0.75, weight: 1 }).bindPopup(popup).addTo(markerLayer);
    if (spot) marker.bindTooltip(money(l.match_price ?? l.price), { permanent: true, direction: "top", className: "pin", offset: [0, -8] });
    markers[l.id] = marker;
    points.push([l.lat, l.lng]);
  }
  if (points.length) map.fitBounds(points, { padding: [30, 30], maxZoom: 14 });
  setTimeout(() => map.invalidateSize(), 50);
}

// ---------- listing detail ----------
async function openDetail(id) {
  let l;
  try { l = await api(`/api/listings/${id}`); } catch (err) { toast(err.message); return; }
  if (l.status === "new" && state.admin) { l = (await patchListing(id, { status: "seen" }, true)) || l; }
  const dlg = $("#detail");
  const close = () => { dlg.close(); loadListings(); loadOverview(); };
  const statusSelect = h("select", { onchange: (e) => patchListing(id, { status: e.target.value }, true) },
    Object.entries(STATUS_NAMES).filter(([k]) => k !== "new").map(([k, label]) =>
      h("option", { value: k, selected: l.status === k }, label)));
  const notes = h("textarea", { placeholder: "Your notes: who you spoke to, tour times, impressions…",
    onchange: (e) => patchListing(id, { notes: e.target.value }, true) }, l.notes);
  const favorite = h("button", { class: "fav" + (l.favorite ? " on" : "") }, l.favorite ? "♥ Saved" : "♡ Save");
  favorite.onclick = async () => {
    l = (await patchListing(id, { favorite: !l.favorite }, true)) || l;
    favorite.className = "fav" + (l.favorite ? " on" : "");
    favorite.textContent = l.favorite ? "♥ Saved" : "♡ Save";
  };
  const facts = [bedsText(l), l.baths ? `${l.baths} ba` : "", l.sqft ? `${l.sqft} sq ft` : ""].filter(Boolean).join(" · ");

  dlg.replaceChildren(
    h("div", { class: "dlg-head" },
      h("h2", {}, l.title),
      h("a", { href: l.url, target: "_blank", rel: "noopener" }, h("button", { class: "primary" }, "Open listing ↗")),
      h("button", { onclick: close }, "Close")),
    h("div", { class: "dlg-body" },
      l.images.length ? h("div", { class: "gallery" }, l.images.map((src) => h("img", { src, loading: "lazy", alt: "" }))) : null,
      h("div", { class: "detail-grid" },
        h("div", {},
          h("h3", {}, `${money(l.match_price ?? l.price)}${l.price_max > (l.match_price ?? l.price) ? " – " + money(l.price_max) : ""} / month`),
          h("div", { class: "facts" }, [facts, l.address || l.town, l.available ? `Available: ${l.available}` : ""].filter(Boolean).join(" · ")),
          h("div", { class: "badges", style: "margin-top:8px" }, placeBadges(l), flagBadges(l)),
          l.is_match
            ? h("p", {}, h("strong", {}, `Match score ${l.score}/100. `), l.reasons.join(" · "))
            : h("p", { class: "muted" }, h("strong", {}, "Not a match: "), l.reasons.join(" · ")),
          l.flags.length ? h("p", { class: "muted" }, l.flags.join(" · ")) : null,
          l.is_match && l.cats_ok === "unknown" ? h("p", { class: "hint trouble" },
            "🐾 This listing doesn't say whether cats are allowed. Ask the landlord before applying.") : null,
          moneyPanel(l),
          l.active && l.unverified ? h("p", { class: "muted" }, "Availability unverified: the last hunt could not check the search or page this listing came from. It is kept as it was last seen " + ago(l.last_seen) + ".") : null,
          (l.also_listed || []).length ? [h("h3", {}, "Also listed"), h("div", { class: "badges" }, l.also_listed.map((c) =>
            h("a", { href: c.url, target: "_blank", rel: "noopener", class: "badge" + (c.active ? "" : " bad"), title: c.title },
              `${SOURCE_NAMES[c.source] || c.source}${c.price ? " · " + money(c.price) : ""}${c.active ? "" : " · gone"} ↗`)))] : null,
          l.units.length > 1 ? [h("h3", {}, "Floor plans"), h("table", {},
            h("tr", {}, h("th", {}, "Beds"), h("th", {}, "Rent"), h("th", {}, "Sq ft")),
            l.units.map((u) => h("tr", {},
              h("td", {}, u.beds === 0 ? "Studio" : u.beds ?? "—"),
              h("td", {}, money(u.price_low) + (u.price_high && u.price_high !== u.price_low ? " – " + money(u.price_high) : "")),
              h("td", {}, u.sqft ?? "—"))))] : null,
          l.amenities.length ? [h("h3", {}, "Features"), h("div", { class: "badges" }, l.amenities.map((a) => h("span", { class: "badge" }, a)))] : null,
          l.description ? [h("h3", {}, "Description"), h("div", { class: "desc" }, l.description)] : null,
          l.price_history.length > 1 ? [h("h3", {}, "Rent history"), h("table", {},
            l.price_history.map((p) => h("tr", {}, h("td", {}, new Date(p.at).toLocaleDateString()), h("td", {}, money(p.price)))))] : null),
        !state.admin ? h("div", { class: "side" },
          l.contact ? h("div", {}, h("span", { class: "muted" }, "Contact: "), l.contact) : null,
          h("div", { class: "muted" }, `${SOURCE_NAMES[l.source] || l.source} · first seen ${ago(l.first_seen)}`)) :
        h("div", { class: "side" },
          h("label", { class: "muted" }, "Where this stands"), statusSelect,
          favorite,
          h("button", { onclick: async () => { await patchListing(id, { hidden: !l.hidden }, true); close(); } }, l.hidden ? "Unhide" : "Hide listing"),
          h("label", { class: "muted" }, "Notes"), notes,
          l.contact ? h("div", {}, h("span", { class: "muted" }, "Contact: "), l.contact) : null,
          h("div", { class: "muted" }, `${SOURCE_NAMES[l.source] || l.source} · first seen ${ago(l.first_seen)}` +
            (l.posted_at ? ` · posted ${new Date(l.posted_at).toLocaleDateString()}` : "")),
          h("button", { class: "link", onclick: () => { close(); askAssistant(`Tell me about listing #${l.id}. Anything I should watch out for?`); } }, "Ask the assistant about this"),
          h("button", { class: "link", onclick: () => { close(); askAssistant(`Draft a short inquiry message for listing #${l.id}.`); } }, "Draft an inquiry message")))));
  dlg.oncancel = (e) => { e.preventDefault(); close(); };
  if (!dlg.open) dlg.showModal();
  dlg.scrollTop = 0;
}

/** What this place really costs: monthly with pet rent, and the cash needed to get the keys (MA rules). */
function moneyPanel(l) {
  const rent = l.match_price ?? l.price;
  if (!rent) return null;
  const monthly = rent + (l.pet_rent || 0);
  const over = state.maxRent && monthly > state.maxRent;
  const feeFlags = l.flags.filter((f) => f.includes("in MA") || f.includes("MA tenants"));
  return h("div", { class: "money" },
    h("h3", {}, "What it costs"),
    h("table", {},
      h("tr", {}, h("td", {}, "Rent"), h("td", {}, money(rent) + "/mo")),
      l.pet_rent ? h("tr", {}, h("td", {}, "Pet rent (stated)"), h("td", {}, money(l.pet_rent) + "/mo")) : null,
      h("tr", { class: over ? "over" : "" }, h("td", {}, h("strong", {}, "Monthly, all in")),
        h("td", {}, h("strong", {}, money(monthly) + "/mo"), state.maxRent ? ` · ${over ? "over" : "within"} your ${money(state.maxRent)}` : "")),
      h("tr", {}, h("td", {}, "Cash to move in, at most"), h("td", {}, money(rent * 3) + " ",
        h("span", { class: "muted" }, "(first + last + security; plus a lock fee)")))),
    h("p", { class: "hint" }, "In Massachusetts that is all a landlord may ask for before you move in. The security deposit can't be more than one month's rent, " +
      "goes in a separate bank account, and earns you interest every year. Pet deposits, application fees and (since Aug 2025) the landlord's broker fee are not yours to pay; monthly pet rent is allowed."),
    feeFlags.length ? h("p", { class: "hint trouble" }, "This listing: " + feeFlags.map((f) => f.split(":")[0]).join("; ") + ". Ask about it before paying anything.") : null);
}

// ---------- move plan ----------
const MOVE_STEPS = [
  ["Before you go", [
    ["notice", "Give written notice to your landlord", "On a month-to-month (tenancy at will): at least one full rental period, usually 30 days, ending on a rent day. On a lease, check its end date and notice clause. Keep a copy and send it in a way you can prove."],
    ["deposit-interest", "Check you got interest on your security deposit", "MA landlords owe interest on a security deposit and on last month's rent every year. After 10 years, ask for a statement if you never received it."],
    ["photos-out", "Photograph and video every room when it's empty", "Before you hand in the keys, with the date showing. It's your proof if deductions come up."],
    ["deposit-back", "Get your deposit back", "Within 30 days of moving out, with interest, minus only damage listed in a sworn, itemized statement. Give your landlord your new address in writing."],
  ]],
  ["Finding the place", [
    ["cat-docs", "Put together a cat file", "Vet records, rabies certificates and a photo of each cat in one PDF, plus a note from your current landlord that the cats were no trouble. It answers the first question landlords ask."],
    ["apply-docs", "Have application papers ready", "ID, recent pay stubs or proof of income, and a reference from your landlord of 10 years. Have them ready before tours so you can apply the same day."],
    ["fees", "Pay only what MA allows", "First month, last month, security deposit (one month at most) and a lock fee. Get a receipt for the deposit, and within 30 days the bank and account number it's held in."],
    ["condition", "Fill in the condition statement at the new place", "The landlord must give you one within 10 days of the lease start. Note every defect and send it back within 15 days."],
  ]],
  ["Moving day and after", [
    ["movers", "Book a truck or movers", "Two to three weeks ahead. The 1st and the last days of the month book up first."],
    ["cat-room", "Set up a quiet room for the cats", "Carriers, litter, food and water in one closed room at the new place before anything else comes in."],
    ["utilities", "Move the utilities", "Electric and gas off at the old address on move-out day and on at the new one, and book the internet install early."],
    ["insurance", "Get renter's insurance", "Many landlords ask for it. Check that it covers liability for pets."],
    ["usps", "Forward your mail", "USPS change of address at usps.com/move."],
    ["rmv", "Update your license and registration", "Massachusetts requires the RMV to have your new address within 30 days of moving."],
    ["accounts", "Update everything else", "Bank, employer, doctors, the vet, voter registration, subscriptions."],
  ]],
];

async function openMovePlan() {
  let plan;
  try { plan = await api("/api/move-plan"); } catch (err) { toast(err.message); return; }
  const done = new Set(plan.done);
  const dlg = $("#move");
  const save = async () => {
    try { await api("/api/move-plan", { method: "PUT", body: { done: [...done], move_by: moveBy.value } }); }
    catch (err) { toast(err.message); }
  };
  const total = MOVE_STEPS.reduce((n, [, steps]) => n + steps.length, 0);
  const progress = h("span", { class: "muted" });
  const count = () => { progress.textContent = `${done.size} of ${total} done`; };
  const moveBy = h("input", { type: "date", value: plan.move_by || "", onchange: () => { save(); countdown(); } });
  const left = h("span", { class: "muted" });
  const countdown = () => {
    if (!moveBy.value) { left.textContent = ""; return; }
    const days = Math.ceil((new Date(moveBy.value + "T00:00") - new Date()) / 864e5);
    const notice = new Date(new Date(moveBy.value + "T00:00").getTime() - 30 * 864e5);
    left.textContent = (days >= 0 ? `${days} day${days === 1 ? "" : "s"} to go. ` : "That date has passed. ") +
      `For 30 days' notice, tell your landlord by ${notice.toLocaleDateString()}.`;
  };
  dlg.replaceChildren(
    h("div", { class: "dlg-head" }, h("h2", {}, "Move plan"), progress, h("button", { onclick: () => dlg.close() }, "Close")),
    h("div", { class: "dlg-body set" },
      h("div", { class: "row" }, h("label", { class: "field" }, "Out of the old place by", moveBy), left),
      MOVE_STEPS.map(([heading, steps]) => [h("h3", {}, heading), steps.map(([id, title, help]) =>
        h("label", { class: "step" + (done.has(id) ? " done" : "") },
          h("input", { type: "checkbox", checked: done.has(id), onchange: (e) => {
            e.target.checked ? done.add(id) : done.delete(id);
            e.target.closest(".step").classList.toggle("done", e.target.checked);
            count(); save();
          } }),
          h("span", {}, h("strong", {}, title), h("span", { class: "hint" }, help))))]),
      h("p", { class: "hint" }, "General guidance on Massachusetts tenant rules, not legal advice. Mass Legal Help (masslegalhelp.org) has the details.")));
  count(); countdown();
  dlg.showModal();
}

// ---------- chat ----------
const SUGGESTIONS = ["What's closest to home that takes my 2 cats?", "What can I move into right now with my 2 cats?",
  "What's new since yesterday?", "Anything available now near Jared?", "Draft a message to the landlord of the best match"];

function richText(text) {
  const frag = document.createDocumentFragment();
  // A listing reference is written by the model as #123; it is shown as a described card, never as a number.
  const pattern = /(\(?(?:\*\*)?#(\d+)\b(?:\*\*)?\)?[ \t]*[:–—-]?[ \t]*)|(\*\*[^*\n]+\*\*)|(https?:\/\/[^\s)<>\]]+)/g;
  let last = 0, m;
  while ((m = pattern.exec(text))) {
    frag.append(text.slice(last, m.index));
    if (m[1]) {
      const id = Number(m[2]);
      const known = state.byId[id];
      if (!known) pendingRefs.add(id);
      const distance = known?.distance;
      const lineStart = /(^|\n)[ \t>*•-]*$/.test(text.slice(0, m.index));
      if (!lineStart) {  // mentioned mid-sentence: a small link, so the sentence still reads naturally
        frag.append("(", h("a", { class: "ref", title: known ? known.title : "Show this listing",
          onclick: () => focusListing(id), ondblclick: () => openDetail(id) }, "show it"), ") ");
      } else frag.append(h("a", { class: "ref chip", title: "Show this listing", onclick: () => focusListing(id), ondblclick: () => openDetail(id) },
        h("span", { class: "chip-title" }, known ? known.title : "Listing"),
        known ? h("span", { class: "chip-facts" }, [money(known.match_price ?? known.price) + "/mo", bedsText(known),
          known.baths ? `${known.baths} ba` : "", known.address && known.address.split(",")[0] !== known.town ? known.address.split(",")[0] : "", known.town,
          distance !== undefined ? `${distance} mi away` : ""].filter(Boolean).join(" · ")) : null));
    } else if (m[3]) frag.append(h("strong", {}, m[3].slice(2, -2)));
    else frag.append(h("a", { href: m[4], target: "_blank", rel: "noopener" }, m[4]));
    last = pattern.lastIndex;
  }
  frag.append(text.slice(last));
  return frag;
}

const pendingRefs = new Set();

/** Look up listings mentioned in chat that are not on screen, then redraw those messages. */
async function resolveRefs() {
  const ids = [...pendingRefs].filter((id) => !state.byId[id]);
  pendingRefs.clear();
  if (!ids.length) return;
  try {
    const data = await api("/api/listings?ids=" + ids.join(","));
    for (const l of data.listings) state.byId[l.id] = l;
  } catch (_) { return; }
  for (const el of document.querySelectorAll("#chat-log .msg.assistant[data-raw]")) {
    el.replaceChildren(richText(el.dataset.raw));
  }
  pendingRefs.clear();  // ids that no longer exist stay as a plain "Listing" link
}

function addMessage(role, text) {
  const el = h("div", { class: "msg " + role }, role === "assistant" ? richText(text) : text);
  if (role === "assistant") el.dataset.raw = text;
  $("#chat-log").append(el);
  el.scrollIntoView({ block: "end" });
  return el;
}

function renderSuggestions(show) {
  $("#chat-suggest").replaceChildren(...(show ? SUGGESTIONS.map((s) =>
    h("button", { onclick: () => askAssistant(s) }, s)) : []));
}

async function loadChat() {
  $("#chat-log").replaceChildren();
  let history = [];
  try { history = await api(`/api/chat/${sessionId}`); } catch (_) { /* fresh start */ }
  for (const m of history) addMessage(m.role, m.content);
  resolveRefs();
  if (!history.length) {
    addMessage("assistant", "Hi! I can search your listings, compare places, remember what you're looking for, " +
      "and draft messages to landlords. Tell me what you want in plain words.");
  }
  renderSuggestions(!history.length);
}

let chatBusy = false;
async function askAssistant(text) {
  text = text.trim();
  if (!text || chatBusy) return;
  $("#chat").classList.remove("hidden");
  chatBusy = true;
  $("#chat-send").disabled = true;
  renderSuggestions(false);
  addMessage("user", text);
  const bubble = addMessage("assistant", "");
  const working = h("span", { class: "tool" }, "Thinking…");
  bubble.append(working);
  let answer = "", shown = 0;
  const redraw = () => {
    bubble.replaceChildren(richText(answer), working);
    bubble.scrollIntoView({ block: "end" });
  };
  try {
    const resp = await fetch(`/api/chat/${sessionId}`, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: text }) });
    if (!resp.ok) throw new Error((await resp.json()).detail || resp.statusText);
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === "text") { answer += event.delta; working.textContent = ""; redraw(); }
        else if (event.type === "tool") { working.textContent = event.label + "…"; redraw(); }
        else if (event.type === "filters") {  // the assistant searched: mirror it in the filter bar
          applyFilters(event.filters);
          await loadListings();
          shown = state.listings.length;
          if (state.center) setMap(true);
          $("#content").scrollTo({ top: 0, behavior: "smooth" });
          redraw();
        }
        else if (event.type === "refresh") { loadListings(); loadOverview(); loadTowns(); }
        else if (event.type === "error") addMessage("error", event.message);
      }
    }
  } catch (err) {
    addMessage("error", err.message);
  }
  working.remove();
  bubble.dataset.raw = answer;
  if (answer.trim()) bubble.replaceChildren(richText(answer)); else bubble.remove();
  resolveRefs();
  if (shown && isMobile()) {  // on a phone the results sit behind the assistant sheet
    $("#chat-log").append(h("button", { class: "primary", onclick: () => $("#chat").classList.add("hidden") },
      `View ${shown === 1 ? "this listing" : `these ${shown} listings`} on the map`));
    $("#chat-log").lastChild.scrollIntoView({ block: "end" });
  }
  chatBusy = false;
  $("#chat-send").disabled = false;
}

// ---------- settings ----------
const csv = (list) => (list || []).join(", ");
const uncsv = (text) => text.split(",").map((s) => s.trim()).filter(Boolean);

async function openSettings() {
  let data, runs, quality, cands;
  try { [data, runs, quality, cands] = await Promise.all([api("/api/settings"), api("/api/runs"),
    api("/api/source-quality"), api("/api/candidates")]); }
  catch (err) { toast(err.message); return; }
  const s = data.settings;
  const dlg = $("#settings");
  const field = (label, input, cls = "") => h("label", { class: "field " + cls }, label, input);
  const num = (value, extra = {}) => h("input", { type: "number", value: value ?? "", ...extra });
  const check = (checked) => h("input", { type: "checkbox", checked: !!checked });
  const c = s.criteria;

  const townBoxes = s.towns.map((t) => ({ town: t, box: check(t.enabled) }));
  const newTown = { name: h("input", { placeholder: "Town name" }), zip: h("input", { placeholder: "ZIP", size: 6 }) };
  const f = {
    minPrice: num(c.min_price, { step: 50 }), maxPrice: num(c.max_price, { step: 50 }),
    minBeds: num(c.min_beds, { min: 0, max: 6 }), maxBeds: num(c.max_beds, { min: 0, max: 6 }),
    minBaths: num(c.min_baths, { min: 0, step: 0.5 }), maxAge: num(c.max_age_days, { min: 1 }),
    cats: num(c.cats ? (c.cat_count || 1) : 0, { min: 0, max: 6 }), dogs: check(c.dogs),
    moveIn: h("select", {}, h("option", { value: "any", selected: c.move_in !== "asap" }, "No rush"),
      h("option", { value: "asap", selected: c.move_in === "asap" }, "As soon as possible")),
    home: h("input", { class: "wide", value: c.home?.address || "", placeholder: "Your current address, e.g. 12 Main St, Lowell" }),
    maxMiles: num(c.max_miles || 0, { min: 0, max: 50, step: 1 }),
    must: h("input", { class: "wide", value: csv(c.must_have), placeholder: "e.g. parking, first floor" }),
    nice: h("input", { class: "wide", value: csv(c.nice_to_have) }),
    exclude: h("input", { class: "wide", value: csv(c.exclude) }),
    notes: h("input", { class: "wide", value: c.notes, placeholder: "Anything else the assistant should know" }),
    cl: check(s.sources.craigslist.enabled), clRadius: num(s.sources.craigslist.radius_miles, { min: 1, max: 30 }),
    clDetail: num(s.sources.craigslist.detail_fetch_limit, { min: 0, max: 100 }),
    rc: check(s.sources.rentcom.enabled), rcPages: num(s.sources.rentcom.pages_per_town, { min: 1, max: 5 }),
    watch: check(s.sources.watch.enabled),
    rcast: check(s.sources.rentcast?.enabled), rcastHunt: num(s.sources.rentcast?.max_requests_per_hunt, { min: 1, max: 200 }),
    rcastMonth: num(s.sources.rentcast?.max_requests_per_month, { min: 0 }),
    rcastHours: num(s.sources.rentcast?.hours_between_checks, { min: 1 }),
    mail: check(s.sources.mail?.enabled), mailSenders: h("input", { class: "wide", value: csv(s.sources.mail?.senders || []) }),
    mailKeep: num(s.sources.mail?.keep_days, { min: 1 }),
    sched: check(s.schedule.enabled), interval: num(s.schedule.interval_hours, { min: 0.5, step: 0.5 }),
    quick: num(s.schedule.quick_minutes ?? 30, { min: 0, step: 5 }),
    quietStart: num(s.schedule.quiet_start, { min: 0, max: 23 }), quietEnd: num(s.schedule.quiet_end, { min: 0, max: 23 }),
    minScore: num(s.notify.min_score, { min: 0, max: 100 }),
    webhook: h("input", { class: "wide", value: s.notify.webhook_url, placeholder: "https://ntfy.sh/your-private-topic or a Discord/Slack webhook" }),
    aiUrl: h("input", { value: s.ai.base_url, size: 28 }),
    aiModel: h("select", {}, [...new Set([s.ai.model, ...data.ai.models])].map((m) => h("option", { value: m, selected: m === s.ai.model }, m))),
    aiCtx: num(s.ai.num_ctx, { min: 4096, step: 4096 }), aiThink: check(s.ai.think),
  };

  const watchList = h("div", {});
  const drawWatches = (watches) => watchList.replaceChildren(...watches.map((w) => {
    const [kind, stateName] = WATCH_STATES[w.state] || ["", w.last_checked ? "Read before update" : "Not read yet"];
    const good = w.last_success ? `last good check ${ago(w.last_success)}` : (w.state ? "no good check yet" : "");
    const useBrowser = h("input", { type: "checkbox", checked: !!w.render, onchange: async (e) => {
      try { drawWatches(await api(`/api/watches/${w.id}`, { method: "PATCH", body: { render: e.target.checked } })); }
      catch (err) { toast(err.message); e.target.checked = !e.target.checked; }
    } });
    return h("div", { class: "row watch" },
      h("span", { class: "badge " + kind }, stateName),
      h("span", { class: "grow" }, w.label ? `${w.label}: ` : "", h("a", { href: w.url, target: "_blank", rel: "noopener" }, w.url),
        h("div", { class: "hint" }, [w.last_status || "will be read on the next hunt", good].filter(Boolean).join(" · "))),
      h("label", { title: "Load this page in a headless browser, for pages that build their listings with JavaScript" }, useBrowser, "Use browser"),
      h("button", { class: "link", onclick: async () => drawWatches(await api(`/api/watches/${w.id}`, { method: "DELETE" })) }, "Remove"));
  }));
  drawWatches(data.watches);
  const newWatch = { url: h("input", { placeholder: "https://… page that lists vacancies", size: 40 }), label: h("input", { placeholder: "Label (optional)" }),
    render: check(false) };
  const rc = data.rentcast, ml = data.mail;

  const candidateList = h("div", {});
  const newCand = { url: h("input", { placeholder: "A property manager's site or vacancy page", size: 40 }) };
  const drawCands = (list) => candidateList.replaceChildren(...list.filter((c) => c.decision === "pending").map((c) => {
    const [kind, stateName] = WATCH_STATES[c.state] || ["", "Not tested"];
    const useBrowser = h("input", { type: "checkbox", checked: !!c.render });
    const act = (path, label) => h("button", { class: path === "approve" ? "primary" : "link", onclick: async (e) => {
      const button = e.target; button.disabled = true;
      if (path === "test") button.textContent = "Testing…";
      try {
        const out = await api(`/api/candidates/${c.id}/${path}`, { method: "POST", body: path === "test" ? { render: useBrowser.checked } : {} });
        if (path === "approve") { drawWatches(out.watches); drawCands(out.candidates); toast("Watching it from the next hunt"); }
        else drawCands(path === "test" ? await api("/api/candidates") : out);
      } catch (err) { toast(err.message); button.disabled = false; if (path === "test") button.textContent = label; }
    } }, label);
    return h("div", { class: "row watch" },
      h("span", { class: "badge " + kind }, stateName),
      h("span", { class: "grow" }, c.label ? `${c.label}: ` : "", h("a", { href: c.url, target: "_blank", rel: "noopener" }, c.url),
        h("div", { class: "hint" }, [c.origin && `from ${c.origin}`, c.note, c.status,
          c.tested_at ? `${c.in_towns} in your towns, ${c.elsewhere} elsewhere · tested ${ago(c.tested_at)}` : ""].filter(Boolean).join(" · "))),
      h("label", { title: "Test it in the headless browser" }, useBrowser, "Browser"),
      act("test", c.tested_at ? "Test again" : "Test"),
      c.state === "ok" || c.state === "empty" ? act("approve", "Watch") : null,
      act("dismiss", "Dismiss"));
  }));
  drawCands(cands);

  const newPlace = { name: h("input", { placeholder: "Name, e.g. Mom" }), where: h("input", { placeholder: "Town or address", size: 28 }) };
  const collect = () => {
    for (const { town, box } of townBoxes) town.enabled = box.checked;
    Object.assign(s.criteria, {
      min_price: +f.minPrice.value || 0, max_price: +f.maxPrice.value || 0,
      min_beds: +f.minBeds.value || 0, max_beds: +f.maxBeds.value || 0, min_baths: +f.minBaths.value || 0,
      max_age_days: +f.maxAge.value || 30, cats: +f.cats.value > 0, cat_count: Math.max(1, +f.cats.value || 1),
      dogs: f.dogs.checked, move_in: f.moveIn.value, max_miles: Math.max(0, +f.maxMiles.value || 0),
      must_have: uncsv(f.must.value), nice_to_have: uncsv(f.nice.value), exclude: uncsv(f.exclude.value),
      notes: f.notes.value.trim(),
    });
    Object.assign(s.sources.craigslist, { enabled: f.cl.checked, radius_miles: +f.clRadius.value || 4, detail_fetch_limit: +f.clDetail.value || 0 });
    Object.assign(s.sources.rentcom, { enabled: f.rc.checked, pages_per_town: +f.rcPages.value || 1 });
    s.sources.watch.enabled = f.watch.checked;
    if (s.sources.rentcast) Object.assign(s.sources.rentcast, { enabled: f.rcast.checked,
      max_requests_per_hunt: Math.max(1, +f.rcastHunt.value || 8), max_requests_per_month: Math.max(0, +f.rcastMonth.value || 0),
      hours_between_checks: Math.max(1, +f.rcastHours.value || 168) });
    if (s.sources.mail) Object.assign(s.sources.mail, { enabled: f.mail.checked, senders: uncsv(f.mailSenders.value),
      keep_days: Math.max(1, +f.mailKeep.value || 21) });
    Object.assign(s.schedule, { enabled: f.sched.checked, interval_hours: Math.max(0.5, +f.interval.value || 4),
      quick_minutes: +f.quick.value > 0 ? Math.max(10, +f.quick.value) : 0,
      quiet_start: +f.quietStart.value || 0, quiet_end: +f.quietEnd.value || 0 });
    Object.assign(s.notify, { min_score: +f.minScore.value || 0, webhook_url: f.webhook.value.trim() });
    Object.assign(s.ai, { base_url: f.aiUrl.value.trim(), model: f.aiModel.value, num_ctx: +f.aiCtx.value || 16384, think: f.aiThink.checked });
    return s;
  };
  const save = async () => {
    const body = collect();
    if (body.criteria.min_price > body.criteria.max_price) { toast("Minimum rent is above maximum rent"); return; }
    if (body.criteria.min_beds > body.criteria.max_beds) { toast("Minimum beds is above maximum beds"); return; }
    try {
      await api("/api/settings", { method: "PUT", body });
      dlg.close();
      toast("Settings saved");
      loadTowns(); loadListings(); loadOverview();
    } catch (err) { toast(err.message); }
  };

  dlg.replaceChildren(
    h("div", { class: "dlg-head" }, h("h2", {}, "Settings"), h("button", { onclick: () => dlg.close() }, "Close")),
    h("div", { class: "dlg-body set" },
      h("h3", {}, "Towns"),
      h("p", { class: "hint" }, c.home?.lat != null ? "Listings are scored by distance from home, so town order doesn't matter." : "Towns earlier in the list score slightly higher."),
      h("div", { class: "towns" }, townBoxes.map(({ town, box }) => h("label", {}, box, town.name))),
      h("div", { class: "row" }, newTown.name, newTown.zip, h("button", { onclick: async () => {
        try {
          collect();
          await api("/api/settings", { method: "PUT", body: s });
          await api("/api/towns", { method: "POST", body: { name: newTown.name.value, zip: newTown.zip.value } });
          openSettings();
        } catch (err) { toast(err.message); }
      } }, "Add town")),

      h("h3", {}, "What you're looking for"),
      h("div", { class: "row" }, field("Min rent $", f.minPrice), field("Max rent $", f.maxPrice),
        field("Min beds (0 = studio)", f.minBeds), field("Max beds", f.maxBeds), field("Min baths", f.minBaths),
        field("Ignore posts older than (days)", f.maxAge)),
      h("div", { class: "row" }, field("I need to move", f.moveIn), field("Cats coming with me (0 = none)", f.cats),
        h("label", {}, f.dogs, "Must allow dogs")),
      h("div", { class: "row" }, field("Where I live now", f.home, "wide-field"), field("Stay within (miles, 0 = any)", f.maxMiles),
        h("button", { onclick: async () => {
          try {
            collect();
            await api("/api/settings", { method: "PUT", body: s });
            const { home } = await api("/api/home", { method: "PUT", body: { where: f.home.value } });
            toast(home.label ? `Home set: ${home.label}` : "Home cleared");
            openSettings(); loadOverview(); loadListings();
          } catch (err) { toast(err.message); }
        } }, "Set home")),
      h("p", { class: "hint" }, c.home?.label
        ? `Measuring from ${c.home.label}. Closer listings score higher, and each one shows how far it is from home.`
        : "Set your address and listings closer to it score higher (instead of by town order)."),
      h("div", { class: "row" }, field("Must have (comma separated; listings that don't mention these are dropped)", f.must, "wide-field")),
      h("div", { class: "row" }, field("Nice to have (raises the score)", f.nice, "wide-field")),
      h("div", { class: "row" }, field("Exclude listings that mention", f.exclude, "wide-field")),
      h("div", { class: "row" }, field("Notes for the assistant", f.notes, "wide-field")),

      h("h3", {}, "Sources"),
      h("div", { class: "row" }, h("label", {}, f.cl, "Craigslist"), field("Radius around each town (miles)", f.clRadius),
        field("Full posts to read per hunt", f.clDetail)),
      h("div", { class: "row" }, h("label", {}, f.rc, "Rent.com"), field("Result pages per town", f.rcPages)),
      rc ? [h("div", { class: "row" }, h("label", {}, f.rcast, "RentCast (paid API, optional)"),
          field("Requests per hunt, at most", f.rcastHunt), field("Requests per month, at most", f.rcastMonth),
          field("Hours between checks of a town", f.rcastHours)),
        h("p", { class: "hint" + (f.rcast.checked && !rc.key_present ? " trouble" : "") },
          (rc.key_present ? "API key found. " : `No API key: set ${rc.key_env} in the environment or the .env file, then restart RentHunt. `) +
          `${rc.used} of ${rc.monthly_budget} requests used since ${rc.period_start}. Each town costs one request per check.`)] : null,
      ml ? [h("div", { class: "row" }, h("label", {}, f.mail, "Email alerts (Zillow, Apartments.com and others)"),
          field("Keep a listing for (days after its last alert)", f.mailKeep)),
        h("div", { class: "row" }, field("Read alerts from these senders", f.mailSenders, "wide-field")),
        h("p", { class: "hint" + (f.mail.checked && !ml.ready ? " trouble" : "") },
          (ml.ready ? `Mailbox sign-in found (${ml.via}). ` : ml.token_missing ? "The Google token file named in the settings is missing. " : `No mailbox sign-in: set ${ml.user_env} and ${ml.password_env} in the .env file, then restart RentHunt. `) +
          "Save a search on each site and have it email you; your local model reads the alerts. The mailbox is only read, never changed." +
          (ml.last_note ? ` Last check: ${ml.last_note}.` : ""))] : null,
      h("div", { class: "row" }, h("label", {}, f.watch, "Watched pages"),
        h("span", { class: "hint" }, "Any page that lists vacancies (a property manager, a housing authority). Listings the page states in a structured form are read directly; otherwise your local model reads it.")),
      watchList,
      h("div", { class: "row" }, newWatch.url, newWatch.label, h("label", {}, newWatch.render, "Use browser"), h("button", { onclick: async () => {
        try {
          drawWatches(await api("/api/watches", { method: "POST", body: { url: newWatch.url.value, label: newWatch.label.value, render: newWatch.render.checked } }));
          newWatch.url.value = newWatch.label.value = ""; newWatch.render.checked = false;
        } catch (err) { toast(err.message); }
      } }, "Watch page")),
      h("h3", {}, "What each source brings"),
      h("p", { class: "hint" }, "Unique = homes no other source lists. A source with many listings but few unique ones mostly repeats the others."),
      h("div", { class: "table-wrap" }, h("table", { class: "quality" },
        h("tr", {}, ["Source", "Listed", "Unique", "Matches", "Unique matches", "Unverified", "Last good read"].map((t) => h("th", {}, t))),
        quality.map((q) => h("tr", { class: q.enabled ? "" : "muted" },
          h("td", {}, q.label, q.problem ? h("div", { class: "hint trouble" }, q.problem) : null),
          h("td", {}, q.parsed), h("td", {}, h("strong", {}, q.unique)), h("td", {}, q.matches),
          h("td", {}, h("strong", {}, q.unique_matches)), h("td", {}, q.unverified || ""),
          h("td", {}, q.last_success ? ago(q.last_success) : "never"))))),

      h("h3", {}, "Pages to consider watching"),
      h("p", { class: "hint" }, "Test a page to see what a hunt would read from it (robots.txt is checked first). Nothing is read on a schedule until you press Watch."),
      candidateList,
      h("div", { class: "row" }, newCand.url, h("button", { onclick: async () => {
        try { await api("/api/candidates", { method: "POST", body: { url: newCand.url.value } }); newCand.url.value = ""; drawCands(await api("/api/candidates")); }
        catch (err) { toast(err.message); }
      } }, "Add page"), h("button", { title: "Read this one page and propose the vacancy-list links on it", onclick: async (e) => {
        e.target.disabled = true; e.target.textContent = "Looking…";
        try {
          const found = await api("/api/candidates/discover", { method: "POST", body: { url: newCand.url.value } });
          toast(found.length ? `Found ${found.length} page${found.length === 1 ? "" : "s"} to consider` : "No vacancy-list links found on that page");
          drawCands(await api("/api/candidates"));
        } catch (err) { toast(err.message); }
        e.target.disabled = false; e.target.textContent = "Find vacancy pages on this site";
      } }, "Find vacancy pages on this site")),
      data.browser === false ? h("p", { class: "hint" }, "“Use browser” needs the optional browser (Playwright), which is not installed here. The README has the two commands.") : null,

      h("h3", {}, "People and places to be near"),
      h("p", { class: "hint" }, "Each one adds a distance badge to every listing, a marker with 2- and 5-mile rings on the map, and a “Closest to…” sort. Only you see these."),
      (s.places || []).map((place) => h("div", { class: "row" }, h("strong", {}, place.name), h("span", { class: "muted" }, place.label),
        h("button", { class: "link", onclick: async () => {
          try { collect(); await api("/api/settings", { method: "PUT", body: s });
            await api("/api/places/" + encodeURIComponent(place.name), { method: "DELETE" }); openSettings(); loadOverview(); }
          catch (err) { toast(err.message); } } }, "Remove"))),
      h("div", { class: "row" }, newPlace.name, newPlace.where, h("button", { onclick: async () => {
        try {
          collect();
          await api("/api/settings", { method: "PUT", body: s });
          await api("/api/places", { method: "POST", body: { name: newPlace.name.value, where: newPlace.where.value } });
          openSettings(); loadOverview();
        } catch (err) { toast(err.message); }
      } }, "Add")),

      h("h3", {}, "Schedule"),
      h("div", { class: "row" }, h("label", {}, f.sched, "Hunt automatically"), field("Every (hours)", f.interval),
        field("Quick check of Craigslist, watched pages and email every (minutes, 0 = off)", f.quick),
        field("Quiet from (hour, 0–23)", f.quietStart), field("Quiet until (hour)", f.quietEnd)),
      h("p", { class: "hint" }, "Automatic hunts run while RentHunt itself is running."),

      h("h3", {}, "Alerts"),
      h("div", { class: "row" }, field("Alert me about new matches scoring at least", f.minScore)),
      h("div", { class: "row" }, field("Push alerts to (leave empty for in-app only)", f.webhook, "wide-field"),
        h("button", { onclick: async () => {
          try { await api("/api/notify/test", { method: "POST", body: { url: f.webhook.value.trim() } }); toast("Test alert sent"); }
          catch (err) { toast(err.message); }
        } }, "Send a test")),

      h("h3", {}, "Assistant (local model)"),
      h("p", { class: "hint" }, data.ai.ok ? `Connected to Ollama, ${data.ai.models.length} models installed.` : `Not connected: ${data.ai.error}`),
      h("div", { class: "row" }, field("Ollama address", f.aiUrl), field("Model", f.aiModel), field("Context size (tokens)", f.aiCtx),
        h("label", {}, f.aiThink, "Let the model think first (slower)")),

      h("h3", {}, "Recent hunts"),
      runs.length ? runs.slice(0, 8).map((r) => h("details", {},
        h("summary", {}, `${new Date(r.started_at).toLocaleString()} · ${r.trigger} · ${r.status}` +
          (r.summary.new !== undefined ? ` · ${r.summary.new} new listings, ${r.summary.new_matches} alerts` : "")),
        runProblems(r.summary).map((line) => h("p", { class: "hint trouble" }, "Not checked: " + line)),
        h("pre", { class: "log" }, r.log || "(still running)"))) : h("p", { class: "hint" }, "No hunts yet.")),
    h("div", { class: "dlg-foot" }, h("button", { onclick: () => dlg.close() }, "Cancel"), h("button", { class: "primary", onclick: save }, "Save")));
  if (!dlg.open) dlg.showModal();
}

function renderTowns(towns) {
  const select = $("#f-town");
  if ([...select.options].slice(1).map((o) => o.value).join("|") === towns.join("|")) return;
  const current = select.value;
  select.replaceChildren(h("option", { value: "" }, "All towns"), ...towns.map((t) => h("option", { value: t }, t)));
  select.value = towns.includes(current) ? current : "";
}
const loadTowns = () => loadOverview();

// ---------- sign in (for visitors arriving over the public address) ----------
function openLogin() {
  const dlg = $("#login");
  const password = h("input", { type: "password", placeholder: "Admin password", autocomplete: "current-password" });
  dlg.replaceChildren(h("form", { onsubmit: async (e) => {
    e.preventDefault();
    try {
      await api("/api/login", { method: "POST", body: { password: password.value } });
      location.reload();
    } catch (err) { toast(err.message); }
  } },
    h("h2", {}, "Sign in"),
    h("p", { class: "hint" }, "Visitors can browse listings. Signing in unlocks the assistant, settings and tracking."),
    password,
    h("div", { class: "row", style: "display:flex;gap:8px;justify-content:flex-end" },
      h("button", { type: "button", onclick: () => dlg.close() }, "Cancel"), h("button", { class: "primary" }, "Sign in"))));
  dlg.showModal();
  password.focus();
}

async function start() {
  try { Object.assign(state, await api("/api/me")); } catch (_) { /* treated as a visitor */ }
  document.body.classList.toggle("visitor", !state.admin);
  const login = $("#btn-login");
  login.hidden = state.local;
  login.textContent = state.admin ? "Sign out" : "Sign in";
  login.onclick = state.admin
    ? async () => { await api("/api/logout", { method: "POST" }); location.reload(); }
    : openLogin;
  await loadOverview();
  loadListings();
  if (isMobile()) $("#chat").classList.add("hidden");
  if (state.admin) {
    loadChat();
    fetch("/api/chat-warm", { method: "POST" }).catch(() => {});  // load the model before the first question
  }
  setInterval(loadOverview, 5000);
}

// ---------- wiring ----------
$("#btn-hunt").onclick = async () => {
  try {
    const { started } = await api("/api/hunt", { method: "POST" });
    toast(started ? "Hunt started. This takes a couple of minutes." : "A hunt is already running.");
    loadOverview();
  } catch (err) { toast(err.message); }
};
$("#btn-map").onclick = () => setMap(!state.mapOn);
$("#btn-settings").onclick = openSettings;
$("#btn-move").onclick = openMovePlan;
const isMobile = () => window.matchMedia("(max-width: 900px)").matches;
$("#btn-chat").onclick = () => $("#chat").classList.toggle("hidden");
$("#chat-close").onclick = () => $("#chat").classList.add("hidden");
$("#btn-seen").onclick = async () => { await api("/api/listings/mark-seen", { method: "POST" }); loadListings(); loadOverview(); };
$("#chat-new").onclick = async () => { await api(`/api/chat/${sessionId}`, { method: "DELETE" }); loadChat(); };
$("#chat-form").onsubmit = (e) => {
  e.preventDefault();
  const input = $("#chat-input");
  const text = input.value;
  if (chatBusy || !text.trim()) return;
  input.value = "";
  askAssistant(text);
};
$("#chat-input").onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("#chat-form").requestSubmit(); }
};
let filterTimer;
const reloadSoon = (delay = 250) => { clearTimeout(filterTimer); filterTimer = setTimeout(loadListings, delay); };
for (const id of ["f-text", "f-town", "f-beds", "f-max", "f-source", "f-sort", "f-radius"]) {
  $("#" + id).addEventListener("input", () => reloadSoon());
}
$("#f-near").addEventListener("input", () => reloadSoon(900));  // wait for the typing to stop before looking a street up
for (const id of ["f-now", "f-cats"]) {
  $("#" + id).onclick = (e) => { setToggle(e.currentTarget, e.currentTarget.getAttribute("aria-pressed") !== "true"); loadListings(); };
}
$("#btn-smart").onclick = smartSearch;
$("#f-text").addEventListener("keydown", (e) => {
  // A full sentence is handed to the assistant; a word or two stays a plain text search.
  if (e.key === "Enter" && state.admin && e.target.value.trim().split(/\s+/).length >= 3) { e.preventDefault(); smartSearch(); }
});

start();
