// Visa Guide: loads a list of destinations, then the data file for the chosen one.
// To add a new destination: create data/<id>.json in the same format as data/uk.json,
// then add it to data/destinations.json (with its "region"). No code changes needed: the start page map
// colours it automatically (destinations made of several places also need a line in _destinationShapes, map-names.json).

const els = {
  destination: document.getElementById("destination"),
  search: document.getElementById("search"),
  filters: document.getElementById("filters"),
  results: document.getElementById("results"),
  count: document.getElementById("count"),
  summary: document.getElementById("summary"),
  checked: document.getElementById("checked"),
  sources: document.getElementById("sources"),
  transit: document.getElementById("transit"),
  map: document.getElementById("map"),
  tip: document.getElementById("tip"),
  caption: document.querySelector(".map-wrap figcaption"),
};

let world = null;           // map shapes, loaded once
let mapNames = {};          // map shape name -> passport name (data/map-names.json)
let picked = null;          // passport chosen by clicking the map
let lastSearch = "";        // what the search box held, kept when switching destination
let lastPicked = null;      // passport picked on the map, kept when switching destination

let data = null;            // the currently loaded destination file (null = start page coverage map)
let destinations = [];      // data/destinations.json
let activeStatus = null;    // null = show all
let aliases = {};           // other names for each passport, from data/aliases.json
let codes = {};             // three-letter passport codes, from data/codes.json

// Lower-case and strip accents, so "côte" matches "cote".
const norm = t => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
// True if any word in the name starts with the query ("uk" matches "Ukraine", not "Gurkha").
const wordStart = (name, q) => (" " + norm(name).replace(/[()\-]/g, " ")).includes(" " + q);

async function start() {
  // Data files change often: "no-cache" makes the browser check for a newer copy each visit,
  // so files updated together (e.g. a renamed passport) never mix old and new versions.
  const fresh = { cache: "no-cache" };
  const list = await fetch("data/destinations.json", fresh).then(r => r.json());
  aliases = await fetch("data/aliases.json", fresh).then(r => r.json()).catch(() => ({}));
  codes = await fetch("data/codes.json", fresh).then(r => r.json()).catch(() => ({}));
  mapNames = await fetch("data/map-names.json", fresh).then(r => r.json()).catch(() => ({}));
  const topo = await fetch("data/world-50m.json").then(r => r.json());
  world = topojson.feature(topo, topo.objects.countries).features
    .filter(f => f.properties.name !== "Antarctica");
  world = splitShapes(world, mapNames._splitShapes || {});
  // The dropdown is grouped by continent ("region" in destinations.json), each group sorted A-Z.
  // A destination with no region goes in an "Other" group at the end.
  // The first option, "World map", is the start page: a map of every destination covered so far.
  destinations = list.destinations;
  els.destination.append(new Option("World map: all destinations", ""));
  const regions = ["Asia", "Americas", "Europe", "Africa", "Oceania"];
  const sorted = [...list.destinations].sort((a, b) => a.name.localeCompare(b.name));
  for (const r of [...regions, "Other"]) {
    const items = sorted.filter(d => (regions.includes(d.region) ? d.region : "Other") === r);
    if (!items.length) continue;
    const group = document.createElement("optgroup");
    group.label = r;
    for (const d of items) group.append(new Option(d.name, d.id));
    els.destination.append(group);
  }
  // Each destination has its own link, e.g. /visaguide/#jp opens Japan; no "#..." opens the start page.
  els.destination.addEventListener("change", () => {
    const id = els.destination.value;
    history.pushState(null, "", id ? "#" + id : location.pathname + location.search);
    route();
  });
  window.addEventListener("popstate", route);
  els.search.addEventListener("input", () => { if (data) render(); });
  route();
}

// Show the destination named in the link (#id), or the coverage map if there is none.
function route() {
  const d = destinations.find(d => d.id === location.hash.slice(1));
  els.destination.value = d ? d.id : "";
  if (d) load(d.file); else showCoverage();
}

