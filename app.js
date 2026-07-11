/* =====================================================================
   Pathfinder Atlas
   Builds a real street graph (via Overpass/OpenStreetMap) for either
   Edinburgh or Mumbai, then races BFS, Dijkstra, A*, and Greedy
   Best-First Search across it and compares them.
   ===================================================================== */

/* ---------------------------------------------------------------------
   1. CITY CONFIG
   These bounding boxes now cover each city's full built-up urban area,
   not just a compact centre. Mumbai's network in particular ends up
   far bigger than Edinburgh's (dense, sprawling, and roughly 10-20x more
   road segments) — see the spatial index and canvas rendering below,
   which exist specifically to keep that graph responsive in the browser.
--------------------------------------------------------------------- */
const CITIES = {
  edinburgh: {
    label: "Edinburgh",
    center: [55.9410, -3.2400],
    zoom: 11,
    // south, west, north, east — the full City of Edinburgh council area:
    // Balerno/Currie in the south, South Queensferry/Kirkliston in the west,
    // the Forth coast (Cramond/Granton) in the north, Portobello/Newcraighall
    // in the east.
    bbox: [55.8600, -3.4550, 56.0000, -3.0300],
  },
  mumbai: {
    label: "Mumbai",
    center: [19.0850, 72.8750],
    zoom: 11,
    // The full Brihanmumbai (Greater Mumbai) municipal area: Colaba at the
    // southern tip up through the island city and both western & eastern
    // suburbs to the Dahisar/Mulund border with Thane district.
    bbox: [18.8800, 72.7700, 19.3050, 72.9950],
  },
};

const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass.openstreetmap.ru/api/interpreter",
];

const EXCLUDED_HIGHWAYS = "footway|path|steps|cycleway|pedestrian|track|corridor|elevator|proposed|construction|bridleway|raceway";

/* Full-boundary graphs (Mumbai especially) can take 1-2 minutes to fetch
   and build. Cache the finished graph in localStorage, keyed by city + bbox,
   so reopening the page later is instant instead of re-running the whole
   fetch. Bumping CACHE_VERSION invalidates every cached entry at once. */
const CACHE_VERSION = 1;

function cacheKey(cityKey) {
  return `pathfinder-atlas:v${CACHE_VERSION}:${cityKey}:${CITIES[cityKey].bbox.join(",")}`;
}

function saveGraphToCache(cityKey, graph) {
  try {
    const nodes = [...graph.nodes.entries()].map(([id, p]) => [id, p.lat, p.lon]);
    const adj = [...graph.adj.entries()].map(([id, edges]) => [id, edges.map(e => [e.to, e.w])]);
    localStorage.setItem(cacheKey(cityKey), JSON.stringify({ nodes, adj }));
  } catch (err) {
    // Quota exceeded or storage disabled — not fatal, just skip caching.
    console.warn("Skipping graph cache (localStorage unavailable or full):", err);
  }
}

function loadGraphFromCache(cityKey) {
  try {
    const raw = localStorage.getItem(cacheKey(cityKey));
    if (!raw) return null;
    const { nodes, adj } = JSON.parse(raw);
    const nodeMap = new Map(nodes.map(([id, lat, lon]) => [id, { lat, lon }]));
    const adjMap = new Map(adj.map(([id, edges]) => [id, edges.map(([to, w]) => ({ to, w }))]));
    return { nodes: nodeMap, adj: adjMap };
  } catch (err) {
    console.warn("Ignoring corrupt graph cache:", err);
    return null;
  }
}

/* ---------------------------------------------------------------------
   2. SMALL UTILITIES
--------------------------------------------------------------------- */
function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000; // metres
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Simple binary min-heap priority queue: items are [priority, value]
class MinHeap {
  constructor() { this.data = []; }
  get size() { return this.data.length; }
  push(priority, value) {
    this.data.push([priority, value]);
    let i = this.data.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.data[p][0] <= this.data[i][0]) break;
      [this.data[p], this.data[i]] = [this.data[i], this.data[p]];
      i = p;
    }
  }
  pop() {
    const top = this.data[0];
    const last = this.data.pop();
    if (this.data.length) {
      this.data[0] = last;
      let i = 0;
      while (true) {
        const l = i * 2 + 1, r = i * 2 + 2;
        let smallest = i;
        if (l < this.data.length && this.data[l][0] < this.data[smallest][0]) smallest = l;
        if (r < this.data.length && this.data[r][0] < this.data[smallest][0]) smallest = r;
        if (smallest === i) break;
        [this.data[i], this.data[smallest]] = [this.data[smallest], this.data[i]];
        i = smallest;
      }
    }
    return top;
  }
}

