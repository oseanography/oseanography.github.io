// Visa Guide: loads a list of destinations, then the data file for the chosen one.
// To add a new destination: create data/<id>.json in the same format as data/uk.json,
// then add it to data/destinations.json. No code changes needed.

const els = {
  destination: document.getElementById("destination"),
  search: document.getElementById("search"),
  filters: document.getElementById("filters"),
  results: document.getElementById("results"),
  count: document.getElementById("count"),
  summary: document.getElementById("summary"),
  checked: document.getElementById("checked"),
  sources: document.getElementById("sources"),
};

let data = null;            // the currently loaded destination file
let activeStatus = null;    // null = show all

async function start() {
  const list = await fetch("data/destinations.json").then(r => r.json());
  for (const d of list.destinations) {
    els.destination.add(new Option(d.name, d.file));
  }
  els.destination.addEventListener("change", () => load(els.destination.value));
  els.search.addEventListener("input", render);
  load(els.destination.value);
}

async function load(file) {
  data = await fetch(file).then(r => r.json());
  activeStatus = null;
  els.summary.textContent = data.summary;
  els.checked.textContent = `Last checked: ${data.lastChecked}.`;
  els.sources.innerHTML = "";
  for (const s of data.sources) {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = s.url; a.textContent = s.title; a.target = "_blank"; a.rel = "noopener";
    li.append(a); els.sources.append(li);
  }
  renderFilters();
  render();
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
  const q = els.search.value.trim().toLowerCase();
  const shown = data.entries.filter(e =>
    (!activeStatus || e.status === activeStatus) &&
    (!q || e.passport.toLowerCase().includes(q)));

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
      <div class="name"><span>${e.passport}</span><span class="status">${s.label}</span></div>
      ${e.note ? `<div class="note">${e.note}</div>` : ""}
      ${e.transitVisa ? `<span class="badge transit">Airside transit visa</span>` : ""}
      ${e.guess ? `<span class="badge guess" title="${e.guess}">? ${e.guess}</span>` : ""}`;
    els.results.append(li);
  }
}

start().catch(err => {
  els.results.innerHTML = `<li class="empty">Could not load data (${err.message}). If you opened this file directly, run a local web server instead.</li>`;
});