async function load(file) {
  const loaded = await fetch(file, { cache: "no-cache" }).then(r => r.json());
  if (destinations.find(d => d.id === els.destination.value)?.file !== file) return;  // picked another one meanwhile
  data = loaded;
  // Keep the passport search from the previous destination, so visitors don't have to type it again.
  picked = lastPicked && data.entries.some(e => e.passport === lastPicked) ? lastPicked : null;
  els.search.value = picked || lastSearch;
  els.search.disabled = false;
  els.search.placeholder = "Type a country/territory/issuing authority, e.g. Japan";
  document.querySelector("main").classList.remove("overview");
  els.caption.textContent = "Click a country to see its details below. Click it again to clear.";
  activeStatus = null;
  els.summary.textContent = data.summary;
  els.checked.textContent = `Last checked: ${data.lastChecked}.`;
  els.transit.innerHTML = data.transitNote || "";   // written by us in the data file
  els.sources.innerHTML = "";
  for (const s of data.sources) {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = s.url; a.textContent = s.title; a.target = "_blank"; a.rel = "noopener";
    li.append(a); els.sources.append(li);
  }
  renderFilters();
  drawMap();
  render();
}

// Some map shapes include overseas parts (France's includes French Guiana, Martinique, ...).
// Split those parts off as shapes of their own, named in map-names.json (_splitShapes).
function splitShapes(features, rules) {
  const out = [];
  for (const f of features) {
    const boxes = rules[f.properties.name];
    if (!boxes || f.geometry.type !== "MultiPolygon") { out.push(f); continue; }
    const parts = {};   // new shape name -> polygons
    const rest = [];
    for (const poly of f.geometry.coordinates) {
      const [lon, lat] = poly[0][0];
      const name = Object.keys(boxes).find(n => n !== "_about" &&
        lon >= boxes[n][0] && lon <= boxes[n][1] && lat >= boxes[n][2] && lat <= boxes[n][3]);
      if (name) (parts[name] = parts[name] || []).push(poly); else rest.push(poly);
    }
    out.push({ ...f, geometry: { type: "MultiPolygon", coordinates: rest } });
    for (const [name, polys] of Object.entries(parts))
      out.push({ type: "Feature", properties: { name }, geometry: { type: "MultiPolygon", coordinates: polys } });
  }
  return out;
}

// ---------- Start page: coverage map ----------
// Covered destinations are coloured, everything else stays grey. Click a coloured place to open it.
const COVERED = "#2f6fd6";

// Which map shapes belong to a destination: listed in map-names.json (_destinationShapes) for
// destinations made of several places (e.g. the Schengen area), otherwise the shape with the same name.
function shapesFor(d) {
  const listed = (mapNames._destinationShapes || {})[d.id];
  if (listed) return listed;
  const labels = mapNames._mapLabels || {};
  return world.map(f => f.properties.name).filter(n => n === d.name || labels[n] === d.name);
}

function showCoverage() {
  data = null;
  picked = null;
  const byShape = {};
  for (const d of destinations) for (const s of shapesFor(d)) byShape[s] = d;
  // Places covered by another destination's page, e.g. Cyprus -> Europe (Schengen area).
  for (const [shape, c] of Object.entries(mapNames._coverageLabels || {})) {
    const d = destinations.find(d => d.id === c.destination);
    if (d) byShape[shape] = d;
  }
  const main = document.querySelector("main");
  main.classList.add("overview");
  main.classList.remove("searching");
  els.search.value = "";
  els.search.disabled = true;
  els.search.placeholder = "Choose a destination first";
  els.summary.textContent = `This guide covers ${destinations.length} destinations, coloured on the map. ` +
    "Click one, or choose it from the Destination list, to see which passports need a visa.";
  els.filters.innerHTML = `<span class="chip legend" style="--c:${COVERED}"><span class="dot"></span>Covered (${destinations.length})</span>` +
    `<span class="chip legend" style="--c:#c9ced6"><span class="dot"></span>Not covered yet</span>`;
  els.caption.textContent = "Click a coloured country or territory to open its visa guide.";
  drawShapes((f, el) => {
    const d = byShape[f.properties.name];
    el.dest = d;
    if (d) el.style.fill = COVERED; else el.classList.add("nodata");
    el.addEventListener("click", () => { if (d) { els.destination.value = d.id; els.destination.dispatchEvent(new Event("change")); } });
  }, true);
}

// ---------- Map ----------
function passportFor(shapeName) {
  const name = mapNames[shapeName] || shapeName;
  return data.entries.find(e => e.passport === name ||
    (aliases[e.passport] || []).includes(name));
}