const fmtMeters = m => m < 1000 ? `${m.toFixed(0)} m` : `${(m / 1000).toFixed(2)} km`;
const fmtMs = ms => ms < 1 ? "<1 ms" : `${ms.toFixed(1)} ms`;

/* ---------------------------------------------------------------------
   3. APP STATE
--------------------------------------------------------------------- */
const state = {
  cityKey: "edinburgh",
  graph: null,          // { nodes: Map(id -> {lat,lon}), adj: Map(id -> [{to, w}]) }
  roadLayer: null,
  startNode: null,
  endNode: null,
  startMarker: null,
  endMarker: null,
  overlayLayer: null,    // explored + path for currently viewed algorithm
  results: null,         // { bfs: {...}, dijkstra: {...}, astar: {...}, greedy: {...} }
  activeAlgo: null,
  pickMode: "start",     // which pin the next click sets
  animToken: 0,
};

const ALGO_META = {
  dijkstra: { name: "Dijkstra", color: "#58C4DC" },
  astar:    { name: "A* Search", color: "#E3B341" },
  bfs:      { name: "Breadth-First", color: "#9C8CF2" },
  greedy:   { name: "Greedy Best-First", color: "#F0716D" },
};

/* ---------------------------------------------------------------------
   4. MAP INIT
--------------------------------------------------------------------- */
const map = L.map("map", { zoomControl: true, attributionControl: true, preferCanvas: true })
  .setView(CITIES[state.cityKey].center, CITIES[state.cityKey].zoom);

L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_nolabels/{z}/{x}/{y}{r}.png", {
  attribution: '&copy; OpenStreetMap contributors &copy; CARTO',
  subdomains: "abcd",
  maxZoom: 19,
}).addTo(map);

const statusEl = document.getElementById("mapStatus");
const scanBadge = document.getElementById("scanBadge");

