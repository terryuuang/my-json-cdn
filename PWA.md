# PWA: versioning, offline and QA

## Version bump checklist

Any change to cached HTML, CSS, JavaScript or artwork requires a new version. Update all of these together:

1. `sw.js`: `APP_VERSION`
2. `manifest.json`: `"version"`
3. `static/js/pwa.js`: fallback `version`
4. `index.html`: `#app-version` text and `#app-changelog-latest` text
5. `static/js/map_state.js`: new entry at the top of `CHANGELOG`

New local scripts/styles go in `CORE_ASSETS`, and pinned CDN dependencies go in `CDN_ASSETS`. `node tests/property/run.mjs` checks that the shell and page versions stay in sync.

## Offline rules

- The shell (`apeintel-atlas-shell-v<version>`) and the data cache (`apeintel-atlas-data-v1`) are versioned separately, so an app update keeps downloaded data.
- The data cache holds the main GeoJSON, up to 24 additional files under `geojson/` / `static/geojson/`, and the AIS vessel annotation list.
- Never cache Google tiles, weather, AIS, remote search, analytics or other live APIs.
- Installation is atomic: if a required asset fails to download, the previous version stays in use.
- "Clear downloaded data" keeps the shell and the IndexedDB notes.
- An update waits until the user applies it or every old tab is closed. Only the requesting tab reloads, after `controllerchange`, and it keeps the current shareable URL.

## Device QA (physical devices)

1. iOS Safari: install with Share → Add to Home Screen, then launch. Check the status bar and home-indicator clearance in both orientations.
2. Android Chrome: install from the App dialog. Check that the maskable icon is intact and that installed mode hides the installation guidance.
3. Wait for "地理資料已儲存", then turn on airplane mode and reopen the app. Check the points, the notes and a shape (circle/polygon) URL.
4. Reconnect and deploy a new version. Declining the update keeps the current view; applying it reloads once and keeps the link.
5. In the App dialog, check sharing and its fallback, clearing downloaded data, dark mode, reduced motion, large text and keyboard focus.
