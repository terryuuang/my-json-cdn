// Service Worker 測試沙箱：把上線中的 sw.js 原檔放進 Node vm 執行，
// 注入可控 fetch / caches / self 假件，驅動 install/activate/fetch/message。
// 沿用 load.mjs 精神：測的就是上線那份碼，零依賴、無 mock 框架。
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

const SW_PATH = path.resolve(import.meta.dirname, '../../sw.js');

// Node 的 Request() 不接受相對 URL；真實 SW 會以腳本 origin 解析，
// 這裡用同規則的 shim 對齊瀏覽器行為
function makeRequestClass(origin) {
  return class SwRequest {
    constructor(input, init = {}) {
      const base = origin + '/';
      if (input instanceof SwRequest) this.url = input.url;
      else if (typeof input === 'string') this.url = new URL(input, base).href;
      else this.url = new URL(input.href ?? input.url ?? input, base).href;
      this.method = init.method || (input instanceof SwRequest ? input.method : 'GET');
      this.mode = init.mode || (input instanceof SwRequest ? input.mode : 'cors');
      this.headers = init.headers || new Headers();
    }
  };
}

export function createSwContext({ hostname = 'atlas.test', fetchImpl } = {}) {
  const origin = `https://${hostname}`;
  const Request = makeRequestClass(origin);
  const listeners = {};
  const stores = new Map(); // cache 名稱 → Map(url → Response)，插入序即 cache.keys() 順序
  const stats = { skips: 0, claims: 0, updates: 0, unregistered: 0, navigations: 0 };

  function normalize(input) {
    if (typeof input === 'string') return new URL(input, origin + '/').href;
    return new URL(input.url ?? input.href ?? input, origin + '/').href;
  }

  function makeCache(map) {
    return {
      async addAll(requests) {
        for (const request of requests) {
          const response = await fetchImpl(new Request(request.url ?? request));
          if (!response.ok) throw new Error(`addAll rejected: ${request.url ?? request}`);
          map.set(normalize(request.url ?? request), response);
        }
      },
      async match(input) { return map.get(normalize(input)); },
      async put(input, response) { map.set(normalize(input), response); },
      async keys() { return [...map.keys()].map(url => ({ url })); },
      async delete(input) { return map.delete(normalize(input)); }
    };
  }

  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      return makeCache(stores.get(name));
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); }
  };

  const self = {
    location: { hostname, origin, href: origin + '/' },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    skipWaiting: async () => { stats.skips++; },
    clients: {
      async matchAll() { return []; },
      async get() { return null; },
      async claim() { stats.claims++; }
    },
    registration: {
      async unregister() { stats.unregistered++; },
      async update() { stats.updates++; }
    }
  };

  // sw.js 頂層以函數參數注入依賴並回傳內部常量，讓測試能讀 CACHE_NAME/ASSETS
  const source = readFileSync(SW_PATH, 'utf8');
  const sandbox = vm.createContext({ console, URL, URLSearchParams, Promise, TextEncoder, Date, Math, JSON, Set, Map, Array, Object, Error, RegExp, String, Number, Boolean, Response, Headers, AbortController, setTimeout, clearTimeout });
  sandbox.globalThis = sandbox;
  const body = `(function (self, caches, fetch, Request, Response, Headers, AbortController, setTimeout, clearTimeout) {
${source}
return { APP_VERSION, CACHE_NAME, DATA_CACHE, CORE_ASSETS, CDN_ASSETS, ASSETS, MAIN_DATA, LEGACY_HOST };
})`;
  const run = vm.runInContext(body, sandbox, { filename: 'sw.js' });
  const scope = run(self, caches, fetchImpl, Request, Response, Headers, AbortController, setTimeout, clearTimeout);

  function runListeners(type, event) {
    const waits = [];
    event.waitUntil = p => waits.push(Promise.resolve(p));
    for (const fn of listeners[type] || []) fn(event);
    return { waits, done: Promise.allSettled(waits) };
  }

  return {
    Request,
    scope,
    stats,
    stores,
    fetchImpl,
    async fireInstall() { return runListeners('install', {}); },
    async fireActivate() { return runListeners('activate', {}); },
    fireFetch(request) {
      const event = { request, clientId: 'c1' };
      const waits = [];
      event.waitUntil = p => waits.push(Promise.resolve(p));
      let responded = null;
      event.respondWith = p => { responded = Promise.resolve(p); };
      for (const fn of listeners.fetch || []) fn(event);
      return { responded, waits, done: Promise.allSettled(waits) };
    },
    fireMessage(data) {
      const messages = [];
      const event = { data, ports: [{ postMessage: m => messages.push(m) }] };
      const waits = [];
      event.waitUntil = p => waits.push(Promise.resolve(p));
      for (const fn of listeners.message || []) fn(event);
      return { messages, done: Promise.allSettled(waits) };
    }
  };
}

// 常用資料夾帶：成功 fetch（可注入單點失敗）
export function okFetch({ failOn = null, delayMs = 0 } = {}) {
  const calls = [];
  const impl = async request => {
    calls.push(request.url);
    if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
    if (failOn && failOn(request.url)) return new Response('boom', { status: 503 });
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  impl.calls = calls;
  return impl;
}