/* ---------------------------------------------------------------------
   5. FETCH + BUILD GRAPH FROM OVERPASS
--------------------------------------------------------------------- */
async function fetchOverpass(bbox) {
  const [s, w, n, e] = bbox;
  const query = `
    [out:json][timeout:120];
    (
      way["highway"]["highway"!~"${EXCLUDED_HIGHWAYS}"]["area"!~"yes"](${s},${w},${n},${e});
    );
    out body;
    >;
    out skel qt;
  `;
  let lastErr;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    const controller = new AbortController();
    const killer = setTimeout(() => controller.abort(), 130000);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        body: "data=" + encodeURIComponent(query),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`${endpoint} responded ${res.status}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      console.warn("Overpass endpoint failed, trying next:", endpoint, err);
    } finally {
      clearTimeout(killer);
    }
  }
  throw lastErr || new Error("All Overpass endpoints failed");
}

function buildGraph(osmData) {
  const nodePos = new Map();   // id -> {lat, lon}
  const adj = new Map();       // id -> [{to, w}]

  for (const el of osmData.elements) {
    if (el.type === "node") {
      nodePos.set(el.id, { lat: el.lat, lon: el.lon });
    }
  }

  const addEdge = (a, b, w) => {
    if (!adj.has(a)) adj.set(a, []);
    adj.get(a).push({ to: b, w });
  };

  // Note: we deliberately ignore oneway tags and route both directions
  // along every street. This is a search-algorithm comparison tool, not a
  // turn-by-turn driving router, and treating the graph as undirected
  // guarantees that "connected on the map" always means "connected for
  // pathfinding" — no confusing false negatives from one-way streets that
  // only happen to run the "wrong" way between two clicked points.
  let usedNodes = new Set();
  for (const el of osmData.elements) {
    if (el.type !== "way" || !el.nodes || el.nodes.length < 2) continue;
    for (let i = 0; i < el.nodes.length - 1; i++) {
      const a = el.nodes[i], b = el.nodes[i + 1];
      const pa = nodePos.get(a), pb = nodePos.get(b);
      if (!pa || !pb) continue;
      const w = haversine(pa.lat, pa.lon, pb.lat, pb.lon);
      if (w <= 0) continue;
      addEdge(a, b, w);
      addEdge(b, a, w);
      usedNodes.add(a); usedNodes.add(b);
    }
  }

  // Trim node positions down to nodes that are actually part of the road graph
  const nodes = new Map();
  for (const id of usedNodes) nodes.set(id, nodePos.get(id));

  return { nodes, adj };
}

function pickLargestComponent(graph) {
  // Keep only the largest connected component so random points are always reachable
  const visited = new Set();
  let best = null;
  for (const id of graph.nodes.keys()) {
    if (visited.has(id)) continue;
    const stack = [id];
    const comp = [];
    visited.add(id);
    while (stack.length) {
      const cur = stack.pop();
      comp.push(cur);
      for (const { to } of graph.adj.get(cur) || []) {
        if (!visited.has(to)) { visited.add(to); stack.push(to); }
      }
    }
    if (!best || comp.length > best.length) best = comp;
  }
  const keep = new Set(best);
  const nodes = new Map();
  const adj = new Map();
  for (const id of keep) {
    nodes.set(id, graph.nodes.get(id));
    adj.set(id, (graph.adj.get(id) || []).filter(e => keep.has(e.to)));
  }
  return { nodes, adj };
}

function nearestNode(graph, lat, lon) {
  return graph.spatialIndex.nearest(lat, lon);
}

/* A coarse lat/lon grid so "find nearest node to a click" doesn't have to
   scan every node in a city-sized graph. Cell size ~150m. */
function buildSpatialIndex(nodes) {
  const CELL = 0.0014; // degrees, roughly 150m at these latitudes
  const cellOf = (lat, lon) => `${Math.floor(lat / CELL)}_${Math.floor(lon / CELL)}`;
  const cells = new Map();
  for (const [id, pos] of nodes) {
    const key = cellOf(pos.lat, pos.lon);
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(id);
  }
  return {
    nearest(lat, lon) {
      const cx = Math.floor(lat / CELL), cy = Math.floor(lon / CELL);
      let bestId = null, bestD = Infinity;
      for (let ring = 0; ring < 40; ring++) {
        let found = false;
        for (let dx = -ring; dx <= ring; dx++) {
          for (let dy = -ring; dy <= ring; dy++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue; // only the new ring's cells
            const key = `${cx + dx}_${cy + dy}`;
            const bucket = cells.get(key);
            if (!bucket) continue;
            found = true;
            for (const id of bucket) {
              const pos = nodes.get(id);
              const d = haversine(lat, lon, pos.lat, pos.lon);
              if (d < bestD) { bestD = d; bestId = id; }
            }
          }
        }
        // Once we have a candidate, one extra ring guarantees correctness
        // (a closer point could still sit just across a cell boundary).
        if (bestId != null && ring > 0) break;
        if (!found && ring > 3 && bestId != null) break;
      }
      return bestId;
    },
  };
}

/* ---------------------------------------------------------------------
   6. RENDER ROAD NETWORK
--------------------------------------------------------------------- */
function renderRoads(graph) {
  if (state.roadLayer) map.removeLayer(state.roadLayer);
  const lines = [];
  const seen = new Set();
  for (const [id, edges] of graph.adj) {
    const pa = graph.nodes.get(id);
    for (const { to } of edges) {
      const key = id < to ? `${id}_${to}` : `${to}_${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const pb = graph.nodes.get(to);
      if (pa && pb) lines.push([[pa.lat, pa.lon], [pb.lat, pb.lon]]);
    }
  }
  state.roadLayer = L.polyline(lines, {
    color: "#3A4759", weight: 1.4, opacity: 0.9,
  }).addTo(map);
}

