# Repository Guidelines

## Project Structure & Module Organization
- `index.html`: Entry point for the Leaflet-based map UI.
- `static/js/map_state.js`, `map_init.js`, `markers_render.js`, `panel_ui.js`, and `bootstrap.js`: Shared state, map setup, data rendering, controls, and startup (formerly `main.js`).
- Map tiles: Google 海域 (satellite hybrid, default) and Google 空域 (road map).
- `static/js/equipment_parser.js`: Parses equipment text; fetches Wikipedia summaries.
- `static/js/url_params.js`: `window.UrlParams` — merged `?`/`#` parameter reads and side-preserving write-back. Must load before every other app script.
- `static/js/shape_utils.js`: Shared helpers for shape parsing, geodesic calculations, colour normalisation, and KML building.
- `static/js/shape_color.js`: Runtime colour customisation for shape overlays (popup picker, URL sync). Depends on `shape_utils.js`.
- `static/css/main.css`: UI styles for map, popups, and controls.
- `static/js/mobile_ui.js` / `static/css/mobile.css`: Mobile shell at 768px and below (bottom tabs, draggable sheets, popup cards, collapsible draw tools). It derives which sheet is open from the DOM; panel content stays in the owning module. `mobile.css` loads last.
- Data: `joseph_w.geojson` at the repo root (CDN copy); the live app reads `geojson/joseph_w.geojson`, `geojson/PLA_Theater_Commands.geojson`, and `geojson/submarinecablemap.json`.
- Utilities: `download_googlemap.js` (bookmarklet to export Google Maps data as GeoJSON), `classify_layer.py` (lists GeoJSON layer names).
- Assets: `static/assets/`, `favicon.ico`, `robots.txt`.

## Build, Test, and Development Commands
- Run locally (no build step): `python3 -m http.server 8080` then open `http://localhost:8080`.
- Alternative server: `npx serve` (if Node is available).
- Validate layers: `python3 classify_layer.py` (edit the filename inside as needed).

## URL Parameter Reference
- **`?` and `#` are equivalent.** Every parameter below behaves the same after the hash, e.g. `#shape=circle&lat=25&lng=120&radius=50`. With both present, the query string is the base and the hash overrides it per key. Prefer the hash when the data is sensitive (it is never sent to the server, so it stays out of access logs and `Referer`) or large (a query string is capped around 8 KB by the CDN; the hash is not). Editing the hash re-renders shapes without reloading the page. All access goes through `static/js/url_params.js` (`window.UrlParams`) — do not read `location.search` directly.
- Basic search: `lat`/`lng` or `coords=lat,lng` center the map (path suffix `/lat,lng` still works). Omit radius to default 100 km (50 km when coordinates supplied).
- Range & filters: `radius=` (numeric, km by default) and optional `layer=` to preselect a layer filter.
- Shape mode: `shape=` accepts `point`, `circle`, `line`, `polygon`, `bbox`, `sector`, or `multi`. Supply shared options `unit=nm|km|m` (affects `radius`) and `text=` for popup labels.
- Inline coordinates for shapes use `lng,lat` pairs separated by semicolons. `line=` and `poly=` accept these lists; `bbox=` expects `west,south,east,north`.
- Circle/sector inputs read `lat`, `lng`, and `radius`; sectors also need `start`/`end` bearings (degrees, clockwise from north).
- Multi-shape mode supports multiple values: repeat `circle=lng,lat,r`, `line=...`, `poly=...`, and `sector=lng,lat,r,start,end` to render several overlays at once (radius scaled by `unit`).
- AI metadata: `activity_type=` shows the AI task classification and `ai_judgment=` shows the AI reasoning in a collapsible section. Legacy `AI判斷：...` text embedded in `text=` remains supported.
- Shape colours (all optional): `color=` sets every shape; `circle_color=`/`line_color=`/`poly_color=`/`sector_color=` target individual shapes using the same indexed syntax as `*_text` (repeat the param, or use `poly_color[1]=`). Precedence is per-shape > `color` > default `#ef4444`. Accepts `#rrggbb`, `#rgb`, bare hex, or names (`red`, `teal`, …); anything unparseable silently falls back to the default, so links without these params render exactly as before.

## CSS Gotchas
- `main.css` force-sets `stroke: #ef4444` on `.leaflet-overlay-pane svg path.leaflet-interactive` (Leaflet.draw red theme). CSS beats Leaflet's `stroke` presentation attribute, so `setStyle({ color })` will not change a border unless the layer passes a `className` that is added to that rule's `:not()` list (`adiz-path`, `theater-path`, `submarine-cable-path`, `nfz-shape-path`).
- Never mix `scrollbar-width`/`scrollbar-color` with `::-webkit-scrollbar` on the same element — Chrome drops the webkit styling and falls back to the native scrollbar.