function drawMap() {
  drawShapes((f, p) => {
    const entry = passportFor(f.properties.name);
    p.entry = entry;
    if (!entry) p.classList.add("nodata");
    else p.style.fill = data.statuses[entry.status].colour;
    if (f.properties.name === data.destination) p.classList.add("dest");
    p.addEventListener("click", () => {
      if (!entry) return;
      picked = picked === entry.passport ? null : entry.passport;
      els.search.value = picked || "";
      render();
    });
  });
}

// Draws every map shape and lets setup(feature, element) colour it and handle clicks.
// coverage = true on the start page, where small places get a dot whenever they are covered.
function drawShapes(setup, coverage) {
  const w = 960, h = 470;
  // Centre the map on 11°E so the edge falls in the Bering Strait: all of Russia stays on the right.
  const projection = d3.geoNaturalEarth1().rotate([-11, 0]).fitSize([w, h], { type: "FeatureCollection", features: world });
  const path = d3.geoPath(projection);
  const svg = els.map;
  svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
  svg.innerHTML = "";
  for (const f of world) {
    const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", path(f));
    p.shapeName = f.properties.name;
    setup(f, p);
    p.addEventListener("mousemove", ev => showTip(ev, p));
    p.addEventListener("mouseleave", () => els.tip.hidden = true);
    svg.append(p);
  }
  // Places too small to click get a dot, nudged slightly (dx, dy in map pixels) so neighbours don't overlap.
  const dots = [
    { shape: "Hong Kong", dx: 2, dy: -0.5 },
    { shape: "Macao", dx: -2, dy: 1 },
    { shape: "Singapore", dx: 0, dy: 0 },
  ];
  const ns = "http://www.w3.org/2000/svg";
  for (const d of dots) {
    const f = world.find(f => f.properties.name === d.shape);
    if (!f) continue;
    const g = document.createElementNS(ns, "g");
    g.shapeName = d.shape;
    const [x, y] = projection(d3.geoCentroid(f));
    g.innerHTML = `<circle cx="${x + d.dx}" cy="${y + d.dy}" r="3"/>`;
    const c = g.querySelector("circle");
    if (coverage) {
      setup(f, g);
      if (!g.dest) continue;
      c.style.fill = COVERED;
    } else {
      const entry = passportFor(d.shape);
      if (!entry) continue;
      c.style.fill = data.statuses[entry.status].colour;
      g.entry = entry;
      if (d.shape === data.destination) g.classList.add("dest");
      g.addEventListener("click", () => {
        picked = picked === entry.passport ? null : entry.passport;
        els.search.value = picked || "";
        render();
      });
    }
    g.setAttribute("class", "dot");
    g.addEventListener("mousemove", ev => showTip(ev, g));
    g.addEventListener("mouseleave", () => els.tip.hidden = true);
    svg.append(g);
  }
}

function showTip(ev, p) {
  const box = els.map.parentElement.getBoundingClientRect();
  els.tip.style.left = (ev.clientX - box.left) + "px";
  els.tip.style.top = (ev.clientY - box.top) + "px";
  els.tip.hidden = false;
  if (!data) {   // start page: name the destination, e.g. "Germany: Europe (Schengen area)"
    const label = (mapNames._mapLabels || {})[p.shapeName] || p.shapeName;
    const d = p.dest;
    const own = (mapNames._coverageLabels || {})[p.shapeName];
    els.tip.textContent = own && d ? `${own.label}, click to open`
      : !d ? `${label}: not covered yet`
      : (d.name === label ? `${label}: click to open` : `${label}: ${d.name}, click to open`);
    return;
  }
  const e = p.entry;
  // The map shows its own shape names (e.g. "United States of America", "Dem. Rep. Congo"), except for
  // deliberate renames in _mapLabels. Territories add their sovereign: "Greenland (Denmark)", "Jersey (United Kingdom)".
  const labels = mapNames._mapLabels || {};
  const territory = e && mapNames[p.shapeName] && !(mapNames._sameCountry || []).includes(p.shapeName) && !labels[p.shapeName];
  const sovereign = e && ((mapNames._shortNames || {})[e.passport] || displayName(e));
  const name = labels[p.shapeName] || (territory ? `${p.shapeName} (${sovereign})` : p.shapeName);
  els.tip.textContent = e ? `${name}: ${data.statuses[e.status].label}` : `${name}: no data`;
}