/* ---------------------------------------------------------------------
   7. LOAD A CITY
--------------------------------------------------------------------- */
async function loadCity(cityKey) {
  const city = CITIES[cityKey];
  state.cityKey = cityKey;
  resetSelection();
  clearResults();
  if (state.roadLayer) { map.removeLayer(state.roadLayer); state.roadLayer = null; }
  statusEl.hidden = false;
  map.setView(city.center, city.zoom);
  document.getElementById("runBtn").disabled = true;

  const cached = loadGraphFromCache(cityKey);
  if (cached) {
    statusEl.textContent = `loading ${city.label} from local cache…`;
    cached.spatialIndex = buildSpatialIndex(cached.nodes);
    state.graph = cached;
    renderRoads(cached);
    statusEl.textContent = `${city.label}: ${cached.nodes.size.toLocaleString()} intersections · ${countEdges(cached).toLocaleString()} road segments (cached) — tap the map to place a start point`;
    return;
  }

  statusEl.textContent = `loading ${city.label}'s full road network — this covers the whole city, so it can take a little while…`;

  try {
    const raw = await fetchOverpass(city.bbox);
    let graph = buildGraph(raw);
    graph = pickLargestComponent(graph);
    if (graph.nodes.size < 20) throw new Error("graph too small");
    graph.spatialIndex = buildSpatialIndex(graph.nodes);
    state.graph = graph;
    renderRoads(graph);
    statusEl.textContent = `${city.label}: ${graph.nodes.size.toLocaleString()} intersections · ${countEdges(graph).toLocaleString()} road segments — tap the map to place a start point`;
    saveGraphToCache(cityKey, graph);
  } catch (err) {
    console.error(err);
    statusEl.textContent = `couldn't reach the OpenStreetMap/Overpass API — check your connection and reload.`;
  }
}

function countEdges(graph) {
  let n = 0;
  for (const edges of graph.adj.values()) n += edges.length;
  return Math.round(n / 2);
}

/* ---------------------------------------------------------------------
   8. START / END SELECTION
--------------------------------------------------------------------- */
function resetSelection() {
  state.startNode = null;
  state.endNode = null;
  state.pickMode = "start";
  if (state.startMarker) { map.removeLayer(state.startMarker); state.startMarker = null; }
  if (state.endMarker) { map.removeLayer(state.endMarker); state.endMarker = null; }
  document.getElementById("startLabel").textContent = "start: not set";
  document.getElementById("endLabel").textContent = "finish: not set";
  document.getElementById("runBtn").disabled = true;
}

function pinIcon(color) {
  return L.divIcon({
    className: "",
    html: `<div style="width:16px;height:16px;border-radius:50%;background:${color};border:2px solid #0B1016;box-shadow:0 0 0 3px ${color}33;"></div>`,
    iconSize: [16, 16],
    iconAnchor: [8, 8],
  });
}

function setStart(nodeId) {
  const pos = state.graph.nodes.get(nodeId);
  state.startNode = nodeId;
  if (state.startMarker) map.removeLayer(state.startMarker);
  state.startMarker = L.marker([pos.lat, pos.lon], { icon: pinIcon("#3FB950") }).addTo(map);
  document.getElementById("startLabel").textContent = `start: ${pos.lat.toFixed(4)}, ${pos.lon.toFixed(4)}`;
}

function setEnd(nodeId) {
  const pos = state.graph.nodes.get(nodeId);
  state.endNode = nodeId;
  if (state.endMarker) map.removeLayer(state.endMarker);
  state.endMarker = L.marker([pos.lat, pos.lon], { icon: pinIcon("#F0716D") }).addTo(map);
  document.getElementById("endLabel").textContent = `finish: ${pos.lat.toFixed(4)}, ${pos.lon.toFixed(4)}`;
}

map.on("click", (e) => {
  if (!state.graph) return;
  const nodeId = nearestNode(state.graph, e.latlng.lat, e.latlng.lng);
  if (nodeId == null) return;
  clearResults();
  if (state.pickMode === "start") {
    setStart(nodeId);
    state.pickMode = "end";
  } else {
    setEnd(nodeId);
    state.pickMode = "start";
  }
  document.getElementById("runBtn").disabled = !(state.startNode && state.endNode);
});

document.getElementById("clearBtn").addEventListener("click", () => {
  resetSelection();
  clearResults();
});

