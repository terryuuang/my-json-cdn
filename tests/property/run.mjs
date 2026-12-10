#!/usr/bin/env node
// ==========================================================
// 屬性測試（property tests）——把歷年修過的 bug 變成「對任意輸入都成立」
// 的斷言，而不只是当初那個案例的回歸測試。
//
//   執行：node tests/property/run.mjs   （零依賴、固定種子、可重現）
//
// 每個 property 名稱都標註它保護的修复/不變量，對應說明見 INVARIANTS.md。
// ==========================================================
import { property, assert, summary, Rand } from './harness.mjs';
import { loadApp, createContext, load, loadOSM } from './load.mjs';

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
// 10) 座標空白/零值不變量的跨模組回歸（osm_facilities.js — INVARIANTS K2/K3/M1）
// shape_utils 的 toNum 修復（K1，v0.8.0）沒有同步到 osm_facilities 第二套座標實作；
// 且 truthiness 判斷把 lat=0/lon=0（合法座標）當缺值。
// ----------------------------------------------------------
await property('OSM: bbox/sector/circle 任一空白座標欄整組拒絕（K1 跨模組，恆不被靜默當成 0）', { iterations: 200, seed: 20261211 }, (r) => {
  const ctx = loadOSM();
  const { calculateShapeCenter } = ctx.sandbox;
  assert(typeof calculateShapeCenter === 'function', 'loadOSM 組合不完整');
  const f = () => (r.int(-179, 179) + r.next()).toFixed(4);
  const bad = r.pick(['', '  ', 'abc', 'NaN']);
  const [w, s, e, n] = [f(), f(), f(), f()];
  for (let i = 0; i < 4; i++) {
    const parts = [w, s, e, n];
    parts[i] = bad;
    const c = calculateShapeCenter(new URLSearchParams(`shape=bbox&bbox=${parts.join(',')}`));
    assert(c === null, `bbox 第 ${i} 位為 ${JSON.stringify(bad)} 未整組拒絕：${JSON.stringify(c)}`);
  }
  const c2 = calculateShapeCenter(new URLSearchParams(`shape=sector&sector=${f()},${bad},90`));
  assert(c2 === null, `sector 空白 lat 未被拒絕：${JSON.stringify(c2)}`);
});

await property('OSM: line/polygon 點清單的空白欄點不參與中心平均（0 不是缺值標記）', { iterations: 200, seed: 20261212 }, (r) => {
  const ctx = loadOSM();
  const { calculateShapeCenter } = ctx.sandbox;
  const pts = [];
  let sumLng = 0, sumLat = 0;
  const N = r.int(1, 5);
  for (let i = 0; i < N; i++) {
    const lng = Number((r.int(115, 125) + r.next()).toFixed(4));
    const lat = Number((r.int(20, 28) + r.next()).toFixed(4));
    pts.push(`${lng},${lat}`);
    sumLng += lng; sumLat += lat;
  }
  const withBlank = pts.concat([`${(r.int(115, 125) + r.next()).toFixed(4)},`]);
  const c = calculateShapeCenter(new URLSearchParams(`shape=line&line=${withBlank.join(';')}`));
  assert(c && Math.abs(c.lng - sumLng / N) < 1e-9 && Math.abs(c.lat - sumLat / N) < 1e-9,
    `空白欄點被當成 0 拉中心：${JSON.stringify(c)}，應為 ${sumLat / N},${sumLng / N}`);
});

await property('OSM: lat=0 / lon=0 是合法座標——節點不被丟棄、popup 外链不缺', { iterations: 1 }, () => {
  const ctx = loadOSM();
  const { toGeoJSON, createPopup } = ctx.sandbox;
  const data = { elements: [
    { type: 'node', id: 1, lat: 0, lon: 121.5, tags: { amenity: 'school' } },
    { type: 'node', id: 2, lat: 24.5, lon: 0, tags: { amenity: 'school' } },
    { type: 'node', id: 3, lat: 0, lon: 0, tags: { amenity: 'school' } }
  ] };
  const fc = toGeoJSON(data, 'school');
  assert(fc.features.length === 3, `零值節點被丟棄：${fc.features.length}/3`);
  const popup1 = createPopup(fc.features[0], 'school');
  assert(popup1.includes('maps?q=0,121.5'), 'lat=0 的 Google Maps 連結被 truthiness 吞掉');
  const popup2 = createPopup(fc.features[1], 'school');
  assert(popup2.includes('maps?q=24.5,0'), 'lon=0 的 Google Maps 連結被 truthiness 吞掉');
  assert(popup2.includes('openstreetmap.org/node/2'), 'lat=24.5/lon=0 的 OSM 連結被吞掉');
});

await property('OSINT 試算表: 空白架次欄視為缺值恆不計為零；僅收非負整數', { iterations: 200, seed: 20261213 }, (r) => {
  const ctx = createContext();
  load(ctx, 'osint_data.js');
  const parse = ctx.window.OsintData.parseSheetRows;
  assert(typeof parse === 'function', 'parseSheetRows 匯出缺失');
  const lines = ['"日期","星期","架次"'];
  const good = [];
  for (let i = 0; i < r.int(3, 8); i++) {
    const m = r.int(1, 12), d = r.int(1, 28), y = 2026, c = r.int(0, 60);
    lines.push(`"${m}/${d}/${y}","x","${c}"`);
    good.push(c);
  }
  lines.push('"3/15/2026","x",""', '"3/16/2026","x","2.5"', '"3/17/2026","x","-3"', '"3/18/2026","x","abc"');
  const rows = parse(lines.join('\n'));
  assert(rows.length === good.length, `缺值/垃圾欄位數不符：${rows.length} vs ${good.length}`);
  assert(rows.every(row => Number.isInteger(row.count) && row.count >= 0), '非負整數之外的值混入');
  assert(rows.reduce((a, row) => a + row.count, 0) === good.reduce((a, c) => a + c, 0), '總和不等——缺值被當成數字进出');
});

process.exit(summary());