// Fade countries hidden by the search or the status buttons.
function updateMap(shown) {
  const visible = new Set(shown.map(e => e.passport));
  for (const p of els.map.children) {
    p.classList.toggle("faded", !!p.entry && !visible.has(p.entry.passport));
    p.classList.toggle("picked", !!p.entry && p.entry.passport === picked);
  }
}

function renderFilters() {
  els.filters.innerHTML = "";
  for (const [key, s] of Object.entries(data.statuses)) {
    const n = data.entries.filter(e => e.status === key).length;
    const b = document.createElement("button");
    b.className = "chip";
    b.style.setProperty("--c", s.colour);
    b.title = s.description;
    b.setAttribute("aria-pressed", "false");
    b.innerHTML = `<span class="dot"></span>${s.label} (${n})`;
    b.addEventListener("click", () => {
      activeStatus = activeStatus === key ? null : key;
      for (const c of els.filters.children) c.setAttribute("aria-pressed", "false");
      if (activeStatus) b.setAttribute("aria-pressed", "true");
      render();
    });
    els.filters.append(b);
  }
}

function render() {
  lastSearch = els.search.value;
  const q = norm(els.search.value);
  const names = e => [e.passport, ...(aliases[e.passport] || [])];
  // Exact other-name hits (e.g. "USA", "UAE") go first, then any word starting with what was typed.
  const exact = e => q && names(e).slice(1).some(n => norm(n) === q);
  // Typing a three-letter passport code ("GBR", "CHN") also finds every passport that uses it:
  // its own first (rank 2), then ones that share it (rank 1).
  const codeRank = e => { const i = codeList(e).indexOf(q); return i < 0 ? 0 : i === 0 ? 2 : 1; };
  const shown = data.entries
    .filter(e => (!activeStatus || e.status === activeStatus) &&
                 (picked && els.search.value === picked ? e.passport === picked
                   : !q || codeRank(e) || names(e).some(n => wordStart(n, q))))
    .sort((a, b) => codeRank(b) - codeRank(a) || exact(b) - exact(a));

  if (picked && els.search.value !== picked) picked = null;
  lastPicked = picked;
  // While searching, show the matching cards above the map and hide the status buttons.
  document.querySelector("main").classList.toggle("searching", !!q);
  updateMap(shown);
  els.count.textContent = `Showing ${shown.length} of ${data.entries.length} passports`;
  els.results.innerHTML = "";
  if (!shown.length) {
    els.results.innerHTML = `<li class="empty" style="--c:#ccc">No match. Try another spelling.</li>`;
    return;
  }
  for (const e of shown) {
    const s = data.statuses[e.status];
    const li = document.createElement("li");
    li.style.setProperty("--c", s.colour);
    li.title = s.description;
    li.innerHTML = `
      <div class="name"><span>${displayName(e)}${aliasHit(e, q)}</span><span class="status">${s.label}</span></div>
      ${e.note ? `<div class="note">${e.note}</div>` : ""}
      ${e.transitVisa ? `<span class="badge transit">${data.transitLabel || "Transit visa needed"}</span>` : ""}
      ${e.guess ? `<span class="badge guess" title="${e.guess}">? ${e.guess}</span>` : ""}`;
    els.results.append(li);
  }
}

// Name to display: a destination file can give an entry a "label" (e.g. "China (mainland)").
function displayName(e) { return e.label || e.passport; }

function codeList(e) { return (codes[e.passport] || []).map(c => c.toLowerCase()); }

// If the search matched a passport code or another name, show it small next to the main name.
function aliasHit(e, q) {
  if (q && codeList(e).includes(q)) return ` <span class="alias">(${q.toUpperCase()})</span>`;
  if (!q || wordStart(e.passport, q)) return "";
  const hit = (aliases[e.passport] || []).find(n => wordStart(n, q));
  return hit ? ` <span class="alias">(${hit})</span>` : "";
}

start().catch(err => {
  els.results.innerHTML = `<li class="empty">Could not load data (${err.message}). If you opened this file directly, run a local web server instead.</li>`;
});