document.getElementById("randomBtn").addEventListener("click", () => {
  if (!state.graph) return;
  const ids = [...state.graph.nodes.keys()];
  if (ids.length < 2) return;
  clearResults();
  // Bias towards two points that are reasonably far apart, for an interesting race
  let a, b, bestD = -1;
  for (let i = 0; i < 12; i++) {
    const ca = ids[Math.floor(Math.random() * ids.length)];
    const cb = ids[Math.floor(Math.random() * ids.length)];
    if (ca === cb) continue;
    const pa = state.graph.nodes.get(ca), pb = state.graph.nodes.get(cb);
    const d = haversine(pa.lat, pa.lon, pb.lat, pb.lon);
    if (d > bestD) { bestD = d; a = ca; b = cb; }
  }
  setStart(a);
  setEnd(b);
  state.pickMode = "start";
  document.getElementById("runBtn").disabled = false;
});

/* ---------------------------------------------------------------------
   9. ALGORITHMS
   Each returns: { order: [nodeId,...] (exploration order),
                   cameFrom: Map, found: bool, distance: meters,
                   nodesExplored: int, timeMs: float }
--------------------------------------------------------------------- */
function reconstructPath(cameFrom, start, end) {
  const path = [end];
  let cur = end;
  while (cur !== start) {
    cur = cameFrom.get(cur);
    if (cur == null) return null;
    path.push(cur);
  }
  return path.reverse();
}

function pathDistance(graph, path) {
  let d = 0;
  for (let i = 0; i < path.length - 1; i++) {
    const edges = graph.adj.get(path[i]) || [];
    const e = edges.find(e => e.to === path[i + 1]);
    d += e ? e.w : haversine(
      graph.nodes.get(path[i]).lat, graph.nodes.get(path[i]).lon,
      graph.nodes.get(path[i + 1]).lat, graph.nodes.get(path[i + 1]).lon
    );
  }
  return d;
}

function runBFS(graph, start, end) {
  const t0 = performance.now();
  const visited = new Set([start]);
  const cameFrom = new Map();
  const order = [];
  const queue = [start];
  let qi = 0;
  let found = false;
  while (qi < queue.length) {
    const cur = queue[qi++];
    order.push(cur);
    if (cur === end) { found = true; break; }
    for (const { to } of graph.adj.get(cur) || []) {
      if (!visited.has(to)) {
        visited.add(to);
        cameFrom.set(to, cur);
        queue.push(to);
      }
    }
  }
  const timeMs = performance.now() - t0;
  const path = found ? reconstructPath(cameFrom, start, end) : null;
  return {
    order, cameFrom, found,
    distance: path ? pathDistance(graph, path) : null,
    nodesExplored: order.length, timeMs, path,
  };
}

function runDijkstra(graph, start, end) {
  const t0 = performance.now();
  const dist = new Map([[start, 0]]);
  const cameFrom = new Map();
  const visited = new Set();
  const order = [];
  const heap = new MinHeap();
  heap.push(0, start);
  let found = false;
  while (heap.size) {
    const [d, cur] = heap.pop();
    if (visited.has(cur)) continue;
    visited.add(cur);
    order.push(cur);
    if (cur === end) { found = true; break; }
    for (const { to, w } of graph.adj.get(cur) || []) {
      const nd = d + w;
      if (nd < (dist.has(to) ? dist.get(to) : Infinity)) {
        dist.set(to, nd);
        cameFrom.set(to, cur);
        heap.push(nd, to);
      }
    }
  }
  const timeMs = performance.now() - t0;
  const path = found ? reconstructPath(cameFrom, start, end) : null;
  return {
    order, cameFrom, found,
    distance: found ? dist.get(end) : null,
    nodesExplored: order.length, timeMs, path,
  };
}

