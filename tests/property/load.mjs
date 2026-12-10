// 在 Node 的 vm 情境裡載入瀏覽器腳本：注入最小 window/document/L 假件。
// 專案無建置工具，測試直接以原始腳本執行，測的就是上線上的那份碼。
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

const SRC = path.resolve(import.meta.dirname, '../../static/js');

export function createContext({ search = '', hash = '', pathname = '/', innerWidth = 1280, innerHeight = 800, userAgent = 'node' } = {}) {
  const location = { search, hash, pathname, origin: 'http://atlas.test', href: 'http://atlas.test' + pathname + search + hash };
  const history = {
    state: null,
    pushState(stateObj, _title, url) { applyUrl(url); },
    replaceState(stateObj, _title, url) { applyUrl(url); }
  };
  function applyUrl(url) {
    if (!url) return;
    const u = new URL(url, location.origin + location.pathname);
    location.search = u.search;
    location.hash = u.hash;
    location.pathname = u.pathname;
    location.href = u.href;
  }
  const fakeElement = () => ({ style: {}, setAttribute() {}, addEventListener() {}, appendChild() {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false } });
  const window = {
    location, history, innerWidth, innerHeight, userAgent,
    addEventListener() {}, removeEventListener() {},
    matchMedia: () => ({ matches: false }),
    OSINT_PRESET_LOCATIONS: []
  };
  const document = {
    readyState: 'complete',
    addEventListener() {},
    createElement: fakeElement,
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    head: { appendChild() {} },
    body: { appendChild() {} }
  };
  // localStorage 極小假件（equipment_parser 快取層會走 try/catch，給真的更容易測）
  const storageMap = new Map();
  const localStorage = {
    get length() { return storageMap.size; },
    key: i => [...storageMap.keys()][i] ?? null,
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: k => storageMap.delete(k)
  };
  const AbortController = class {
    constructor() { this.signal = { aborted: false }; }
    abort() { this.signal.aborted = true; }
  };
  const DOMParser = class {
    parseFromString(html) { return { body: { textContent: String(html).replace(/<[^>]*>/g, '') } }; }
  };
  // Leaflet 最小假件：只有模組載入期會用到的部分
  const L = {
    layerGroup: () => ({
      _layers: [],
      addLayer(l) { this._layers.push(l); },
      clearLayers() { this._layers = []; },
      getLayers() { return this._layers.slice(); },
      addTo() { return this; }, removeLayer() { return this; }
    }),
    latLngBounds: () => ({ isValid: () => false, extend() { return this; } }),
    divIcon: (opts) => opts,
    DomEvent: { disableClickPropagation() {}, disableScrollPropagation() {} }
  };
  const sandbox = vm.createContext({
    window, document, L, console,
    URL, URLSearchParams, TextDecoder,
    navigator: { userAgent, onLine: true },
    localStorage, AbortController, DOMParser,
    setTimeout, clearTimeout, Promise, performance,
    // osm_facilities.js 載入即進 initOSM() 的輪詢；沙箱不需要真的輪詢回呼
    setInterval: () => 0, clearInterval: () => {}
  });
  return { sandbox, window, document };
}

export function load(ctx, file) {
  const src = readFileSync(path.join(SRC, file), 'utf8');
  vm.runInContext(src, ctx.sandbox, { filename: file });
}

// 依載入順序打包常用的整套模組（url_params → shape_utils → map_state → …）
export function loadApp(env = {}) {
  const ctx = createContext(env);
  load(ctx, 'url_params.js');
  load(ctx, 'shape_utils.js');
  load(ctx, 'map_state.js');
  load(ctx, 'geo_shapes.js');
  load(ctx, 'search_utils.js');
  load(ctx, 'markers_render.js');
  load(ctx, 'submarine_cable.js');
  load(ctx, 'equipment_parser.js');
  return ctx;
}

// OSM 圖層模組的最小可載入組合：escapeHtml 由 map_state.js 以全域提供（正式站腳本順序亦然）
export function loadOSM(env = {}) {
  const ctx = createContext(env);
  load(ctx, 'url_params.js');
  load(ctx, 'map_state.js');
  load(ctx, 'osm_facilities.js');
  return ctx;
}
