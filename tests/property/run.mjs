#!/usr/bin/env node
// ==========================================================
// 屬性測試（property tests）——把歷年修過的 bug 變成「對任意輸入都成立」
// 的斷言，而不只是当初那個案例的回歸測試。
//
//   執行：node tests/property/run.mjs   （零依賴、固定種子、可重現）
//
// 每個 property 名稱都標註它保護的修复/不變量，對應說明見 INVARIANTS.md。
// ==========================================================
import { existsSync, readFileSync } from 'node:fs';
import { property, assert, summary, Rand } from './harness.mjs';
import { loadApp, createContext, load } from './load.mjs';
import { createSwContext, okFetch } from './sw_harness.mjs';

const DEFAULT_RED = '#ef4444';

// ----------------------------------------------------------
// 共用小工具
// ----------------------------------------------------------
function qp(entries) { return new URLSearchParams(entries).toString(); }

// 獨立 haversine 實作（asin 形式），與站內 atan2 形式互相驗證
function haversineRef(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

// 迷你 XML 良構檢查：標籤配對 + 文字節點不得有裸 & < >
// （先拿掉 XML 宣告與註解——<?xml…?> 不是文字節點，也不該被標籤掃描器看見）
function xmlIssues(xml) {
  xml = xml.replace(/<\?[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '');
  const stack = [];
  const tagRe = /<(\/?)([A-Za-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>])*?)(\/?)>/g;
  let last = 0;
  const textChunks = [];
  let m;
  while ((m = tagRe.exec(xml))) {
    textChunks.push(xml.slice(last, m.index));
    last = tagRe.lastIndex;
    const [, closing, name, , selfClose] = m;
    if (selfClose) continue;
    if (closing) {
      if (stack.pop() !== name) return `標籤不配對：/</${name}>`;
    } else stack.push(name);
  }
  textChunks.push(xml.slice(last));
  if (stack.length) return `未關閉標籤：${stack.join(',')}`;
  if (/<(?!\/?[A-Za-z][\w:-]*|!|\?)/.test(xml)) return '文字中出現裸 <';
  for (const chunk of textChunks) {
    if (/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/.test(chunk)) return `文字中出現裸 &：${chunk.slice(0, 40)}`;
    if (chunk.includes('<') || chunk.includes('>')) return `文字中出現裸 <>：${chunk.slice(0, 40)}`;
  }
  return null;
}

function kmlCoordRings(kml) {
  const rings = [];
  const re = /<coordinates>([\s\S]*?)<\/coordinates>/g;
  let m;
  while ((m = re.exec(kml))) {
    rings.push(m[1].trim().split(/\s+/).filter(Boolean).map(pair => pair.split(',').map(Number)));
  }
  return rings;
}

// 與 v0.8.0 前 searchFeatures 逐字相同的參考實作（僅 fuzzyMatch/轉換改注入）
function makeLegacySearch(utils) {
  const { fuzzyMatch, traditional2Simplified } = utils;
  return function legacySearchFeatures(features, query, options = {}) {
    const { searchFields = ['名稱', '說明', 'layer'], maxResults = 50, minQueryLength = 1 } = options;
    if (!query || query.trim().length < minQueryLength) return [];
    const trimmedQuery = query.trim();
    const results = [];
    for (const feature of features) {
      if (!feature.properties || feature.geometry?.type !== 'Point') continue;
      if (!feature.geometry.coordinates?.slice(0, 2).every(Number.isFinite)) continue;
      let matched = false, matchedField = '', matchScore = 0;
      for (const field of searchFields) {
        const fieldValue = feature.properties[field];
        if (!fieldValue) continue;
        if (fuzzyMatch(fieldValue, trimmedQuery)) {
          matched = true; matchedField = field;
          const normalizedField = traditional2Simplified(fieldValue.toString().toLowerCase());
          const normalizedQuery = traditional2Simplified(trimmedQuery.toLowerCase());
          if (normalizedField === normalizedQuery) matchScore = 100;
          else if (normalizedField.startsWith(normalizedQuery)) matchScore = 80;
          else matchScore = 50;
          break;
        }
      }
      if (matched) {
        results.push({
          feature, matchedField, matchScore,
          displayName: feature.properties['名稱'] || feature.properties.name || '未命名',
          layer: feature.properties.layer || '未分類',
          coordinates: feature.geometry.coordinates,
          source: 'local'
        });
      }
      if (results.length >= maxResults) break;
    }
    results.sort((a, b) => b.matchScore - a.matchScore);
    return results;
  };
}

function randomFeature(r) {
  const kind = r.int(0, 9);
  const props = {};
  if (kind < 7 || r.bool(0.7)) {
    if (r.bool()) props['名稱'] = (r.bool(0.4) ? r.cjk(6) : 'Site ' + r.int(1, 99)) + (r.bool(0.5) ? ' 機場' : '');
    if (r.bool(0.3)) props.name = 'Name-' + r.int(1, 99);
    if (r.bool(0.6)) props['說明'] = r.cjk(20) + '（裝備：' + r.pick(['殲-16', 'HQ-9', '雷達車']) + '）';
    if (r.bool(0.7)) props.layer = r.pick(['解放軍火箭軍', '解放軍空軍、海軍航空兵基地及設施', '武裝警察、海外軍事設施及其他分類']);
  }
  const type = kind === 8 ? 'LineString' : kind === 9 ? 'Point' : 'Point';
  const coord = kind === 7 ? [NaN, 1] : [r.int(-180, 180) + r.next(), r.int(-80, 80) + r.next()];
  return { type: 'Feature', properties: kind === 0 && r.bool(0.5) ? null : props, geometry: { type, coordinates: coord } };
}

// ----------------------------------------------------------
// 1) URL 參數（修復 v0.7.6：hash 逐鍵整組覆蓋查詢字串、寫回回到原來那一側）
// ----------------------------------------------------------
await property('URL: read() 永遠是 hash 逐鍵整組覆蓋 query（修復 v0.7.6）', { iterations: 150 }, (r) => {
  const keyCount = r.int(1, 4);
  const keys = Array.from({ length: keyCount }, (_, i) => 'k' + i);
  const queryPairs = [], hashPairs = [];
  keys.forEach(k => {
    if (r.bool(0.7)) queryPairs.push([k, r.pick(['q', 'circle', '5'])]);
    if (r.bool(0.7)) hashPairs.push([k, r.pick(['h', 'point', '9'])], ...(r.bool(0.3) ? [[k, 'extra']] : []));
  });
  const ctx = loadApp({ search: '?' + qp(queryPairs), hash: '#' + qp(hashPairs) });
  const merged = ctx.window.UrlParams.read();
  const q = new URLSearchParams(qp(queryPairs)), h = new URLSearchParams(qp(hashPairs));
  for (const k of new Set([...q.keys(), ...h.keys()])) {
    const expected = h.getAll(k).length ? h.getAll(k) : q.getAll(k);
    assert(JSON.stringify(merged.getAll(k)) === JSON.stringify(expected),
      `key=${k} merged=${JSON.stringify(merged.getAll(k))} expected=${JSON.stringify(expected)}`);
  }
});

await property('URL: 被 hash 遮蔽的 query 鍵寫回後仍被遮蔽，新值生效（調色寫回 bug）', { iterations: 150 }, (r) => {
  const ctx = loadApp({ search: '?shape=circle&radius=50', hash: '#shape=point&lat=25' });
  const merged = ctx.window.UrlParams.read();
  assert(merged.get('shape') === 'point', 'hash 應覆蓋 query 的 shape');
  merged.set('color', r.pick(['#ff0000', 'red']));
  ctx.window.UrlParams.commit(merged);
  const after = ctx.window.UrlParams.read();
  assert(after.get('color') === merged.get('color'), `寫回的 color 遺失：${after.get('color')}`);
  assert(after.get('shape') === 'point', `shadowed query 浮出：${after.get('shape')}`);
  assert(after.get('radius') === '50', '未被動的 query 鍵不应消失');
  // 註：查詢字串裡被遮蔽的舊值依設計保留（不順手刪作者連結資料）
  assert(ctx.window.location.search.includes('shape=circle'), '被遮蔽舊值應原樣保留在 ?');
});

await property('URL: 未動過的 hash 片段逐字保留（#ais= 大 payload 不得重編碼）', { iterations: 100 }, (r) => {
  const payload = 'EVERGREEN%20STAR|%E9%95%B7%E6%A5%AD|' + r.int(1000, 9999) + '-raw+plus';
  const ctx = loadApp({ hash: '#ais=' + payload + '&lat=25' });
  const merged = ctx.window.UrlParams.read();
  merged.set('radius', '77');
  ctx.window.UrlParams.commit(merged);
  assert(ctx.window.location.hash.includes('ais=' + payload), `ais 原文被改寫：${ctx.window.location.hash}`);
  assert(ctx.window.UrlParams.rawHashValue('ais') === payload, 'rawHashValue 必須回傳未解碼原文');
  assert(ctx.window.UrlParams.read().get('radius') === '77');
});

await property('URL: 任何亂碼 hash/query 都不拋例外，讀不到退回空（防禦性解析）', { iterations: 200 }, (r) => {
  const ctx = loadApp({ search: '?' + r.text(40), hash: '#' + r.text(60) });
  const merged = ctx.window.UrlParams.read();
  assert(merged instanceof ctx.sandbox.URLSearchParams || typeof merged.get === 'function');
  ctx.window.UrlParams.commit(merged); // 不擲 exception 即過
});

await property('URL: hashHas 涵蓋純錨點寫法（#ais 不含 = 也算有）', { iterations: 30 }, (r) => {
  const pure = loadApp({ hash: '#ais' });
  assert(pure.window.UrlParams.hashHas('ais'), '#ais 應被視為帶 ais');
  assert(pure.window.UrlParams.hashHas('AIS'), '大小寫不敏感');
  assert(!pure.window.UrlParams.hashHas('shape'));
  const keyed = loadApp({ hash: '#ais=x&b=1' });
  assert(keyed.window.UrlParams.hashHas('ais'));
});

// ----------------------------------------------------------
// 2) 圖形顏色（修復 v0.4/v0.5.x：不合法顏色一律退回預設紅）
// ----------------------------------------------------------
await property('COLOR: normalizeShapeColor 輸出恆為 null 或合法 #rrggbb，且冪等', { iterations: 300 }, (r) => {
  const { shapeUtils } = loadApp().window;
  const inputs = [r.text(8), r.pick(['#abc', '#AABBCC', 'aabbcc', 'red', 'RED ', ' #ff0000 ', '#ff00', '#gg0000', 'taylor', '', null, 42, {}])];
  for (const input of inputs) {
    const out = shapeUtils.normalizeShapeColor(input);
    assert(out === null || /^#[0-9a-f]{6}$/.test(out), `非法輸出 ${out} 來自 ${JSON.stringify(input)}`);
    if (out) assert(shapeUtils.normalizeShapeColor(out) === out, '冪等失敗');
  }
});

await property('COLOR: shadeShapeColor 恆產合法色；中亮色加深、暗色提亮（邊框深/內部淡）', { iterations: 200 }, (r) => {
  const { shapeUtils } = loadApp().window;
  const color = r.pick(['#ef4444', '#000000', '#ffffff', '#101820', r.pick(['#ff0000', '#00ff00', '#0000ff'])]);
  const shaded = shapeUtils.shadeShapeColor(color);
  assert(/^#[0-9a-f]{6}$/.test(shaded), `shade 輸出非法：${shaded}`);
  const luma = hex => { const n = parseInt(hex.slice(1), 16); return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255; };
  if (luma(color) >= 0.22) assert(luma(shaded) < luma(color), `${color} 邊框未加深`);
  else assert(luma(shaded) >= luma(color), `${color} 暗色邊框未提亮`);
});

await property('COLOR: 任意垃圾 color=/N_color= 參數都退回預設紅；合法時 per-shape > 全域', { iterations: 150 }, (r) => {
  const { shapeUtils } = loadApp().window;
  const junk = new URLSearchParams('shape=circle&lat=25&lng=120&radius=10&color=' + encodeURIComponent(r.text(6)));
  const parsed = shapeUtils.parseShapeParams(junk);
  assert(parsed.shapes.every(s => s.color === DEFAULT_RED), `垃圾顏色未退回預設：${JSON.stringify(parsed.shapes.map(s => s.color))}`);
  assert(parsed.color === null, '垃圾全域 color 應回 null');
  const spec = new URLSearchParams('shape=multi&circle=120,25,10&circle=121,26,5&circle_color=teal&circle_color=' + encodeURIComponent(r.text(5)));
  const multi = shapeUtils.parseShapeParams(spec);
  assert(multi.shapes.length === 2);
  assert(multi.shapes[0].color === shapeUtils.normalizeShapeColor('teal'), '第一圈應取 circle_color[0]=teal');
  assert(multi.shapes[1].color === DEFAULT_RED, '第二圈的垃圾色應退回預設紅');
});

// ----------------------------------------------------------
// 3) 參數解析：單位/半徑/bbox/文字（AGENTS.md 記錄的預設值契約）
// ----------------------------------------------------------
await property('SHAPE: 半徑恒等於 radius×unit 換算；unit 不認得時視同 nm（1.852）', { iterations: 200 }, (r) => {
  const { shapeUtils } = loadApp().window;
  const unit = r.pick(['nm', 'km', 'm', 'NM', 'furlong', '']);
  const radius = r.int(1, 500);
  const p = new URLSearchParams(`shape=multi&circle=120,25,${radius}&unit=${unit}`);
  const parsed = shapeUtils.parseShapeParams(p);
  const kmPer = shapeUtils.unitToKm(unit);
  assert(Math.abs(kmPer - (['km'].includes(unit.toLowerCase()) ? 1 : unit.toLowerCase() === 'm' ? 1 / 1000 : 1.852)) < 1e-12);
  const circle = parsed.shapes[0];
  assert(circle && Math.abs(circle.radiusKm - radius * kmPer) < 1e-9, `半徑換算錯：${circle?.radiusKm} vs ${radius * kmPer}`);
});

await property('SHAPE: 單一 point 模式未帶 radius 時恆為 50 km（分享連結契約）', { iterations: 60 }, (r) => {
  const { shapeUtils } = loadApp().window;
  const p = new URLSearchParams(`shape=point&lat=${20 + r.next() * 20}&lng=${110 + r.next() * 20}`);
  const parsed = shapeUtils.parseShapeParams(p);
  assert(parsed.shapes.length === 1 && parsed.shapes[0].radiusKm === 50);
});

await property('SHAPE: parseFloat 無法解析的座標/不足頂點永不產生圖形（寧可不畫，不畫錯）', { iterations: 250 }, (r) => {
  const { shapeUtils } = loadApp().window;
  // 注意：站內用 parseFloat 寬鬆解析（見 INVARIANTS.md 反例 C-1），所以只測
  // 「parseFloat 得 NaN」的真正垃圾；'120,25,x' 這種數字開頭的值是刻意容許的
  const junk = r.pick(['abc', 'NaN', '.', ',,', 'undefined', 'x,y', ' ', 'abc,def']);
  const variants = [
    `shape=point&lat=${junk}&lng=${junk}`,
    `shape=line&line=${junk}`,
    `shape=polygon&poly=${junk}`,
    `shape=bbox&bbox=${junk}`,
    `shape=circle&lat=${junk}&lng=120&radius=${junk}`,
    `shape=sector&lat=25&lng=120&radius=10&start=${junk}&end=90`
  ];
  const parsed = shapeUtils.parseShapeParams(new URLSearchParams(r.pick(variants)));
  assert(parsed.shapes.length === 0, `垃圾輸入竟產生圖形：${JSON.stringify(parsed.shapes)}`);
});

await property('SHAPE: 每個圖形有唯一 uid 與 colorParam 索引；顏色優先序 per-shape>global>預設', { iterations: 150 }, (r) => {
  const { shapeUtils } = loadApp().window;
  const p = new URLSearchParams(`shape=multi&circle=120,25,10&line=120,25;121,26&poly=120,25;121,26;122,27&color=blue&poly_color[0]=green`);
  const parsed = shapeUtils.parseShapeParams(p);
  assert(parsed.shapes.length === 3);
  const uids = new Set(parsed.shapes.map(s => s.uid));
  assert(uids.size === parsed.shapes.length, 'uid 重複');
  parsed.shapes.forEach((s, i) => { assert(s.uid === `sh${i}`); assert(s.color && /^#[0-9a-f]{6}$/.test(s.color)); });
  const [circle, line, poly] = parsed.shapes;
  assert(circle.color === shapeUtils.normalizeShapeColor('blue'), 'circle 應套全域 blue');
  assert(line.color === shapeUtils.normalizeShapeColor('blue'));
  assert(poly.color === shapeUtils.normalizeShapeColor('green'), 'poly_color[0]=green 應蓋過全域 blue');
});

// ----------------------------------------------------------
// 4) 幾何不变量（扇形/圓形/KML）
// ----------------------------------------------------------
await property('GEO: calculateDistance 對稱、自距 0、三角不等式，且與獨立 asin 實作一致', { iterations: 300 }, (r) => {
  const app = loadApp().sandbox; // 頂部函式掛在腳本全域（vm sandbox），非 window
  const { calculateDistance } = app;
  const p = () => [r.int(-85, 85) + r.next(), r.int(-179, 179) + r.next()];
  const [a1, a2] = p(), [b1, b2] = p(), [c1, c2] = p();
  const d = calculateDistance(a1, a2, b1, b2);
  assert(d >= 0 && Number.isFinite(d));
  assert(Math.abs(d - calculateDistance(b1, b2, a1, a2)) < 1e-9, '對稱性破壞');
  assert(calculateDistance(a1, a2, a1, a2) < 1e-12, 'd(p,p) 應為 0');
  assert(calculateDistance(a1, a2, c1, c2) <= d + calculateDistance(b1, b2, c1, c2) + 1e-9, '三角不等式破壞');
  assert(Math.abs(d - haversineRef(a1, a2, b1, b2)) < 1e-6, `兩套 haversine 不一致：${d} vs ${haversineRef(a1, a2, b1, b2)}`);
});

await property('GEO: 圓形 KML 每個頂點到圓心距離 = 半徑（球面 destination 與 haversine 互證）', { iterations: 120 }, (r) => {
  const { shapeUtils } = loadApp().window;
  const { calculateDistance } = loadApp().sandbox;
  const center = [r.int(110, 130) + r.next(), r.int(-60, 60) + r.next()];
  const radiusKm = r.int(1, 2000);
  const kml = shapeUtils.buildShapeKml({ geometry: { type: 'Circle', center, radiusKm } });
  assert(!xmlIssues(kml), xmlIssues(kml));
  const ring = kmlCoordRings(kml)[0];
  assert(ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1], '環未閉合');
  for (const [lng, lat] of ring) {
    const d = calculateDistance(center[1], center[0], lat, lng);
    assert(Math.abs(d - radiusKm) < Math.max(1e-3, radiusKm * 1e-6), `頂點半徑 ${d} ≠ ${radiusKm}`);
    assert(Math.abs(lat) <= 90 && Math.abs(lng) <= 180, '座標超出地球範圍');
  }
});

await property('GEO: 扇形弧上點方位角落在 [start,end] 順時針區間內（跨 0° 正確）', { iterations: 120 }, (r) => {
  const { shapeUtils } = loadApp().window;
  const center = { lat: r.int(-60, 60) + r.next(), lng: r.int(100, 140) + r.next() };
  const start = r.int(0, 359), sweep = r.int(1, 350);
  const end = (start + sweep) % 360;
  const latlngs = shapeUtils.buildSectorLatLngs(center, r.int(10, 900), start, end);
  latlngs.slice(1).forEach(([lat, lng]) => {
    const bearing = shapeUtils.bearingDeg(center.lat, center.lng, lat, lng);
    // 端點容忍 1e-6°：destination 公式在 start/end 方位角落點有浮點進位
    // （例如 start=339 算出 338.99999999999886），數學上仍在射線上
    const norm = ((bearing % 360) + 360) % 360;
    const circDist = a => Math.min(Math.abs(norm - a), 360 - Math.abs(norm - a));
    assert(shapeUtils.angleInRangeCW(bearing, start, end)
      || circDist(start) < 1e-6 || circDist(end) < 1e-6, `方位角 ${bearing} 不在 ${start}→${end}`);
  });
});

// ----------------------------------------------------------
// 5) KML 匯出良構（修復 v0.2.x 系列：閉環/跳脫/張角）
// ----------------------------------------------------------
await property('KML: 任意文字/幾何匯出的 XML 都良構且閉環（轉義 bug 的泛化）', { iterations: 150 }, (r) => {
  const { shapeUtils } = loadApp().window;
  const nasty = r.text(30) + '</description><hack>' + r.text(10);
  const geometries = [
    { type: 'Point', coordinates: [120.1, 25.2] },
    { type: 'LineString', coordinates: [[120, 25], [121, 26], [122, 27]] },
    { type: 'Polygon', coordinates: r.bool() ? [[120, 25], [121, 25], [121, 26]] : [[120, 25], [121, 25], [121, 26], [120, 25]] },
    { type: 'Rectangle', bounds: { west: 119, south: 24, east: 121, north: 26 } },
    { type: 'Circle', center: [120, 25], radiusKm: r.int(1, 500) },
    { type: 'Sector', center: [120, 25], radiusKm: r.int(1, 500), startDeg: r.int(0, 359), endDeg: r.int(0, 359) }
  ];
  const geometry = r.pick(geometries);
  const kml = shapeUtils.buildShapeKml({ name: nasty, description: nasty, geometry, color: r.pick([DEFAULT_RED, 'teal', r.text(4)]) });
  assert(kml.length > 0);
  const issue = xmlIssues(kml);
  assert(!issue, `${issue}｜geometry=${geometry.type}｜name=${JSON.stringify(nasty)}`);
  kmlCoordRings(kml).forEach(ring => {
    ring.forEach(([lng, lat]) => assert(Math.abs(lat) <= 90 && Math.abs(lng) <= 180, `座標越界 ${lng},${lat}`));
  });
  const polys = kml.match(/<LinearRing>/g) || [];
  kml.match(/<LinearRing><coordinates>([\s\S]*?)<\/coordinates>/g)?.forEach(block => {
    const pairs = block.replace(/<\/?[^>]+>/g, '').trim().split(/\s+/).map(p => p.split(',').map(Number));
    assert(pairs.length >= 4, `線環頂點不足：${pairs.length}`);
    const first = pairs[0], last = pairs[pairs.length - 1];
    assert(first[0] === last[0] && first[1] === last[1], 'LinearRing 未閉合');
  });
});

await property('KML: 多圖形匯出每個 styleUrl 都有對應 Style；空匯出回傳空字串', { iterations: 80 }, (r) => {
  const { shapeUtils } = loadApp().window;
  const colors = Array.from({ length: r.int(1, 4) }, () => r.pick(['#ef4444', '#16a34a', r.text(3)]));
  const placemarks = colors.map((c, i) => ({
    name: 'p' + i, description: 'd', color: c,
    geometry: { type: 'Point', coordinates: [120 + i, 25] }
  }));
  const kml = shapeUtils.buildShapesKml({ placemarks });
  assert(!xmlIssues(kml), xmlIssues(kml));
  const ids = new Set([...kml.matchAll(/<Style id="([^"]+)"/g)].map(m => m[1]));
  for (const m of kml.matchAll(/<styleUrl>#([^<]+)<\/styleUrl>/g)) {
    assert(ids.has(m[1]), `styleUrl 指向不存在的 Style：${m[1]}`);
  }
  assert(shapeUtils.buildShapesKml({ placemarks: [] }) === '');
  assert(shapeUtils.buildShapeKml({ geometry: null }) === '');
  assert(shapeUtils.buildShapeKml({ geometry: { type: 'Bogus' } }) === '');
});

// ----------------------------------------------------------
// 6) 搜尋索引 ≡ 逐筆比對（v0.8.0 效能重構的正確性契約）
// ----------------------------------------------------------
await property('SEARCH: 索引化搜尋與 v0.8.0 前的逐筆實作逐字相同（含平手順序）', { iterations: 120 }, (r) => {
  const { searchUtils } = loadApp().window;
  const legacy = makeLegacySearch(searchUtils);
  const features = Array.from({ length: r.int(10, 60) }, () => randomFeature(r));
  searchUtils.prepareSearchIndex(features);
  const fields = ['名稱', 'name', '說明', 'layer'];
  const opts = { searchFields: fields.filter(() => r.bool(0.75)), maxResults: r.pick([1, 5, 50]) };
  if (!opts.searchFields.length) opts.searchFields = ['名稱'];
  const query = r.pick(['', '  ', '機', '軍', 'Site ', 'site', r.cjk(2), '雷達車', 'Name-', 'zzz不存在 ']);
  const a = searchUtils.searchFeatures(features, query, opts);
  const b = legacy(features, query, opts);
  assert(a.length === b.length, `數量不同 ${a.length} vs ${b.length}（q=${query}）`);
  for (let i = 0; i < a.length; i++) {
    assert(a[i].feature === b[i].feature && a[i].matchScore === b[i].matchScore && a[i].matchedField === b[i].matchedField,
      `第 ${i} 筆不同：${JSON.stringify(a[i].displayName)} vs ${JSON.stringify(b[i].displayName)}（q=${query}）`);
  }
});

await property('SEARCH: 結果必真匹配、分數不递增、不超過 maxResults（無假陽性）', { iterations: 150 }, (r) => {
  const { searchUtils } = loadApp().window;
  const features = Array.from({ length: 40 }, () => randomFeature(r));
  searchUtils.prepareSearchIndex(features);
  const query = r.pick(['機', '軍', 'S', 'name', '空', '不存在XYZ']);
  const nq = searchUtils.traditional2Simplified(query.trim().toLowerCase());
  const opts = { searchFields: ['名稱', 'name', '說明', 'layer'], maxResults: r.int(1, 10) };
  const results = searchUtils.searchFeatures(features, query, opts);
  assert(results.length <= opts.maxResults);
  for (let i = 1; i < results.length; i++) assert(results[i - 1].matchScore >= results[i].matchScore, '分數排序錯誤');
  for (const res of results) {
    const hit = opts.searchFields.some(field => {
      const v = res.feature.properties[field];
      return v && searchUtils.traditional2Simplified(String(v).toLowerCase()).includes(nq);
    });
    assert(hit, `假陽性：${res.displayName} 沒有任何欄位含 ${query}`);
  }
});

await property('SEARCH: 索引未建立/非索引陣列時退回逐筆路徑，結果仍相同', { iterations: 60 }, (r) => {
  const { searchUtils } = loadApp().window; // 未呼叫 prepareSearchIndex
  const features = Array.from({ length: 25 }, () => randomFeature(r));
  const legacy = makeLegacySearch(searchUtils);
  const query = r.pick(['機', '軍', 'Site']);
  const opts = { searchFields: ['名稱', 'name', '說明', 'layer'], maxResults: 50 };
  const a = searchUtils.searchFeatures(features, query, opts);
  const b = legacy(features, query, opts);
  assert(a.length === b.length && a.every((x, i) => x.feature === b[i].feature && x.matchScore === b[i].matchScore));
});

await property('SEARCH: 分段建立的索引與一次建立的結果逐字相同', { iterations: 12 }, async (r) => {
  const make = () => {
    const ctx = createContext();
    ctx.sandbox.OpenCC = { Converter: () => text => text.replaceAll('機', '机').replaceAll('軍', '军') };
    load(ctx, 'search_utils.js');
    return ctx.window.searchUtils;
  };
  const sync = make();
  const sliced = make();
  const features = Array.from({ length: r.int(0, 60) }, () => randomFeature(r));
  sync.prepareSearchIndex(features);
  await sliced.prepareSearchIndexWhenIdle(features);
  const opts = { searchFields: ['名稱', 'name', '說明', 'layer'], maxResults: 50 };
  for (const query of ['機', '机', '军', 'Site', '不存在XYZ']) {
    const a = sync.searchFeatures(features, query, opts);
    const b = sliced.searchFeatures(features, query, opts);
    assert(a.length === b.length && a.every((x, i) => x.feature === b[i].feature &&
      x.matchScore === b[i].matchScore && x.matchedField === b[i].matchedField), `結果不同（q=${query}）`);
  }
});

// 可控制時鐘與腳本載入成敗的 OpenCC 環境
function makeOpenCCLoader() {
  const ctx = createContext();
  const env = { now: 1e12, scripts: [] };
  ctx.sandbox.Date = class extends Date { static now() { return env.now; } };
  ctx.document.createElement = () => ({ style: {}, setAttribute() {}, addEventListener() {} });
  ctx.document.head.appendChild = el => env.scripts.push(el);
  env.succeed = el => {
    ctx.sandbox.OpenCC = { Converter: () => text => text.replaceAll('東', '东') };
    el.onload();
  };
  load(ctx, 'search_utils.js');
  env.utils = ctx.window.searchUtils;
  return env;
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const eastFeatures = count => Array.from({ length: count }, (_, i) => ({
  type: 'Feature', properties: { 名稱: `東部${i}`, 說明: '測'.repeat(200) }, geometry: { type: 'Point', coordinates: [121, 24] }
}));

await property('SEARCH: OpenCC 載入失敗於冷卻後重試，冷卻期間不重複下載', { iterations: 1 }, async () => {
  const env = makeOpenCCLoader();
  const { utils, scripts } = env;
  for (let failures = 1; failures <= 4; failures++) {
    const attempt = utils.ensureOpenCC();
    assert(utils.ensureOpenCC() === attempt, '下載中應共用同一個 promise');
    assert(scripts.length === failures, '冷卻結束後應重試一次');
    scripts.at(-1).onerror();
    assert(!await attempt);
    // 建索引會密集觸發轉換，不得消耗重試機會
    await utils.prepareSearchIndexWhenIdle(eastFeatures(50));
    env.now += 29999;
    assert(!await utils.ensureOpenCC() && scripts.length === failures, '冷卻期間不得重新下載');
    env.now += 1;
  }
  const retry = utils.ensureOpenCC();
  env.succeed(scripts.at(-1));
  assert(await retry && utils.isOpenCCReady(), '重試成功後應就緒');
  env.now += 60000;
  await utils.ensureOpenCC();
  assert(scripts.length === 5, '就緒後不再下載');
});

await property('SEARCH: 字典在建索引途中或完成後才就緒，繁簡查詢皆不漏結果', { iterations: 1 }, async () => {
  for (const midway of [true, false]) {
    const env = makeOpenCCLoader();
    const { utils, scripts } = env;
    const features = eastFeatures(midway ? 20000 : 300);
    const building = utils.prepareSearchIndexWhenIdle(features);
    scripts[0].onerror();
    if (midway) await new Promise(resolve => setTimeout(resolve, 40)); // 已完成部分分段
    else await building;
    env.now += 30000;
    const retry = utils.ensureOpenCC();
    env.succeed(scripts[1]);
    await retry;
    const check = stage => {
      for (const query of ['東部', '东部']) {
        const hits = utils.searchFeatures(features, query, { maxResults: Infinity }).length;
        assert(hits === features.length, `${midway ? '途中' : '完成後'}就緒、${stage}：${query} 只找到 ${hits}/${features.length}`);
      }
    };
    check('重建期間');
    await building;
    for (let i = 0; i < 20; i++) await tick();
    await new Promise(resolve => setTimeout(resolve, 100));
    check('重建後');
  }
});

await property('MARKERS: 視窗尺寸讀取次數與點位數量無關，各 popup 選項互不共用', { iterations: 20 }, (r) => {
  const ctx = loadApp();
  let reads = 0;
  Object.defineProperty(ctx.window, 'innerWidth', { get() { reads++; return 390; } });
  const bound = [];
  ctx.sandbox.L.marker = () => ({ bindPopup(_html, options) { bound.push(options); }, once() {} });
  ctx.sandbox.L.geoJSON = ({ features }, options) => features.forEach(feature => {
    options.onEachFeature(feature, options.pointToLayer(feature, {}));
  });
  Object.assign(ctx.sandbox, {
    currentMarkers: { addLayer() {}, addTo() {} }, map: null, updateInfoPanel() {},
    createCustomIcon: () => ({}), getLayerIcon: () => ({ svg: '', color: '#000', colorDark: '#fff' })
  });
  const features = Array.from({ length: r.int(2, 50) }, () => ({
    type: 'Feature', properties: { 名稱: 'A', layer: 'B' }, geometry: { type: 'Point', coordinates: [120, 25] }
  }));
  ctx.sandbox.addMarkersForFeatures(features);
  assert(bound.length === features.length, `只綁定 ${bound.length}/${features.length}`);
  assert(reads <= 6, `讀取視窗寬度 ${reads} 次`);
  assert(new Set(bound).size === bound.length, 'popup 選項被共用');
});

// ----------------------------------------------------------
// 7) 文字處理（popup 破版/實體跳脫相關修復）
// ----------------------------------------------------------
await property('TEXT: escapeHtml 與 DOM 語義等價，且無裸 & < > "（反轉可還原）', { iterations: 250 }, (r) => {
  const { escapeHtml } = loadApp().sandbox;
  const s = r.text(40);
  const escaped = escapeHtml(s);
  assert(!/&(?!(amp|lt|gt|quot);)/.test(escaped), `裸 & 残留在 ${escaped}`);
  assert(!/[<>"]/.test(escaped), '未跳脫 < > "');
  const unescaped = escaped.replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
  assert(unescaped === s, '反轉未能還原原文');
});

await property('TEXT: cleanText/formatDescriptionText 輸出無實體殘留、無多餘空白（v0.4 popup 整理修復）', { iterations: 250 }, (r) => {
  const { cleanText, formatDescriptionText } = loadApp().sandbox;
  const s = r.text(60);
  const cleaned = cleanText(s);
  assert(!/&nbsp;|&amp;|&lt;|&gt;|&quot;|&#39;/.test(cleaned), `實體殘留：${cleaned}`);
  assert(cleaned === cleaned.trim() && !/ {2,}/.test(cleaned), '空白未整理');
  const formatted = formatDescriptionText(s.replace(/\u00a0/g, ' '));
  assert(!/&nbsp;|\u00a0|\u3000/.test(formatted), '全形空白/實體殘留');
  if (formatted) formatted.split('\n').forEach(line => assert(line && line === line.trim(), `行內殘留空白：${JSON.stringify(line)}`));
  assert(formatDescriptionText(formatted) === formatted, '第二次整理結果不同（不冪等）');
});

await property('TEXT: toDisplayLayerName 顯示名恆不含「解放軍」（篩選鍵不受影響）', { iterations: 100 }, (r) => {
  const { toDisplayLayerName, getFeatureLayerName } = loadApp().sandbox;
  const name = r.cjk(8) + '解放軍' + r.cjk(4);
  assert(!toDisplayLayerName(name).includes('解放軍'));
  const layer = getFeatureLayerName(r.bool() ? {} : { layer: '' });
  assert(layer && layer.length > 0, '分層名恆非空（固定回退）');
});

await property('INDEX: buildLayerIndex 完整不遺漏（每個點位恰好入桶一次）', { iterations: 80 }, (r) => {
  const { buildLayerIndex, getFeatureLayerName } = loadApp().sandbox;
  const features = Array.from({ length: r.int(5, 50) }, () => randomFeature(r));
  const idx = buildLayerIndex(features);
  const total = Object.values(idx).reduce((sum, list) => sum + list.length, 0);
  assert(total === features.length, `入桶數 ${total} ≠ 輸入 ${features.length}`);
  const seen = new Set();
  Object.values(idx).flat().forEach(f => { assert(!seen.has(f), '同一 feature 入桶兩次'); seen.add(f); });
  Object.entries(idx).forEach(([name, list]) => list.forEach(f => assert(getFeatureLayerName(f.properties || {}) === name)));
});

await property('FILTER: 距離篩選 ≡ 逐一 haversine 判斷，且半徑單調（結果隨 r 擴大而擴張）', { iterations: 100 }, (r) => {
  const { filterFeaturesByDistance, calculateDistance } = loadApp().sandbox;
  const features = Array.from({ length: 30 }, () => ({ ...randomFeature(r), geometry: { type: 'Point', coordinates: [r.int(100, 140) + r.next(), r.int(20, 40) + r.next()] } }));
  const [lat, lng] = [25 + r.next(), 120 + r.next()];
  const r1 = r.int(10, 100), r2 = r1 + r.int(1, 200);
  const set1 = filterFeaturesByDistance(features, lat, lng, r1);
  const set2 = filterFeaturesByDistance(features, lat, lng, r2);
  set1.forEach(f => {
    const d = calculateDistance(lat, lng, f.geometry.coordinates[1], f.geometry.coordinates[0]);
    assert(d <= r1, `入選但超距：${d} > ${r1}`);
    assert(set2.includes(f), '半徑變大竟丟失點位（單調性破壞）');
  });
  features.forEach(f => {
    const d = calculateDistance(lat, lng, f.geometry.coordinates[1], f.geometry.coordinates[0]);
    if (d <= r1) assert(set1.includes(f), '應入選而未入選');
  });
});

await property('RADIUS: 預設搜尋半徑 = 帶座標 50、未帶 100（文檔化契約）', { iterations: 8 }, (r) => {
  const { defaultRadiusKm } = loadApp().sandbox;
  assert(defaultRadiusKm(true) === 50);
  assert(defaultRadiusKm(false) === 100);
});

// ----------------------------------------------------------
// 8) popup 尺寸（修復 v0.7.4：窄視窗破版）
// ----------------------------------------------------------
await property('POPUP: 任何視窗下 maxWidth 不超出視窗、minWidth ≤ maxWidth（v0.7.4 修復泛化）', { iterations: 120 }, (r) => {
  const width = r.int(280, 2400), height = r.int(300, 1600);
  const mobile = width <= 768 || r.bool(0.3);
  const ctx = loadApp({ innerWidth: width, innerHeight: height, userAgent: mobile ? 'iPhone' : 'node' });
  const opts = ctx.window.popupSizeOptions();
  assert(opts.maxWidth <= width, `maxWidth ${opts.maxWidth} > innerWidth ${width}`);
  assert(opts.minWidth <= opts.maxWidth, 'minWidth > maxWidth');
  if (mobile) {
    assert(opts.maxHeight <= height, `maxHeight ${opts.maxHeight} > innerHeight ${height}`);
  }
});

// ----------------------------------------------------------
// 9) 海底電纜 token 比對（修復 v0.7.8：全部未命中退回全開）
// ----------------------------------------------------------
await property('CABLE: token 若含任一電纜正規化子串必命中；否則明確 unmatched，不會靜默消失', { iterations: 150 }, (r) => {
  const { SubmarineCable } = loadApp().window;
  const ids = ['taiwan-matsu-no-4', 'taiwan-penghu-kinmen-matsu-no-2-tpkm2', 'echo', 'optic-asia-1'];
  const norm = SubmarineCable.__test.normalize;
  const rows = ids.map(id => ({ id, name: '電纜 ' + id, normId: norm(id), normName: norm('電纜 ' + id) }));
  SubmarineCable.__test.seedCables(rows);
  const hitId = r.pick(ids);
  const start = r.int(0, Math.max(0, hitId.length - 4));
  const token = hitId.slice(start, start + r.int(4, Math.min(10, hitId.length - start))).toUpperCase();
  const good = SubmarineCable.__test.resolveTokens([token]);
  assert(good.resolved.length >= 1 && good.unmatched.length === 0, `子串 ${token} 應命中：${JSON.stringify(good)}`);
  good.resolved.forEach(id => assert(norm(id).includes(norm(token)) || norm('電纜 ' + id).includes(norm(token)), '命中但正規化不相干'));
  const junk = SubmarineCable.__test.resolveTokens(['QQXWZ9']);
  assert(junk.resolved.length === 0 && junk.unmatched.length === 1, '無厘頭 token 應明確 unmatched');
});

// ----------------------------------------------------------
// 10) 顯示文字/AI 判斷（相容舊版 text 內嵌 AI判斷： 格式）
// ----------------------------------------------------------
await property('TEXT: parseShapeDisplayText 標題恆非空；「AI判斷：」從本文分離', { iterations: 120 }, (r) => {
  const { shapeUtils } = loadApp().window;
  const raw = `${r.cjk(6)} - ${r.cjk(4)} - ${r.cjk(8)}`;
  const plain = shapeUtils.parseShapeDisplayText(raw);
  assert(plain.title.length > 0 && plain.noteText.length > 0);
  assert(plain.aiAnalysis === '');
  const withAi = shapeUtils.parseShapeDisplayText(`${raw}，AI判斷：${r.cjkNonEmpty()}`);
  assert(withAi.aiAnalysis.length > 0, 'AI 判斷未分離');
  assert(!withAi.mainText.includes('AI判斷'), 'AI 標記殘留在本文');
  assert(shapeUtils.parseShapeDisplayText('').title.length > 0, '空字串也要有標題');
});

// ----------------------------------------------------------
// 11) 維基百科標題比對（修復 v0.6.4：只採標題真正涵蓋查詢的條目）
// ----------------------------------------------------------
await property('WIKI: normalizeForMatch 輸出小寫、無空白標點，且冪等', { iterations: 250 }, (r) => {
  const { equipmentParser } = loadApp().window;
  const s = r.text(30);
  const out = equipmentParser.normalizeForMatch(s);
  assert(out === out.toLowerCase(), '未小寫化');
  assert(!/[\s\-_–—·・.,，、:：'"“”‘’()（）\[\]]/.test(out), `正規化後仍含標點：${out}`);
  assert(equipmentParser.normalizeForMatch(out) === out, '冪等失敗');
});

await property('WIKI: isRelevantTitle 數字邊界安全（YLC-20 永不命中 YLC-2、HQ-1 永不命中 HQ-16）', { iterations: 300 }, (r) => {
  const parser = loadApp().window.equipmentParser; // 類別方法綁 this，不可解構後裸call
  const { isRelevantTitle, normalizeForMatch } = {
    isRelevantTitle: (q, t) => parser.isRelevantTitle(q, t),
    normalizeForMatch: s => parser.normalizeForMatch(s)
  };
  const digits = () => String(r.int(0, 999));
  const prefix = r.pick(['YLC-', 'HQ-', 'PHL-', '東風-']);
  const a = digits(), b = digits();
  // 查詢較長（a+b）→ 標題只有 a：正規化後根本不含 → false
  assert(!isRelevantTitle(prefix + a + b, prefix + a + ' 雷達'),
    `較長查詢 ${prefix}${a}${b} 命中了 ${prefix}${a}`);
  // 精確型號必命中；命中者必含正規化子串
  assert(isRelevantTitle(prefix + a, prefix + a + ' 雷達'), `精確型號 ${prefix}${a} 應命中`);
  if (isRelevantTitle(prefix + a, '某' + prefix + a + '型雷達')) {
    const nq = normalizeForMatch(prefix + a);
    assert(normalizeForMatch('某' + prefix + a + '型雷達').includes(nq), '命中但不含子串');
  }
});

await property('WIKI: isRelevantTitle 對大小寫/空白/括號後綴不敏感；短於2字恒不命中', { iterations: 250 }, (r) => {
  const { equipmentParser } = loadApp().window;
  const q = r.pick(['HQ-9', 'J-20', 'KJ-500', 'YJ-12']);
  const flip = [...q].map(c => (/[a-z]/.test(c) ? c.toUpperCase() : /[A-Z]/.test(c) ? c.toLowerCase() : c)).join('');
  const title = `${q} 防空飛彈`;
  assert(equipmentParser.isRelevantTitle(flip, title) === equipmentParser.isRelevantTitle(q, title), '大小寫影響判定');
  const withSuffix = `${title}（中华人民共和国防空导弹）`;
  assert(equipmentParser.isRelevantTitle(q, withSuffix) === equipmentParser.isRelevantTitle(q, title), '括號後綴影響判定');
  assert(!equipmentParser.isRelevantTitle(q[0], title), '單字查詢不應命中');
  assert(!equipmentParser.isRelevantTitle('', title), '空查詢不應命中');
});

await property('WIKI: searchWikipediaTitle 只回傳「標題涵蓋查詢」的條目，否則 null（v0.6.4 核心契約）', { iterations: 60 }, async (r) => {
  const ctx = loadApp();
  const parser = ctx.window.equipmentParser;
  const noise = ['YLC-2 雷达', '空降兵军', '中华人民共和国军事', 'List of equipment', 'HQ-16'];
  const cases = [
    { q: 'YLC-20', pool: ['YLC-2 雷达', 'YLC-20型雷达', '雷达'], expect: 'YLC-20型雷达' },
    { q: '空軍空降兵旅', pool: ['空降兵军', '中国人民解放军空军'], expect: null },
    { q: 'HQ-9', pool: ['HQ-16', 'HQ-9'], expect: 'HQ-9' },
    { q: '不存在型號XY', pool: noise, expect: null }
  ];
  const c = r.pick(cases);
  // 打亂候選順序（搜尋 API 的排序不可信，實作必須掃全部而不是只看第一筆）
  const pool = [...c.pool].sort(() => r.next() - 0.5);
  ctx.sandbox.fetch = async () => ({ ok: true, json: async () => ({ query: { search: pool.map(t => ({ title: t })) } }) });
  const hit = await ctx.sandbox.window.equipmentParser.searchWikipediaTitle(c.q, 'zh');
  assert(hit === c.expect, `查詢「${c.q}」得到 ${hit}，期望 ${c.expect}（pool=${pool.join(', ')}）`);
  if (hit) assert(parser.isRelevantTitle(c.q, hit), '回傳了不相干標題');
});

await property('WIKI: 消歧義候補恆過濾 消歧義/disambiguation/缺頁/轉指消歧義，且不超過 limit', { iterations: 40 }, async (r) => {
  const ctx = loadApp();
  const parser = ctx.window.equipmentParser;
  const limit = r.int(1, 3);
  const goods = ['東風導彈', '長劍導彈', '紅旗導彈', '鷹擊導彈'].slice(0, r.int(1, 4));
  const bads = ['XX消歧義', 'Foo disambiguation', '已刪除條目', '二重消歧義頁'];
  const raw = [...goods, ...bads].sort(() => r.next() - 0.5);
  const missing = new Set(['已刪除條目']);
  const disambigPages = new Set(['二重消歧義頁']);
  ctx.sandbox.fetch = async (url) => {
    if (url.includes('prop=links')) {
      return { ok: true, json: async () => ({ query: { pages: { '1': { title: '頁', links: raw.map(t => ({ title: t })) } } } }) };
    }
    const pages = {};
    raw.forEach((t, i) => {
      pages[i] = missing.has(t) ? { title: t, missing: '' }
        : disambigPages.has(t) ? { title: t, pageprops: { disambiguation: '' } }
        : { title: t, pageprops: {} };
    });
    return { ok: true, json: async () => ({ query: { pages } }) };
  };
  const out = await parser.fetchDisambiguationCandidates('zh', '某頁', limit);
  assert(Array.isArray(out) && out.length <= limit, `超過 limit：${out.length} > ${limit}`);
  for (const cand of out) {
    assert(!/(消歧義|disambiguation)/i.test(cand.title), `候補含消歧義：${cand.title}`);
    assert(goods.includes(cand.title), `候補不是有效條目：${cand.title}`);
    assert(cand.wikipediaUrl.startsWith('https://zh.wikipedia.org/zh-tw/'), '中文連結未走 zh-tw 正體路徑');
    assert(new URL(cand.wikipediaUrl).host === 'zh.wikipedia.org', 'host 錯誤');
    assert(cand.displayTitle.length > 0, '顯示標題為空');
  }
  // 有效條目足夠時必須取到 limit 個，不能無故丟棄
  if (goods.length >= limit) assert(out.length === limit, `有效候補 ${goods.length} 個卻只回傳 ${out.length}`);
  assert(parser === ctx.sandbox.window.equipmentParser);
});

await property('WIKI: 武器代號正規化——紅旗/红旗/鷹擊/東風 各種寫法都指向同一 API 查詢；YJ-12B→YJ-12', { iterations: 40 }, async (r) => {
  const ctx = loadApp();
  const parser = ctx.window.equipmentParser;
  const code = String(r.int(1, 99)) + r.pick(['', 'A', 'B', 'C']);
  const asked = [];
  ctx.sandbox.fetch = async (url) => { asked.push(url); return { ok: false, status: 404 }; };
  const variants = [`紅旗-${code}`, `红旗${code}`, `紅旗 ${code}`];
  const urls = [];
  for (const v of variants) {
    asked.length = 0;
    parser.cache.clear();
    await parser.fetchWeaponInfo(v);
    // 404 補救鏈（summary→redirect→search）都會打 fetch；第一筆必是 summary 查詢
    assert(asked.length >= 1, '應至少一次請求');
    const path = decodeURIComponent(new URL(asked[0]).pathname);
    urls.push(path);
    assert(path.endsWith(`/HQ-${code.toUpperCase()}`), `紅旗${code} 未正規化為 HQ-${code}：${path}`);
  }
  assert(urls[0] === urls[1] && urls[1] === urls[2], '三種繁簡/分隔寫法查出不同條目');
  asked.length = 0;
  parser.cache.clear();
  await parser.fetchWeaponInfo('YJ-12B');
  assert(decodeURIComponent(new URL(asked[0]).pathname).endsWith('/YJ-12'), 'YJ-12B 未折疊為 YJ-12');
});

await property('LINK: extractWikipediaLinksFromText 垃圾文字零誤配；條目連結去重、去 fragment、上限 2', { iterations: 200 }, (r) => {
  const { equipmentParser } = loadApp().window;
  for (let i = 0; i < 5; i++) {
    const junk = r.text(80);
    const out = equipmentParser.extractWikipediaLinksFromText(junk);
    assert(out.length <= 2, `垃圾文字誤配：${JSON.stringify(out)}`);
    if (!junk.includes('wikipedia.org/wiki/')) assert(out.length === 0, '無 wiki 連結卻有結果');
    for (const item of out) {
      assert(/^[a-z]{2,3}$/.test(item.lang) && item.title.length > 0 && !item.title.includes('#'), `格式不符：${JSON.stringify(item)}`);
    }
  }
  const dup = 'https://zh.wikipedia.org/wiki/A https://zh.wikipedia.org/wiki/A#sec https://zh.wikipedia.org/wiki/A https://en.wikipedia.org/wiki/B https://de.wikipedia.org/wiki/C';
  const out2 = equipmentParser.extractWikipediaLinksFromText(dup);
  assert(out2.length === 2, `上限失效：${out2.length}`);
  assert(out2[0].title === 'A' && !out2[0].title.includes('#'), 'fragment 未去除或去重失敗');
});

await property('SHAPE: bbox 恆等 w,s,e,n 位置對應（不做自動交換），任一非有限值整組拒絕', { iterations: 200 }, (r) => {
  const { shapeUtils } = loadApp().window;
  const f = () => (r.int(-179, 179) + r.next()).toFixed(4);
  const [w, s, e, n] = [f(), f(), f(), f()]; // 刻意允許 w>e、s>n
  const parsed = shapeUtils.parseShapeParams(new URLSearchParams(`shape=bbox&bbox=${w},${s},${e},${n}`));
  assert(parsed.shapes.length === 1, '合法四數應成圖');
  const b = parsed.shapes[0].bounds;
  assert(b.west === Number(w) && b.south === Number(s) && b.east === Number(e) && b.north === Number(n),
    `位置對應錯誤：${JSON.stringify(b)} vs ${w},${s},${e},${n}`);
  const bad = r.pick(['abc', '', 'NaN']);
  for (let i = 0; i < 4; i++) {
    const parts = [w, s, e, n];
    parts[i] = bad;
    const p2 = shapeUtils.parseShapeParams(new URLSearchParams(`shape=bbox&bbox=${parts.join(',')}`));
    assert(p2.shapes.length === 0, `第 ${i} 位垃圾值未整組拒絕：${parts}`);
  }
});

// ----------------------------------------------------------
// Service Worker（sw.js — 2026-12-10 正式審查：203 行快取規則從零測試到行為級覆蓋）
// ----------------------------------------------------------
const SW_ORIGIN = 'https://atlas.test';

await property('SW: install 原子預載——全成功時核心資源與主資料入庫（帶快取時間戳）；任一資源失敗 install 拒絕、不換上新版', { iterations: 30 }, async (r) => {
  const fetchOk = okFetch();
  const ctx = createSwContext({ fetchImpl: fetchOk });
  const install = await ctx.fireInstall();
  await install.done;
  assert(install.waits.length === 1 && install.waits[0] !== undefined, 'install 未 registration waitUntil');
  const shell = ctx.stores.get(ctx.scope.CACHE_NAME);
  assert(ctx.stats.skips === 0, '一般更新應等待使用者啟用');
  assert(shell && shell.size === ctx.scope.ASSETS.length, `預載不完整：${shell && shell.size}/${ctx.scope.ASSETS.length}`);
  const data = ctx.stores.get(ctx.scope.DATA_CACHE);
  const mainUrl = SW_ORIGIN + ctx.scope.MAIN_DATA;
  assert(data && data.has(mainUrl), '主資料未預熱');
  assert(/^\d{4}-\d{2}-\d{2}T/.test(data.get(mainUrl).headers.get('X-Atlas-Cached-At')), '缺快取時間戳');
  await install.waits[0];

  const badUrl = new URL(r.pick(ctx.scope.ASSETS), SW_ORIGIN).href;
  const fetchBad = okFetch({ failOn: url => url === badUrl });
  const ctx2 = createSwContext({ fetchImpl: fetchBad });
  const oldCache = 'apeintel-atlas-shell-v0.0.0';
  ctx2.stores.set(oldCache, new Map([[SW_ORIGIN + '/', new Response('old shell')]]));
  const install2 = await ctx2.fireInstall();
  const results = await install2.done;
  assert(results.some(result => result.status === 'rejected'), '單點失敗應拒絕 install');
  assert(ctx2.stores.get(oldCache)?.size === 1 && ctx2.stats.skips === 0, '失敗更新應保留舊殼層');
});

await property('SW: activate 只清理 apeintel-atlas- 前綴的舊版本快取；資料庫與無關快取保留、完成 claim', { iterations: 30 }, async (r) => {
  const ctx = createSwContext({ fetchImpl: okFetch() });
  const staleShell = `apeintel-atlas-shell-v0.0.${r.int(1, 9)}`;
  const staleData = `apeintel-atlas-data-v${r.int(2, 9)}`;
  ctx.stores.set(staleShell, new Map());
  ctx.stores.set(staleData, new Map());
  ctx.stores.set('leaflet-tile-cache', new Map());
  ctx.stores.set(ctx.scope.DATA_CACHE, new Map());
  const activate = await ctx.fireActivate();
  await activate.done;
  const keys = new Set(ctx.stores.keys());
  assert(!keys.has(staleShell) && !keys.has(staleData), `舊版本未清理：${[...keys]}`);
  assert(keys.has(ctx.scope.DATA_CACHE) && keys.has('leaflet-tile-cache'), '不該留的被刪了');
  assert(ctx.stats.claims === 1, '未 claim');
});

await property('SW: fetch 路由分類——navigate 回 shell、資源查快取、geojson 無 query 走 SWR；帶 query/data 目錄/外部/非 GET 一律直通', { iterations: 40 }, async (r) => {
  const fetchImpl = okFetch();
  const ctx = createSwContext({ fetchImpl });
  const install = await ctx.fireInstall();
  await install.done;
  const mk = (url, init = {}) => new ctx.Request(url, init);

  const cachedRequests = fetchImpl.calls.length;
  const nav = ctx.fireFetch(mk(`${SW_ORIGIN}/shape/circle?x=1`, { mode: 'navigate' }));
  assert(nav.responded, 'navigate 未回應 shell');
  assert((await nav.responded).status === 200, 'shell 回應異常');

  const assetUrl = new URL(r.pick(ctx.scope.ASSETS), SW_ORIGIN).href;
  const asset = ctx.fireFetch(mk(assetUrl));
  assert(asset.responded && (await asset.responded).status === 200, `資產 ${assetUrl} 未從快取服務`);

  assert(fetchImpl.calls.length === cachedRequests, '殼層與預載資產應直接命中快取');

  const dataPath = `${SW_ORIGIN}/geojson/r${r.int(100, 999)}.geojson`;
  const before = fetchImpl.calls.length;
  const data = ctx.fireFetch(mk(dataPath));
  assert(data.responded && (await data.responded).status === 200, 'geojson 快取未命中時應回傳網路資料');
  await data.done;
  const dataset = ctx.stores.get(ctx.scope.DATA_CACHE);
  assert(dataset?.has(dataPath) && fetchImpl.calls[before] === dataPath, '應下載並快取本地 geojson');

  dataset.set(dataPath, new Response('cached dataset'));
  const swr = ctx.fireFetch(mk(dataPath));
  assert(await (await swr.responded).text() === 'cached dataset', 'SWR 應先回傳已快取資料');
  await swr.done;
  assert(await dataset.get(dataPath).text() === '{}', 'SWR 應在背景更新快取');

  const annotationPath = SW_ORIGIN + '/data/ais_vessel_aliases.json';
  const annotation = ctx.fireFetch(mk(annotationPath));
  assert(annotation.responded && (await annotation.responded).ok, '人工船名清單應走可選資料快取');
  await annotation.done;
  assert(dataset.has(annotationPath), '人工船名清單應可於離線時重用');

  for (const [label, req] of [
    ['帶 query', mk(`${dataPath}?v=${r.int(1, 9)}`)],
    ['通報資料', mk(`${SW_ORIGIN}/data/mnd_activity.json`)],
    ['外部資源', mk(`https://tiles.example/${r.int(1, 9)}.png`)],
    ['非 GET', mk(dataPath, { method: 'POST' })],
    ['非 http', mk('blob:null/xyz')]
  ]) {
    const ev = ctx.fireFetch(req);
    assert(!ev.responded, `${label} 不應被攔截`);
  }
});

await property('SW: 資料快取有界——主資料恆留、附加檔僅保留最近 24 筆、最舊先逐出（AGENTS.md 契約）', { iterations: 20 }, async (r) => {
  const ctx = createSwContext({ fetchImpl: okFetch() });
  const dataStore = new Map();
  const mainUrl = SW_ORIGIN + ctx.scope.MAIN_DATA;
  dataStore.set(mainUrl, new Response('{}', { status: 200 }));
  const extraCount = 24 + r.int(1, 8);
  const extras = [];
  for (let i = 0; i < extraCount; i++) {
    const url = `${SW_ORIGIN}/geojson/e${i}.geojson`;
    extras.push(url);
    dataStore.set(url, new Response('{}', { status: 200 }));
  }
  ctx.stores.set(ctx.scope.DATA_CACHE, dataStore);
  const ev = ctx.fireFetch(new ctx.Request(mainUrl));
  assert((await ev.responded).status === 200, '主資料應命中快取');
  await ev.done;
  const live = new Set(dataStore.keys());
  assert(live.has(mainUrl), '主資料被逐出');
  const liveExtras = extras.filter(u => live.has(u));
  assert(liveExtras.length === 24, `附加檔應留 24 筆，實留 ${liveExtras.length}`);
  assert(!live.has(extras[0]) && live.has(extras[extras.length - 1]), '逐出順序非最舊先');
});

await property('SW: 通訊協定——GET_VERSION 與快取版本一致、OFFLINE_STATUS 如實回報、CLEAR_CACHE 只清資料庫、CHECK_UPDATE 觸發註冊更新', { iterations: 20 }, async () => {
  const ctx = createSwContext({ fetchImpl: okFetch() });
  const install = await ctx.fireInstall();
  await install.done;

  let m = ctx.fireMessage({ type: 'GET_VERSION' });
  assert(m.messages[0]?.version === ctx.scope.APP_VERSION, '版本回覆不符');
  assert(ctx.scope.CACHE_NAME.endsWith(`v${ctx.scope.APP_VERSION}`), '快取名稱與版本脫鉤');

  m = ctx.fireMessage({ type: 'OFFLINE_STATUS' });
  await m.done;
  assert(m.messages[0]?.ready === true && /^\d{4}-/.test(m.messages[0]?.cachedAt), '離線狀態誤報就緒');

  const fresh = createSwContext({ fetchImpl: okFetch() });
  m = fresh.fireMessage({ type: 'OFFLINE_STATUS' });
  await m.done;
  assert(m.messages[0]?.ready === false, '空庫存誤報就緒');

  m = ctx.fireMessage({ type: 'CLEAR_CACHE' });
  await m.done;
  assert(!ctx.stores.has(ctx.scope.DATA_CACHE), 'CLEAR_CACHE 未清資料庫');
  assert(ctx.stores.has(ctx.scope.CACHE_NAME), 'CLEAR_CACHE 誤刪 shell');

  m = ctx.fireMessage({ type: 'CHECK_UPDATE' });
  await m.done;
  assert(ctx.stats.updates === 1, 'CHECK_UPDATE 未觸發 registration.update');
});

await property('SW: 舊網域退場——install 零預載直接 skipWaiting、activate 清空全部快取並解除註冊、fetch 全直通', { iterations: 10 }, async () => {
  const probe = createSwContext({ fetchImpl: okFetch() });
  const fetchImpl = okFetch();
  const ctx = createSwContext({ hostname: probe.scope.LEGACY_HOST, fetchImpl });
  const install = await ctx.fireInstall();
  await install.done;
  assert(ctx.stats.skips === 1, 'legacy install 未 skipWaiting');
  assert(fetchImpl.calls.length === 0, 'legacy 不應預載任何資源');
  ctx.stores.set('apeintel-atlas-shell-v1', new Map());
  const activate = await ctx.fireActivate();
  await activate.done;
  assert(ctx.stores.size === 0, 'legacy activate 未清空快取');
  assert(ctx.stats.unregistered === 1, '未解除註冊');
  const ev = ctx.fireFetch(new ctx.Request(`https://${probe.scope.LEGACY_HOST}/`, { mode: 'navigate' }));
  assert(!ev.responded, 'legacy fetch 不應攔截');
});

function loadAis(hash = '') {
  const ctx = loadApp({ hash });
  load(ctx, 'ais_snapshot.js');
  return ctx.window.AISSnapshot;
}

function aisRecord(fields) {
  return fields.map(f => encodeURIComponent(String(f))).join(':');
}

function loadAisPopups(hash, fetchAnnotations) {
  const ctx = loadApp({ hash });
  ctx.window.L = ctx.sandbox.L;
  ctx.sandbox.fetch = fetchAnnotations;
  const markers = [];
  ctx.sandbox.L.marker = () => {
    const marker = {
      html: '',
      bindPopup(html) { this.html = html; },
      setPopupContent(html) { this.html = html; }
    };
    markers.push(marker);
    return marker;
  };
  const createGroup = ctx.sandbox.L.layerGroup;
  ctx.sandbox.L.layerGroup = () => {
    const group = createGroup();
    group.hasLayer = marker => group.getLayers().includes(marker);
    return group;
  };
  ctx.document.createElement = () => ({ get innerHTML() { return this.textContent; } });
  load(ctx, 'ais_snapshot.js');
  return { ais: ctx.window.AISSnapshot, map: { setView() {} }, markers };
}

await property('AIS: 漁政船名接受中國拼音前綴並保留原始船名', { iterations: 40 }, (r) => {
  const number = String(r.int(1, 99999));
  const examples = [
    ['ZHONGGUOYUZHENG35405', '中國漁政35405'],
    ['zhong guo yu zheng-' + number, '中國漁政' + number],
    ['YUZHENG00' + number, '漁政' + number],
    ['ZHONGGUOYUZHENG' + number + 'A', 'ZHONGGUOYUZHENG' + number + 'A']
  ];
  const hash = '#ais=' + examples.map(([name]) => aisRecord(['123456789', name, 0, 0, 'c'])).join('|');
  const { ais, map, markers } = loadAisPopups(hash, async () => ({ ok: false }));
  const vessels = ais.init(map);
  examples.forEach(([name, expected], index) => {
    const { html } = markers[index];
    assert(html.includes('class="popup-title">' + expected + '</h3>'), '船名顯示格式不符');
    assert(html.includes('class="popup-field-value">' + name + '</div>') && vessels[index].name === name &&
      vessels[index].type === 'c', '廣播船名和快照分類應保留');
  });
});

await property('AIS: 中國環監閩船名以三位數顯示，保留原始船名', { iterations: 40 }, (r) => {
  const serial = String(r.int(1, 999));
  const examples = [
    ['ZHONGGUOHUANJIANMIN1', '中國環監閩001'],
    ['zhong guo huan jian min-' + serial, '中國環監閩' + serial.padStart(3, '0')],
    ['ZHONGGUOHUANJIANMIN1234', 'ZHONGGUOHUANJIANMIN1234'],
    ['ZHONGGUOHUANJIANYUE1', 'ZHONGGUOHUANJIANYUE1']
  ];
  const hash = '#ais=' + examples.map(([name]) => aisRecord(['123456789', name, 0, 0, 'c'])).join('|');
  const { ais, map, markers } = loadAisPopups(hash, async () => ({ ok: false }));
  const vessels = ais.init(map);
  examples.forEach(([name, expected], index) => {
    const { html } = markers[index];
    assert(html.includes('class="popup-title">' + expected + '</h3>'), '環監船名顯示格式不符');
    assert(html.includes('class="popup-field-value">' + name + '</div>') && vessels[index].name === name &&
      vessels[index].type === 'c', '廣播船名和快照分類應保留');
  });
});

await property('AIS: 按需載入人工標註，只在 MMSI 和別名都吻合時顯示', { iterations: 48 }, async (r) => {
  const name = r.pick(['SAMPLE VESSEL', 'sample–vessel', 'ＳＡＭＰＬＥ　ＶＥＳＳＥＬ', '測試船', 'FORMER NAME']);
  const identities = [
    ['123456789', name], ['123456789', 'OTHER VESSEL'], ['123456780', name],
    ['123456789', ''], ['123456781', 'NOTE ONLY'], ['123456782', 'DUPLICATE']
  ];
  const data = [
    { mmsi: '123456789', aisNames: ['SAMPLEVESSEL', 'FORMER NAME'], name: '測試船', note: '搜救船' },
    { mmsi: '123456781', aisNames: ['NOTE ONLY'], note: '人工備註範例' },
    { mmsi: '123456782', aisNames: ['DUPLICATE'], name: '重複一' },
    { mmsi: '123456782', aisNames: ['DUPLICATE'], name: '重複二' },
    null,
    { mmsi: 123456780, aisNames: [false], name: '不合格式' }
  ];
  const hash = '#ais=' + identities.map(([mmsi, name]) => aisRecord([mmsi, name, 0, 0, 'c'])).join('|');
  let requests = 0;
  let finish;
  const { ais, map, markers } = loadAisPopups(hash, () => {
    requests++;
    return new Promise(resolve => { finish = resolve; });
  });
  const vessels = ais.init(map);
  assert(vessels[0].name === name && !markers[0].html.includes('人工名稱'), '載入清單前仍應顯示原始快照');
  ais.render(vessels);
  assert(requests === 1, '同時渲染應共用同一個資料請求');
  finish({ ok: true, json: async () => data });
  await new Promise(resolve => setImmediate(resolve));

  const [match, wrongName, wrongMmsi, blank, noteOnly, duplicate] = markers.slice(identities.length);
  assert(!markers[0].html.includes('人工名稱'), '已移除的標記不應被異步更新');
  assert(match.html.includes(name) && match.html.includes('測試船') && match.html.includes('搜救船'),
    '別名比對成功時應顯示人工欄位及廣播船名');
  assert([wrongName, wrongMmsi, blank, duplicate].every(marker => !marker.html.includes('人工歷史清單')),
    '名稱或 MMSI 不符或資料有重複時應忽略人工註記');
  assert(noteOnly.html.includes('人工備註範例') && !noteOnly.html.includes('人工名稱'), '備註可獨立顯示');
});

await property('AIS: 缺少或損壞人工清單時仍顯示快照，可重試', { iterations: 1 }, async () => {
  const errors = [
    () => { throw new Error('offline'); },
    () => ({ ok: false }),
    () => ({ ok: true, json: async () => ({ malformed: true }) })
  ];
  for (const loadFailure of errors) {
    let requests = 0;
    const { ais, map, markers } = loadAisPopups('', async () => {
      requests++;
      if (requests === 1) return loadFailure();
      return { ok: true, json: async () => [{ mmsi: '123456789', aisNames: ['SAMPLE'], name: '測試船' }] };
    });
    ais.init(map);
    assert(requests === 0, '無快照時不應載入清單');
    const vessels = [{ mmsi: '123456789', name: 'SAMPLE', lon: 0, lat: 0, type: 'c', sog: null, cog: null }];
    ais.render(vessels);
    await new Promise(resolve => setImmediate(resolve));
    assert(markers[0].html.includes('SAMPLE') && !markers[0].html.includes('人工名稱'), '載入失敗時保留原始船名');
    ais.render(vessels);
    await new Promise(resolve => setImmediate(resolve));
    assert(requests === 2 && markers[1].html.includes('測試船'), '下次開啟快照應能重試清單');
  }
});

await property('AIS: 缺欄位之 sog/cog 為 null 而非捏造 0；明確 0 仍是 0（缺值不計為零，OSINT.md 語義）', { iterations: 200 }, (r) => {
  const sogRaw = r.pick(['0', '3.5', '88', '-4', '', ' ', 'bad', 'Infinity']);
  const cogRaw = r.pick(['0', '90', '400', '-45', '', ' ', 'bad', 'Infinity']);
  const record = aisRecord(['441234567', 'TEST', '121.5', '23.5', 'g', sogRaw, cogRaw, 'w', '', '', '']);
  const [v] = loadAis('#ais=' + record).parseVessels();
  assert(v, '合法記錄應可解析');
  const sogWant = !sogRaw.trim() || !Number.isFinite(Number(sogRaw)) ? null : Math.min(80, Math.max(0, Number(sogRaw)));
  assert(v.sog === sogWant, `sog 語義錯：${sogRaw} → ${v.sog}（應 ${sogWant}）`);
  const cogWant = !cogRaw.trim() || !Number.isFinite(Number(cogRaw)) ? null : ((Math.round(Number(cogRaw)) % 360) + 360) % 360;
  assert(v.cog === cogWant, `cog 語義錯：${cogRaw} → ${v.cog}（應 ${cogWant}）`);
});

await property('AIS: 欄位恰好解碼一次（單次 encodeURIComponent 的 name 逐字還原，不再二次解析）', { iterations: 200 }, (r) => {
  // 字庫含 % : & 空白 CJK emoji；'|' 是記錄分隔符（%7C 會被全域還原成分隔符，
  // 屬格式本身的限制），故從樣本排除
  const name = r.text(24).replace(/\|/g, '!');
  const record = aisRecord(['441234567', name, '121.5', '23.5', 'c', '', '', 'n', '', '', '']);
  const [v] = loadAis('#ais=' + record).parseVessels();
  assert(v, `合法記錄解析失敗：${JSON.stringify(name)}`);
  // cleanField 的既定語義：解碼後 trim 欄位首尾空白、剔除控制字元
  const expected = name.trim().replace(/[\u0000-\u001f\u007f]/g, '');
  assert(v.name === expected, `name 未恰好解碼一次：${JSON.stringify(name)} → ${JSON.stringify(v.name)}`);
});

await property('AIS: Unix 與無時區時間以臺北顯示，帶時區的 ISO 時間以 UTC 顯示', { iterations: 200 }, (r) => {
  const ais = loadAis();
  const sec = r.int(1735689600, 1798761600); // 2025-01-01 ～ 2027-01-01
  assert(ais.formatTimestamp(String(sec)) ===
    new Date(sec * 1000).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false }).replace(/\//g, '-'),
    'epoch 秒與 Intl 基準不符');
  const ms = sec * 1000 + r.int(0, 999);
  assert(ais.formatTimestamp(String(ms)) ===
    new Date(ms).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false }).replace(/\//g, '-'),
    'epoch 毫秒與 Intl 基準不符');
  const p2 = n => String(n).padStart(2, '0');
  const [ny, nmo, nd, nh, nmi] = [2026, r.int(1, 12), r.int(1, 28), r.int(0, 23), r.int(0, 59)];
  const naive = `${ny}-${p2(nmo)}-${p2(nd)} ${p2(nh)}:${p2(nmi)}`;
  // 獨立基準：naive 依約視為 +08:00 → UTC 瞬時為 (h-8)，再以臺北渲染
  const refNaive = new Date(Date.UTC(ny, nmo - 1, nd, nh - 8, nmi))
    .toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .replace(/\//g, '-');
  assert(ais.formatTimestamp(naive) === refNaive, `naive 時刻被移位：${naive} → ${ais.formatTimestamp(naive)}`);
  const zulu = `2026-${p2(r.int(1, 12))}-${p2(r.int(1, 28))}T${p2(r.int(0, 23))}:00:00Z`;
  assert(ais.formatTimestamp(zulu) ===
    new Date(zulu).toLocaleString('zh-TW', { timeZone: 'UTC', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(/\//g, '-'),
    '帶 Z 時標輸出錯亂');
});

function loadOsintData() {
  const ctx = loadApp();
  load(ctx, 'osint_data.js');
  return ctx.window.OsintData;
}

await property('MND: 未提及的類別保留為 null，合計只加總有數字的日數並註明缺漏', { iterations: 200 }, (r) => {
  const { isReportRow, summarizeCounts } = loadOsintData();
  const count = () => r.pick([null, 0, r.int(1, 90)]);
  const rows = Array.from({ length: r.int(1, 30) }, () => ({ date: '2026-12-21', aircraft: count(), vessels: count() }));
  for (const row of rows) {
    assert(isReportRow(row) === (row.aircraft !== null || row.vessels !== null), '至少一類有數字才是有效通報');
  }
  for (const bad of [-1, 1.5, '3', undefined, NaN]) {
    assert(!isReportRow({ date: '2026-12-21', aircraft: bad, vessels: 5 }), '非法數值不應視為未提供 ' + bad);
  }
  const known = rows.map(row => row.aircraft).filter(n => n !== null);
  const missing = rows.length - known.length;
  const expected = known.reduce((a, b) => a + b, 0) + ' 架次' + (missing ? '（' + missing + ' 日未提供）' : '');
  assert(summarizeCounts(rows, 'aircraft', '架次') === expected, '合計或缺漏日數錯誤');
});

const gvQuote = s => `"${String(s).replace(/"/g, '""')}"`;

await property('SHEET: 空 C 欄列永不變成 0 架次（Number("")===0 陷阱）；合法列逐筆等值保留（缺日不計為零）', { iterations: 200 }, (r) => {
  const { parseSheetRows } = loadOsintData();
  const n = r.int(1, 12);
  const specs = [];
  const lines = ['"日期","星期","架次"'];
  for (let i = 0; i < n; i++) {
    const m = r.int(1, 12), d = r.int(1, 28), y = r.pick([2025, 2026]);
    const cRaw = r.pick([String(r.int(0, 300)), '0', '', ' ', 'N/A', '12.5', '-1', '9007199254740992']);
    specs.push({ m, d, y, cRaw });
    lines.push([gvQuote(`${m}/${d}/${y}`), gvQuote('週一'), gvQuote(cRaw)].join(','));
  }
  const out = parseSheetRows(lines.join('\n'));
  const want = specs
    .filter(s => s.cRaw.trim() !== '' && Number.isSafeInteger(Number(s.cRaw)) && Number(s.cRaw) >= 0)
    .map(s => ({ date: `${s.y}-${String(s.m).padStart(2, '0')}-${String(s.d).padStart(2, '0')}`, count: Number(s.cRaw) }));
  assert(JSON.stringify(out) === JSON.stringify(want),
    `保留集合不符：${JSON.stringify(out)} vs ${JSON.stringify(want)}`);
});

await property('SHEET: parseCsv 對含逗號/引號/換行的欄位精確還原（Google gviz 雙引號格式）', { iterations: 200 }, (r) => {
  const { parseCsv } = loadOsintData();
  const expected = [[''], ...Array.from({ length: r.int(1, 5) }, () =>
    Array.from({ length: r.int(1, 5) }, () => r.pick(['', 'a\r\nb', '\n', r.text(16)]))), ['']];
  const newline = r.pick(['\n', '\r\n']);
  const csv = expected.map(row => row.map(gvQuote).join(',')).join(newline);
  for (const input of [csv, csv + newline]) {
    const rows = parseCsv(input);
    assert(JSON.stringify(rows) === JSON.stringify(expected), 'CSV 欄位或換行往返不符');
  }
});

await property('AIS: 兩種分享連結編碼都保留完整時間戳與文字中的百分號', { iterations: 60 }, (r) => {
  const hour = String(r.int(0, 23)).padStart(2, '0');
  const timestamp = '2026-12-11T' + hour + ':12:30+08:00';
  const name = 'Harbor %20 Ferry';
  const fields = ['441234567', name, '0', '0', 'c', '0', '0', 'n', '', '', timestamp];
  for (const record of [aisRecord(fields), encodeURIComponent(fields.join(':'))]) {
    const [vessel] = loadAis('#ais=' + record).parseVessels();
    assert(vessel?.name === name && vessel.ts === timestamp, '船名或有時區的時間戳被截斷或二次解碼');
  }
});

function loadOsm(env) {
  const ctx = createContext(env);
  ctx.sandbox.setInterval = () => 0;
  ctx.sandbox.L.divIcon = options => options;
  for (const file of ['url_params.js', 'shape_utils.js', 'map_state.js', 'osm_facilities.js']) load(ctx, file);
  return ctx;
}

await property('OSM: 空白與非有限座標不參與圖形中心計算', { iterations: 120 }, (r) => {
  const { calculateShapeCenter, getCurrentSearchContext } = loadOsm({ search: '?shape=circle&lat=Infinity&lng=0&radius=Infinity' }).sandbox;
  const zero = r.pick(['0', ' 0 ']);
  const bad = r.pick(['', ' ', 'Infinity', '-Infinity', 'bad']);
  const bbox = [120, 23, 124, 27];
  bbox[r.int(0, bbox.length - 1)] = bad;
  for (const params of [
    { shape: 'bbox', bbox: bbox.join(',') },
    { shape: 'sector', sector: [zero, bad].join(',') },
    { shape: 'multi', circle: [bad, zero, 5].join(',') },
    { shape: 'multi', sector: [zero, bad, 5, 0, 90].join(',') }
  ]) assert(calculateShapeCenter(new URLSearchParams(params)) === null, '收到含遺漏或無效座標的圖形中心');
  for (const [shape, key] of [['line', 'line'], ['polygon', 'poly']]) {
    const center = calculateShapeCenter(new URLSearchParams({ shape, [key]: '120,20;124,24;125,' + bad }));
    assert(center?.lat === 22 && center.lng === 122, '無效頂點改變了中心點');
  }
  const sector = calculateShapeCenter(new URLSearchParams({ shape: 'sector', lat: zero, lng: '120', radius: '20', start: '0', end: '45' }));
  assert(sector?.lat === 0 && sector.lng === 120, '標準扇形參數未保留零座標');
  const fallback = getCurrentSearchContext({ getCenter: () => ({ lat: 12, lng: 20 }) });
  assert(fallback.center.lat === 12 && fallback.center.lng === 20 && fallback.radius === 50,
    '非有限 URL 座標及半徑應退回地圖中心與預設半徑');
});

await property('OSM: 零座標保留於圖層、彈窗連結與筆記，外部名稱顯示為純文字', { iterations: 60 }, (r) => {
  const ctx = loadOsm();
  const { toGeoJSON, createMarker, createPopup } = ctx.sandbox;
  const lat = r.pick([0, r.int(-90, 90)]);
  const lon = lat === 0 ? r.int(-180, 180) : 0;
  const name = '港口 & 海岸 <第' + r.int(1, 99) + '區>';
  const tags = { amenity: 'school', name, operator: '海岸 & 港灣' };
  const { features } = toGeoJSON({ elements: [
    { id: 1, type: 'node', lat, lon, tags },
    { id: 2, type: 'node', lat, lon: null, tags }
  ] }, 'school');
  assert(features.length === 1, '零是合法座標，缺值則應淘汰');
  let note;
  ctx.window.Notes = { getNoteButtonHtml(options) { note = options; return '筆記'; } };
  const popup = createPopup(features[0], 'school');
  const marker = createMarker('school', features[0].properties);
  const escapeName = name.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;');
  assert(marker.html.includes(escapeName) && popup.split(escapeName).length === 3 &&
    popup.includes('海岸 &amp; 港灣'), '標記與彈窗的外部文字應跳脫');
  assert(note?.lat === lat && note.lng === lon && note.featureName === name &&
    popup.includes('maps?q=' + lat + ',' + lon), '地圖連結與筆記應保留有效座標和原始名稱');
});

await property('圖形: 點擊任一邊線感應層都會開啟所屬圖形的 popup', { iterations: 60 }, (r) => {
  const ctx = loadApp();
  const { L, addPolylineEdgeLines, addPolygonEdgeLines, addSectorEdgeLines } = ctx.sandbox;
  L.polyline = () => ({
    handlers: {},
    bindTooltip() { return this; },
    on(type, fn) { this.handlers[type] = fn; return this; }
  });
  let stopped = 0;
  L.DomEvent.stop = () => { stopped++; };
  const points = Array.from({ length: r.int(3, 12) }, () => [r.int(-80, 80), r.int(-179, 179)]);
  const cases = [
    [points.length - 1, (group, owner) => addPolylineEdgeLines(points, group, owner)],
    [points.length, (group, owner) => addPolygonEdgeLines(points, group, owner)],
    [3, (group, owner) => addSectorEdgeLines(points, 50, 90, group, owner)]
  ];
  for (const [count, build] of cases) {
    const opened = [];
    const group = L.layerGroup();
    build(group, { openPopup: latlng => opened.push(latlng) });
    const edges = group.getLayers();
    assert(edges.length === count, '感應層數量不符 ' + edges.length + ' !== ' + count);
    stopped = 0;
    edges.forEach((edge, i) => edge.handlers.click?.({ latlng: i }));
    assert(opened.length === count && opened.every((v, i) => v === i), '邊線點擊未在點擊處開啟所屬 popup');
    assert(stopped === count, '點擊應停止冒泡，避免地圖隨即關閉 popup');
  }
});

await property('MOBILE: popup 在卡片與一般模式間切換後，選項恆等於原始設定', { iterations: 30 }, (r) => {
  const between = (min, max) => min + r.next() * (max - min);
  const ctx = createContext();
  ctx.sandbox.MutationObserver = class { observe() {} };
  load(ctx, 'mobile_ui.js');
  const { resolvePopupOptions, shouldDismiss } = ctx.window.MobileUI;
  const base = { pane: r.pick(['popupPane', 'tooltipPane']), autoPan: r.bool(), autoClose: r.bool() };
  const options = { ...base };
  for (let i = 0; i < 6; i++) {
    const card = r.bool();
    Object.assign(options, resolvePopupOptions(base, card));
    if (card) assert(options.pane === 'cardPane' && options.autoPan === false && options.autoClose === true, '卡片模式選項錯誤');
    else assert(Object.keys(base).every(key => options[key] === base[key]), '一般模式未還原原始選項');
  }
  // 下拉關閉：微小位移永不關閉、拉得夠遠必關閉，且距離愈遠不會反而不關
  const speed = between(-2, 2);
  const distance = between(0, 300);
  assert(!shouldDismiss(between(0, 24), speed), '輕觸標題列不應關閉面板');
  assert(shouldDismiss(between(91, 800), speed), '拉過門檻應關閉面板');
  if (shouldDismiss(distance, speed)) assert(shouldDismiss(distance + between(0, 200), speed), '關閉判定不單調');
});

await property('PANEL: 控制面板的手機模式只由版面寬度決定，與裝置類型無關', { iterations: 1 }, () => {
  for (const userAgent of ['node', 'Mozilla/5.0 (iPhone) Mobile']) {
    for (const matches of [true, false]) {
      const ctx = loadApp({ userAgent });
      load(ctx, 'panel_ui.js');
      ctx.window.matchMedia = () => ({ matches });
      assert(ctx.sandbox.isMobileLayout() === matches, `UA=${userAgent} 寬度判定=${matches} 結果不符`);
    }
  }
});

await property('ASSETS: 載入畫面標誌與原始 SVG 相同，圖示與啟動圖存在且尺寸相符', { iterations: 1 }, () => {
  const root = new URL('../../', import.meta.url);
  const read = name => readFileSync(new URL(name, root), 'utf8');
  const index = read('index.html');
  // 只比較圖形內容，忽略註解、排版空白與最外層標籤的屬性
  const shapes = svg => svg.replace(/<!--[\s\S]*?-->/g, '').replace(/^[\s\S]*?<svg\b[^>]*>|<\/svg>[\s\S]*$/g, '').replace(/>\s+</g, '><').trim();
  const inline = index.match(/<svg\b[^>]*app-loading-mark[\s\S]*?<\/svg>/)?.[0];
  assert(inline && shapes(inline) === shapes(read('static/assets/atlas-logo.svg')), '內嵌標誌與 atlas-logo.svg 不同步');
  const size = name => {
    const png = readFileSync(new URL(name, root));
    return `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
  };
  for (const { src, sizes, type } of JSON.parse(read('manifest.json')).icons) {
    if (type === 'image/png') assert(size(src.replace(/^\//, '')) === sizes, `圖示尺寸不符 ${src}`);
  }
  const launch = [...index.matchAll(/static\/assets\/start-(\d+x\d+)\.png/g)];
  assert(launch.length > 0, '找不到 iOS 啟動圖');
  for (const [name, expected] of launch) assert(size(name) === expected, `啟動圖尺寸不符 ${name}`);
});

await property('MAP: 開站時底圖按鈕與 base 參數一致', { iterations: 1 }, () => {
  // 任何屬性存取與呼叫都回傳自身，代替與本性質無關的 Leaflet 物件
  const stub = new Proxy(function () {}, { get: (_, key) => (key === Symbol.toPrimitive ? () => '' : stub), apply: () => stub, construct: () => stub });
  for (const [search, expected] of [['', 'sea'], ['?base=sea', 'sea'], ['?base=bogus', 'sea'], ['?base=air', 'air'], ['#base=air', 'air']]) {
    const ctx = createContext(search.startsWith('#') ? { hash: search } : { search });
    const buttons = ['sea', 'air'].map(layer => {
      const classes = new Set(layer === 'sea' ? ['active'] : []);   // index.html 的初始標示
      return { dataset: { layer }, classes, classList: {
        add: name => classes.add(name), remove: name => classes.delete(name),
        toggle: (name, on) => (on ? classes.add(name) : classes.delete(name))
      } };
    });
    ctx.document.querySelectorAll = selector => (selector === '.layer-toggle-btn' ? buttons : []);
    ctx.document.addEventListener = () => {};   // 事件派發中才註冊的同事件監聽器不會被呼叫
    let shown;
    ctx.sandbox.L = new Proxy({}, { get: (_, key) => (key === 'tileLayer'
      ? url => ({ addTo() { shown = url.includes('lyrs=m') ? 'air' : 'sea'; } }) : stub) });
    for (const file of ['url_params.js', 'shape_utils.js', 'map_state.js', 'map_init.js']) load(ctx, file);
    ctx.sandbox.isMobileDevice = () => false;
    ctx.sandbox.initializeMap();
    const active = buttons.filter(b => b.classes.has('active')).map(b => b.dataset.layer).join();
    assert(shown === expected && active === expected, `${search || '(無參數)'}：底圖 ${shown}、按鈕 ${active}，應為 ${expected}`);
  }
});

await property('SW: 頁面所需資產已預載，殼層版本與頁面版本同步', { iterations: 1 }, () => {
  const root = new URL('../../', import.meta.url);
  const read = name => readFileSync(new URL(name, root), 'utf8');
  const index = read('index.html');
  const manifest = JSON.parse(read('manifest.json'));
  const { scope } = createSwContext({ fetchImpl: okFetch() });
  const core = new Set(scope.CORE_ASSETS);
  const cdn = new Set(scope.CDN_ASSETS);
  assert(core.has('/') && core.has('/manifest.json'), '殼層缺首頁或 manifest');
  for (const icon of manifest.icons) {
    assert(existsSync(new URL(icon.src, root)), 'manifest 圖示在專案中不存在 ' + icon.src);
  }
  for (const name of core) {
    assert(existsSync(new URL(name.slice(1) || 'index.html', root)), '殼層資產在專案中不存在 ' + name);
  }
  const scriptOrStyle = /<script\b[^>]*>|<link\b(?=[^>]*\brel\s*=\s*['"]stylesheet['"])[^>]*>/gi;
  for (const [tag] of index.matchAll(scriptOrStyle)) {
    const ref = tag.match(/\b(?:src|href)\s*=\s*(['"])(.*?)\1/i)?.[2];
    if (!ref) continue;
    const url = new URL(ref, SW_ORIGIN);
    assert(url.origin === SW_ORIGIN ? core.has(url.pathname + url.search) : cdn.has(url.href), '殼層缺頁面資產 ' + ref);
  }
  const version = scope.APP_VERSION;
  assert(manifest.version === version && read('static/js/pwa.js').match(/\blet version = '([^']+)'/)?.[1] === version &&
    index.match(/id="app-version"[^>]*>版本 ([\d.]+)/)?.[1] === version &&
    index.match(/id="app-changelog-latest"[^>]*>v([\d.]+)/)?.[1] === version &&
    read('static/js/map_state.js').match(/description: 'v([\d.]+)/)?.[1] === version,
    '殼層、manifest、App 版本與更新資訊應一致');
});

process.exit(summary());