function runAStar(graph, start, end) {
  const t0 = performance.now();
  const endPos = graph.nodes.get(end);
  const h = (id) => {
    const p = graph.nodes.get(id);
    return haversine(p.lat, p.lon, endPos.lat, endPos.lon);
  };
  const gScore = new Map([[start, 0]]);
  const cameFrom = new Map();
  const visited = new Set();
  const order = [];
  const heap = new MinHeap();
  heap.push(h(start), start);
  let found = false;
  while (heap.size) {
    const [, cur] = heap.pop();
    if (visited.has(cur)) continue;
    visited.add(cur);
    order.push(cur);
    if (cur === end) { found = true; break; }
    for (const { to, w } of graph.adj.get(cur) || []) {
      const ng = gScore.get(cur) + w;
      if (ng < (gScore.has(to) ? gScore.get(to) : Infinity)) {
        gScore.set(to, ng);
        cameFrom.set(to, cur);
        heap.push(ng + h(to), to);
      }
    }
  }
  const timeMs = performance.now() - t0;
  const path = found ? reconstructPath(cameFrom, start, end) : null;
  return {
    order, cameFrom, found,
    distance: found ? gScore.get(end) : null,
    nodesExplored: order.length, timeMs, path,
  };
}

function runGreedy(graph, start, end) {
  const t0 = performance.now();
  const endPos = graph.nodes.get(end);
  const h = (id) => {
    const p = graph.nodes.get(id);
    return haversine(p.lat, p.lon, endPos.lat, endPos.lon);
  };
  const cameFrom = new Map();
  const visited = new Set([start]);
  const order = [];
  const heap = new MinHeap();
  heap.push(h(start), start);
  let found = false;
  while (heap.size) {
    const [, cur] = heap.pop();
    order.push(cur);
    if (cur === end) { found = true; break; }
    for (const { to } of graph.adj.get(cur) || []) {
      if (!visited.has(to)) {
        visited.add(to);
        cameFrom.set(to, cur);
        heap.push(h(to), to);
      }
    }
  }
  const timeMs = performance.now() - t0;
  const path = found ? reconstructPath(cameFrom, start, end) : null;
  return {
    order, cameFrom, found,
    distance: path ? pathDistance(graph, path) : null,
    nodesExplored: order.length, timeMs, path,
  };
}

const ALGORITHMS = { bfs: runBFS, dijkstra: runDijkstra, astar: runAStar, greedy: runGreedy };

/* ---------------------------------------------------------------------
   10. RUN + COMPARE
--------------------------------------------------------------------- */
function clearResults() {
  state.results = null;
  state.activeAlgo = null;
  state.animToken++;
  if (state.overlayLayer) { map.removeLayer(state.overlayLayer); state.overlayLayer = null; }
  document.getElementById("resultsPanel").hidden = true;
  scanBadge.hidden = true;
}

document.getElementById("runBtn").addEventListener("click", () => {
  if (!state.graph || state.startNode == null || state.endNode == null) return;
  const results = {};
  for (const [key, fn] of Object.entries(ALGORITHMS)) {
    results[key] = fn(state.graph, state.startNode, state.endNode);
  }
  state.results = results;
  renderResults();
});

