// Visa Guide: loads a list of destinations, then the data file for the chosen one.
// To add a new destination: create data/<id>.json in the same format as data/uk.json,
// then add it to data/destinations.json (with its "region"). No code changes needed.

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
};

let world = null;           // map shapes, loaded once
let mapNames = {};          // map shape name -> passport name (data/map-names.json)
let picked = null;          // passport chosen by clicking the map

let data = null;            // the currently loaded destination file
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
  // The dropdown is grouped by continent ("region" in destinations.json), each group sorted A-Z.
  // A destination with no region goes in an "Other" group at the end.
  // The first destination in destinations.json stays the one shown at start.
  const regions = ["Asia", "Americas", "Europe", "Africa", "Oceania"];
  const sorted = [...list.destinations].sort((a, b) => a.name.localeCompare(b.name));
  for (const r of [...regions, "Other"]) {
    const items = sorted.filter(d => (regions.includes(d.region) ? d.region : "Other") === r);
    if (!items.length) continue;
    const group = document.createElement("optgroup");
    group.label = r;
    for (const d of items) group.append(new Option(d.name, d.file));
    els.destination.append(group);
  }
  if (list.destinations.length) els.destination.value = list.destinations[0].file;
  els.destination.addEventListener("change", () => load(els.destination.value));
  els.search.addEventListener("input", render);
  load(els.destination.value);
}

async function load(file) {
  data = await fetch(file, { cache: "no-cache" }).then(r => r.json());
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

// ---------- Map ----------
function passportFor(shapeName) {
  const name = mapNames[shapeName] || shapeName;
  return data.entries.find(e => e.passport === name ||
    (aliases[e.passport] || []).includes(name));
}

function drawMap() {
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
    const entry = passportFor(f.properties.name);
    p.entry = entry;
    p.shapeName = f.properties.name;
    if (!entry) p.classList.add("nodata");
    else p.style.fill = data.statuses[entry.status].colour;
    if (f.properties.name === data.destination) p.classList.add("dest");
    p.addEventListener("mousemove", ev => showTip(ev, p));
    p.addEventListener("mouseleave", () => els.tip.hidden = true);
    p.addEventListener("click", () => {
      if (!entry) return;
      picked = picked === entry.passport ? null : entry.passport;
      els.search.value = picked || "";
      render();
    });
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
    const entry = f && passportFor(d.shape);
    if (!entry) continue;
    const [x, y] = projection(d3.geoCentroid(f));
    const g = document.createElementNS(ns, "g");
    g.setAttribute("class", "dot");
    g.innerHTML = `<circle cx="${x + d.dx}" cy="${y + d.dy}" r="3"/>`;
    const c = g.querySelector("circle");
    c.style.fill = data.statuses[entry.status].colour;
    g.entry = entry; g.shapeName = d.shape;
    if (d.shape === data.destination) g.classList.add("dest");
    g.addEventListener("mousemove", ev => showTip(ev, g));
    g.addEventListener("mouseleave", () => els.tip.hidden = true);
    g.addEventListener("click", () => {
      picked = picked === entry.passport ? null : entry.passport;
      els.search.value = picked || "";
      render();
    });
    svg.append(g);
  }
}

function showTip(ev, p) {
  const box = els.map.parentElement.getBoundingClientRect();
  const e = p.entry;
  // The map shows its own shape names (e.g. "United States of America", "Dem. Rep. Congo"), except for
  // deliberate renames in _mapLabels. Territories add their sovereign: "Greenland (Denmark)", "Jersey (United Kingdom)".
  const labels = mapNames._mapLabels || {};
  const territory = e && mapNames[p.shapeName] && !(mapNames._sameCountry || []).includes(p.shapeName) && !labels[p.shapeName];
  const sovereign = e && ((mapNames._shortNames || {})[e.passport] || displayName(e));
  const name = labels[p.shapeName] || (territory ? `${p.shapeName} (${sovereign})` : p.shapeName);
  els.tip.textContent = e ? `${name}: ${data.statuses[e.status].label}` : `${name}: no data`;
  els.tip.style.left = (ev.clientX - box.left) + "px";
  els.tip.style.top = (ev.clientY - box.top) + "px";
  els.tip.hidden = false;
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