## Coding Style & Naming Conventions
- JavaScript: ES6+, browser-only, 2-space indent, use `const`/`let`, avoid adding dependencies/frameworks. Keep functions small and side-effect scoped.
- CSS: Class-based selectors, keep existing naming; organize related rules together; prefer 2–4 space indent consistently.
- Filenames: JS helpers `lower_snake_case.js`; data as `.geojson`. Keep public URLs in a single constant (near the top of `main.js`). Do not hardcode secrets.

## Testing Guidelines
- Zero-dependency property tests (fixed seeds, reproducible): `node tests/property/run.mjs`. They run the real browser scripts in a Node `vm` and encode every past bug fix as a generalized property; see [INVARIANTS.md](INVARIANTS.md) for the invariant↔test mapping and the counterexample archive. Add a property (and an INVARIANTS.md entry) with every new fix.
- Python unittests for the MND fetch/parse pipeline: `python3 -m unittest discover -s tests`.
- Manual QA still applies:
  - Load map, verify markers, filters, and mobile behaviors.
  - Check URL params: `?lat=…&lng=…&radius=…&layer=…` update map state.
  - Watch DevTools console for errors and network failures (CORS, 404).
- Optional data validation (if installed): `jq . joseph_w.geojson`.

## Commit & Pull Request Guidelines
- Commits: concise imperative subject with scope, e.g., `map: improve URL parsing`, `data: refresh joseph_w.geojson`, `style: refine popup`.
- PRs: clear description, linked issues, before/after screenshots or GIFs, note data sources and file sizes. Keep diffs focused; avoid unrelated reformatting.

## Security & Configuration Tips
- Serve via a local server to avoid CORS issues. All APIs used must be public; no credentials.
- Large files impact load time—prefer CDN-hosted data, compress when >5MB, and document provenance.

## Agent-Specific Instructions
- Keep changes minimal and in-scope; do not introduce build tools. Preserve structure and style; update this guide if conventions change.

## PWA Maintenance
- `sw.js` owns the app-shell version (`APP_VERSION`). Bump it for changes to cached HTML, CSS, JavaScript or artwork; also update `manifest.json`, the fallback version in `pwa.js`, and the visible version/latest-release fallback in `index.html`.
- Keep every required local script/style and pinned CDN dependency in `CORE_ASSETS` / `CDN_ASSETS`. Installation is atomic: a failed dependency leaves the previous version in use.
- App shells are versioned separately from downloaded local datasets. Do not cache live APIs, analytics or Google map tiles. Dataset cache is bounded to the main GeoJSON plus 24 optional local files.
- Updates wait for explicit activation or closure of all previous tabs. Only the tab requesting an update reloads. Cache clearing must preserve the shell and IndexedDB notes.
- `static/js/pwa.js` and `static/css/pwa.css` implement the App dialog, installation guidance, connectivity feedback and update controls. Use text or Bootstrap Icons, not decorative Emoji.
- `static/assets/atlas-logo.svg` is the master logo (the ape reading a map, redrawn as vector from `APP_LOGO_512x512.png`). The same markup is inlined in `#loading` in `index.html` so it can animate before any request; edit both together (a property test compares them). Its animations live in `pwa.css` and are disabled under reduced motion. `atlas-ape.svg` is the simplified small-size version (favicon, App button), with a transparent background and a thin pale outline so it reads on light and dark surfaces.
- `atlas-icon-*.png` are rendered from the logo. `start-WxH.png` are iOS startup images showing the map still folded, the first frame of the loading animation; iOS only accepts static PNG. Assets are cached at the edge for 30 days, so publish changed artwork under a new filename. `APP_LOGO_*`, `app-maskable*`, `launch-*` and `atlas-companion.webp` are the previous artwork, kept for older installs.
- Serve over HTTPS (localhost is supported for development). See `PWA.md` for offline limits and manual device QA.

## OSINT Data Maintenance
- `static/js/osint_data.js` / `static/css/osint_data.css` own the in-map public report, source sheet and marine views.
- `data/mnd_activity.json` is refreshed by `scripts/update_mnd_activity.py` and `.github/workflows/update_osint.yml`; keep report dates and fetch/check timestamps distinct. Missing values are null, not zero, unless the report explicitly states none were detected. Do not infer aircraft/vessel positions from daily totals.
- `theater=all|東部戰區|南部戰區|西部戰區|北部戰區|中部戰區` preserves the selected theater overlay.

## Hermes PRs

`hemres/*` branches and Draft PRs titled `[Hemres]` come from Hermes, an auxiliary agent that continuously reviews this repo.

- Before starting work, run `git fetch origin && gh pr list --state open` and read relevant PRs: description, diff, evidence, validation, risks.
- Treat findings as unverified suggestions. Independently judge whether the problem is real and the change fits the architecture.
- Real problem, good fix → verify and merge. Real problem, weak fix → fix it or reimplement better, then merge. Not real, or net harmful → don't merge.
- Review like a mature team: architectural consistency, lean code, performance, reliability, security, maintainability, UX. Back decisions with measurement, regression/property tests, and invariant checks; avoid needless complexity.

Use full judgment; focus on the underlying problem and outcome, not Hermes's implementation.