function renderResults() {
  const panel = document.getElementById("resultsPanel");
  panel.hidden = false;

  // Determine the "best" algorithm: shortest distance among those that
  // found a path, tie-broken by fastest compute time.
  const found = Object.entries(state.results).filter(([, r]) => r.found);
  let bestKey = null;
  if (found.length) {
    const minDist = Math.min(...found.map(([, r]) => r.distance));
    const optimal = found.filter(([, r]) => Math.abs(r.distance - minDist) < 0.5);
    optimal.sort((a, b) => a[1].timeMs - b[1].timeMs);
    bestKey = optimal[0][0];
  }

  // Tabs
  const tabs = document.getElementById("algoTabs");
  tabs.innerHTML = "";
  Object.keys(ALGO_META).forEach(key => {
    const btn = document.createElement("button");
    btn.className = "algo-tab";
    btn.dataset.algo = key;
    btn.textContent = ALGO_META[key].name;
    btn.addEventListener("click", () => showAlgo(key));
    tabs.appendChild(btn);
  });

  // Stats table, sorted by distance (found first), best on top
  const body = document.getElementById("statsBody");
  body.innerHTML = "";
  const rows = Object.entries(state.results).sort((a, b) => {
    if (a[0] === bestKey) return -1;
    if (b[0] === bestKey) return 1;
    return (a[1].distance ?? Infinity) - (b[1].distance ?? Infinity);
  });
  for (const [key, r] of rows) {
    const meta = ALGO_META[key];
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><span class="algo-name"><span class="algo-swatch" style="background:${meta.color}"></span>${meta.name}</span></td>
      <td>${r.nodesExplored.toLocaleString()}</td>
      <td>${r.found ? fmtMeters(r.distance) : "—"}</td>
      <td>${fmtMs(r.timeMs)}</td>
      <td class="medal">${key === bestKey ? "🏆" : ""}</td>
    `;
    body.appendChild(tr);
  }

  // Verdict
  const verdict = document.getElementById("verdict");
  if (bestKey) {
    const r = state.results[bestKey];
    const meta = ALGO_META[bestKey];
    const dijkstraNodes = state.results.dijkstra.nodesExplored;
    const savedVsDijkstra = Math.round(100 * (1 - r.nodesExplored / dijkstraNodes));
    verdict.hidden = false;
    verdict.innerHTML = `<b>${meta.name}</b> wins this route — the shortest path found (${fmtMeters(r.distance)}), computed in ${fmtMs(r.timeMs)}` +
      (bestKey !== "dijkstra" && savedVsDijkstra > 0
        ? `, touching ${savedVsDijkstra}% fewer nodes than Dijkstra.`
        : `.`);
  } else {
    verdict.hidden = false;
    verdict.innerHTML = `No route connects these two points on the current road graph — try different points.`;
  }

  showAlgo(bestKey || "dijkstra");
}

/* ---------------------------------------------------------------------
   11. VISUALIZE ONE ALGORITHM'S SEARCH
--------------------------------------------------------------------- */
function showAlgo(key) {
  state.activeAlgo = key;
  document.querySelectorAll(".algo-tab").forEach(b => {
    b.classList.toggle("active", b.dataset.algo === key);
  });

  const myToken = ++state.animToken;
  if (state.overlayLayer) map.removeLayer(state.overlayLayer);
  state.overlayLayer = L.layerGroup().addTo(map);

  const r = state.results[key];
  const meta = ALGO_META[key];
  const graph = state.graph;

  scanBadge.hidden = false;
  scanBadge.textContent = `${meta.name} — exploring…`;

  const speedInput = document.getElementById("speed");
  const speed = Number(speedInput.value); // 1 (slow) - 100 (fast)
  const totalBudgetMs = 1600 - speed * 12; // faster slider -> shorter reveal
  const batchCount = Math.max(1, Math.ceil(r.order.length / Math.max(20, totalBudgetMs / 16)));

  let i = 0;
  const dotColor = meta.color;

  function drawPathAndPins() {
    if (myToken !== state.animToken) return;
    if (r.path) {
      const latlngs = r.path.map(id => {
        const p = graph.nodes.get(id);
        return [p.lat, p.lon];
      });
      L.polyline(latlngs, { color: dotColor, weight: 5, opacity: 0.95 }).addTo(state.overlayLayer);
    }
    scanBadge.textContent = r.found
      ? `${meta.name} — ${fmtMeters(r.distance)} · ${r.nodesExplored.toLocaleString()} nodes · ${fmtMs(r.timeMs)}`
      : `${meta.name} — no route found`;
  }

  function step() {
    if (myToken !== state.animToken) return;
    const end = Math.min(r.order.length, i + batchCount);
    for (; i < end; i++) {
      const p = graph.nodes.get(r.order[i]);
      if (!p) continue;
      L.circleMarker([p.lat, p.lon], {
        radius: 2.2, weight: 0, fillOpacity: 0.85, fillColor: dotColor,
      }).addTo(state.overlayLayer);
    }
    if (i < r.order.length) {
      requestAnimationFrame(step);
    } else {
      drawPathAndPins();
    }
  }
  requestAnimationFrame(step);
}

/* ---------------------------------------------------------------------
   12. UI WIRING — CITY TOGGLE
--------------------------------------------------------------------- */
document.querySelectorAll(".city-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    if (btn.classList.contains("active")) return;
    document.querySelectorAll(".city-btn").forEach(b => {
      b.classList.remove("active"); b.setAttribute("aria-selected", "false");
    });
    btn.classList.add("active"); btn.setAttribute("aria-selected", "true");
    loadCity(btn.dataset.city);
  });
});

/* ---------------------------------------------------------------------
   13. GO
--------------------------------------------------------------------- */
loadCity(state.cityKey);
