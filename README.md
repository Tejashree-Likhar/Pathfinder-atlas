# Pathfinder Atlas — Edinburgh & Mumbai

A browser-based pathfinding visualizer, like the Berlin demo it's based on, but
built on **real, live street data** for two cities — **Edinburgh** and
**Mumbai** — with a one-tap toggle between them. It races four search
algorithms (Breadth-First Search, Dijkstra, A*, and Greedy Best-First Search)
across the actual road network and shows you which one wins, and why.

No build step, no backend, no API key. It's three static files that pull the
road network straight from OpenStreetMap in your browser.

---

## 1. What's in the folder

```
pathfinder-atlas/
├── index.html   ← page structure
├── style.css    ← visual design
├── app.js       ← graph building + the 4 algorithms + map logic
└── README.md    ← this file
```

## 2. Requirements

- A modern desktop browser (Chrome, Edge, Firefox, or Safari).
- An internet connection — the app fetches:
  - the street network for the visible bounding box from the **Overpass API**
    (OpenStreetMap's query service), and
  - dark map tiles from **CARTO's free basemap CDN**.
- Python 3 *or* Node.js, just to serve the folder locally (see below). You
  technically don't need one, but a couple of browsers restrict `fetch()`
  calls made from a `file://` page, so a tiny local server avoids that
  entirely and is the safest path.

## 3. Setup & run

Pick whichever you already have installed:

**Option A — Python (usually already installed on macOS/Linux):**
```bash
cd pathfinder-atlas
python3 -m http.server 8000
```
Then open **http://localhost:8000** in your browser.

**Option B — Node.js:**
```bash
cd pathfinder-atlas
npx serve .
```
Then open the URL it prints (typically **http://localhost:3000**).

**Option C — VS Code:**
Install the "Live Server" extension, right-click `index.html`, choose
**Open with Live Server**.

That's it — there's no `npm install`, no dependencies to build. The app
loads Leaflet (the mapping library) straight from a CDN.

## 4. How to use it

1. **Choose a city** — the toggle in the top-right switches between
   Edinburgh and Mumbai. Each load fetches that city's live road network
   (a few seconds, watch the status chip on the map).
2. **Place two points** — tap anywhere on the map to drop the green
   **start** pin, tap again for the red **finish** pin. Or just hit
   **Randomize points** to get two reasonably far-apart spots instantly.
3. **Run all four algorithms** — click the gold **Run** button. Each
   algorithm searches the identical graph from the identical start/finish.
4. **Compare** — the results table shows, per algorithm: how many nodes it
   had to visit, the final route length, and how long it took to compute.
   The 🏆 marks the algorithm that found the *shortest* route in the *least*
   time — that's the one worth using for this kind of graph. Click any
   algorithm's tab to watch its search unfold on the map (cyan/gold/violet/
   rose dots = explored nodes, thick line = the route it found).
5. **Reveal speed** slider controls how fast the search animation plays.

### What you should notice
- **Dijkstra** and **A\*** always find the *shortest* route (they're both
  provably optimal on a weighted graph) — A* just gets there while touching
  far fewer nodes, because its heuristic points it toward the goal.
- **Greedy Best-First** is usually the fastest to *finish*, but it isn't
  guaranteed to find the shortest path — it can get lured down a route that
  looks good locally but isn't.
- **BFS** ignores road distances entirely (it counts hops, not metres), so
  on a real street graph with roads of different lengths it's often visibly
  the worst route of the four, even though it explores in a very
  predictable, even pattern.

## 5. Customizing

- **Change the mapped area**: edit the `bbox` (`[south, west, north, east]`)
  for `edinburgh` or `mumbai` in `app.js` under `CITIES`. Bigger boxes mean
  bigger graphs — more realistic routes, but slower Overpass queries and
  slower `Randomize`/nearest-node lookups.
- **Add a third city**: copy one of the two entries in `CITIES`, give it a
  new key, bbox, center and zoom, then add a matching button in the
  `.city-toggle` block in `index.html` with `data-city="yourkey"`.
- **Include footpaths/cycleways**: trim the `EXCLUDED_HIGHWAYS` regex in
  `app.js` if you want pedestrian routing instead of the default
  car/general road network.

## 6. Known layout notes

- The status chip (`#mapStatus`) is deliberately offset `left: 62px` in
  `style.css` rather than flush against the map edge — that's to clear
  Leaflet's default top-left zoom control (`+`/`−` buttons). If you move,
  resize, or reposition the zoom control (e.g. `zoomControl: false` +
  `L.control.zoom({ position: "topright" })` in `app.js`), revisit this
  offset so the two don't overlap again.

## 7. Troubleshooting

- **"couldn't reach the OpenStreetMap/Overpass API"** — the public Overpass
  mirrors are free and occasionally rate-limit or time out under load. Wait
  a few seconds and toggle the city again; the app already retries three
  different mirrors automatically. If it keeps failing, check that your
  network allows outbound HTTPS to `overpass-api.de`.
- **Points don't connect ("No route connects these two points")** — this
  can happen right at the very edge of the bounding box where the road
  graph gets cut off. Click **Randomize points** or pick a point closer to
  the centre of the map.
- **Map tiles don't load** — check your connection can reach
  `basemaps.cartocdn.com`; some corporate/school networks block third-party
  tile CDNs.
