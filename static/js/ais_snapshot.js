// AIS 船舶快照 URL 圖層
// 支援 /#ais=<vessel>|<vessel>
(function () {
  const TYPE_LABELS = { c: '陸漁', g: '公務／軍艦', d: '暗船', k: '民兵目標', n: '非漁中共船' };
  const TYPE_COLORS = { c: '#2563eb', g: '#dc2626', d: '#7c3aed', k: '#f97316', n: '#ea580c' };
  const REGION_LABELS = { n: '北部', w: '西部', sw: '西南', e: '東部', se: '東南' };
  const VALID_TYPES = new Set(Object.keys(TYPE_LABELS));
  const VALID_REGIONS = new Set(Object.keys(REGION_LABELS));
  const DEFAULT_COLOR = '#334155';
  const MAX_HASH_LENGTH = 90000;
  const MAX_VESSELS = 1000;
  const MAX_RECORD_LENGTH = 700;
  const MAX_FIELD_LENGTHS = [16, 80, 16, 16, 4, 8, 8, 8, 40, 16, 35];
  const DEFAULT_AIS_CENTER = [23.75, 121.0];
  const DEFAULT_AIS_ZOOM = 7;
  const MANUAL_ANNOTATIONS_URL = '/data/ais_vessel_aliases.json';

  let layerGroup = null;
  let mapRef = null;
  let manualAnnotations = null;
  let annotationRequest = null;

  function escapeHtml(value) {
    const div = document.createElement('div');
    div.textContent = value ?? '';
    return div.innerHTML;
  }

  // 常見中國公務船／軍艦英文船名 → 中文顯示名稱（純顯示層轉換，不影響底層 vessel.name／MMSI 等資料）
  // AIS 廣播的船名欄位多半是無空格、全大寫的拼音／英文，例如 CHINACOASTGUARD2308、CCG3901、
  // 也有部分轉發器直接用羅馬拼音（HAIJING/HAIXUN 等）取代英文全名
  const VESSEL_NAME_DISPLAY_RULES = [
    // 中國海警（中國海警局，CCG／China Coast Guard）：
    // CHINACOASTGUARD2308 / CHINA COAST GUARD 2308 / CCG2308 / HAIJING2308 → 海警2308
    { pattern: /^CHINA\s*COAST\s*GUARD\s*0*(\d+)$/i, replace: (m) => `海警${m[1]}` },
    { pattern: /^CCG\s*-?\s*0*(\d+)$/i, replace: (m) => `海警${m[1]}` },
    { pattern: /^HAIJING\s*-?\s*0*(\d+)$/i, replace: (m) => `海警${m[1]}` },

    // 中國海事局（MSA）巡防船：中國籍海巡船的中文本名就是「海巡」+ 編號，
    // 跟臺灣海巡署是不同單位，但船名習慣用字相同
    { pattern: /^CHINA\s*M(?:ARITIME)?\s*S(?:AFETY)?\s*A(?:DMINISTRATION)?\s*0*(\d+)$/i, replace: (m) => `海巡${m[1]}` },
    { pattern: /^HAIXUN\s*-?\s*0*(\d+)$/i, replace: (m) => `海巡${m[1]}` },

    // 中國海監（舊制，2013年已併入海警局，部分歷史資料/AIS 快取仍可能看到）：
    // CHINAMARINESURVEILLANCE46 / HAIJIAN46 → 海監46
    { pattern: /^CHINA\s*MARINE\s*SURVEILLANCE\s*0*(\d+)$/i, replace: (m) => `海監${m[1]}` },
    { pattern: /^HAIJIAN\s*-?\s*0*(\d+)$/i, replace: (m) => `海監${m[1]}` },

    // 漁政船名：CHINAFISHERYLAWENFORCEMENT88 / YUZHENG88 → 漁政88
    // ZHONGGUOYUZHENG35405 → 中國漁政35405
    { pattern: /^CHINA\s*FISHERY\s*LAW\s*ENFORCEMENT\s*0*(\d+)$/i, replace: (m) => `漁政${m[1]}` },
    { pattern: /^(ZHONG\s*GUO\s*-?\s*)?YU\s*ZHENG\s*-?\s*0*(\d+)$/i, replace: (m) => `${m[1] ? '中國' : ''}漁政${m[2]}` },

    // 中國環監閩系列：ZHONGGUOHUANJIANMIN1 → 中國環監閩001
    { pattern: /^ZHONG\s*GUO\s*HUAN\s*JIAN\s*MIN\s*-?\s*(\d{1,3})$/i,
      replace: (m) => `中國環監閩${m[1].padStart(3, '0')}` },

    // 解放軍海軍軍艦：PLAN／PLA NAVY + 舷號 → 海軍<舷號>；
    // CNS（Chinese/China Naval Ship）+ 艦名 的英文標示慣例，艦名本身不硬翻譯，只轉換字首
    { pattern: /^(?:PLA\s*NAVY|PLAN)\s*-?\s*0*(\d+)$/i, replace: (m) => `海軍${m[1]}` },
    { pattern: /^CNS\s+(.+)$/i, replace: (m) => `海軍艦艇 ${m[1]}` },

    // 軍艦泛用預設名：AIS 轉發器未設定實際艦名時常見的通用佔位標示，各國軍艦都可能出現
    { pattern: /^WARSHIP\s*0*(\d+)$/i, replace: (m) => `軍艦${m[1]}` },
    { pattern: /^NAVY\s*VESSEL\s*0*(\d+)$/i, replace: (m) => `軍艦${m[1]}` },
  ];

  function toDisplayVesselName(rawName) {
    const name = String(rawName ?? '').trim();
    if (!name) return name;
    for (const { pattern, replace } of VESSEL_NAME_DISPLAY_RULES) {
      const match = name.match(pattern);
      if (match) return replace(match);
    }
    return name;
  }

  function normalizeAnnotationName(value) {
    return typeof value === 'string' ? value.normalize('NFKC').toUpperCase().replace(/[\s\p{Dash_Punctuation}]+/gu, '') : '';
  }

  function indexManualAnnotations(rows) {
    if (!Array.isArray(rows)) throw new TypeError('AIS 標註資料必須是陣列');
    const index = new Map();
    const seen = new Set();
    for (const row of rows) {
      if (typeof row?.mmsi !== 'string' || !/^\d{9}$/.test(row.mmsi)) continue;
      if (seen.has(row.mmsi)) {
        index.delete(row.mmsi);
        continue;
      }
      seen.add(row.mmsi);
      if (!Array.isArray(row.aisNames)) continue;
      const name = typeof row.name === 'string' ? row.name.trim() : '';
      const note = typeof row.note === 'string' ? row.note.trim() : '';
      if (!name && !note) continue;
      const aliases = new Set(row.aisNames.filter(value => typeof value === 'string')
        .map(normalizeAnnotationName).filter(Boolean));
      if (!aliases.size) continue;
      if (name) aliases.add(normalizeAnnotationName(name));
      index.set(row.mmsi, { aliases, name, note });
    }
    return index;
  }

  function loadManualAnnotations() {
    if (!annotationRequest) {
      annotationRequest = (async () => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        try {
          const response = await fetch(MANUAL_ANNOTATIONS_URL, { signal: controller.signal });
          if (response.ok) manualAnnotations = indexManualAnnotations(await response.json());
        } catch (_) {
          // AIS 快照可獨立顯示，下次開啟有船舶的快照時再試。
        } finally {
          clearTimeout(timeout);
        }
      })().finally(() => { annotationRequest = null; });
    }
    return annotationRequest;
  }

  function findManualAnnotation(vessel) {
    const entry = manualAnnotations?.get(vessel.mmsi);
    return entry?.aliases.has(normalizeAnnotationName(vessel.name)) ? entry : null;
  }

  function decodeValue(value) {
    const raw = String(value ?? '').trim();
    if (!raw) return '';
    try {
      return decodeURIComponent(raw.replace(/\+/g, '%20')).trim();
    } catch (_) {
      return raw;
    }
  }

  // 位置無關：hash 現在也承載 shape= 等參數，ais= 不一定是第一個片段。
  // 取原始未解碼值，因為下面會逐欄位 decodeValue()。
  function getRawAisParam() {
    return window.UrlParams.rawHashValue('ais').slice(0, MAX_HASH_LENGTH);
  }

  function hasAisHash() {
    return !!getRawAisParam();
  }

  function parseNumber(value) {
    const text = String(value ?? '').trim();
    if (text === '') return null;
    const num = Number(text);
    return Number.isFinite(num) ? num : null;
  }

  function clampNumber(value, min, max) {
    const num = parseNumber(value);
    if (num === null) return null;
    return Math.min(max, Math.max(min, num));
  }

  function parseBoundedNumber(value, min, max) {
    const num = parseNumber(value);
    if (!Number.isFinite(num) || num < min || num > max) return null;
    return num;
  }

  function normalizeCog(value) {
    const num = parseNumber(value);
    if (num === null) return null;
    return ((Math.round(num) % 360) + 360) % 360;
  }

  function splitVesselFields(rawRecord) {
    const record = rawRecord.slice(0, MAX_RECORD_LENGTH).replace(/：/g, ':');
    const decodeFields = record.includes(':');
    const fields = (decodeFields ? record : decodeValue(record).replace(/：/g, ':')).split(':');
    // A whole-record encoding can leave literal colons in the final timestamp.
    if (fields.length > 11) fields[10] = fields.splice(10).join(':');
    while (fields.length < 11) fields.push('');
    return fields.map((value, index) => (decodeFields ? decodeValue(value) : value.trim())
      .replace(/[\u0000-\u001f\u007f]/g, '').slice(0, MAX_FIELD_LENGTHS[index]));
  }

  function parseVessels() {
    const raw = getRawAisParam();
    if (!raw) return [];

    const vesselRecords = raw
      .replace(/｜/g, '|')
      .replace(/%7C/gi, '|')
      .split('|')
      .slice(0, MAX_VESSELS);

    return vesselRecords
      .map(item => item.trim())
      .filter(Boolean)
      .map(record => {
        const [mmsi, name, lon, lat, type, sog, cog, region, cat, ml, ts] = splitVesselFields(record);
        const vesselType = type.toLowerCase();
        const vesselRegion = region.toLowerCase();
        const vessel = {
          mmsi,
          name,
          lon: parseBoundedNumber(lon, -180, 180),
          lat: parseBoundedNumber(lat, -90, 90),
          type: VALID_TYPES.has(vesselType) ? vesselType : '',
          sog: clampNumber(sog, 0, 80),
          cog: normalizeCog(cog),
          region: VALID_REGIONS.has(vesselRegion) ? vesselRegion : '',
          cat,
          ml: parseNumber(ml),
          ts: ts || null
        };

        if (!/^\d{9}$/.test(vessel.mmsi) || !Number.isFinite(vessel.lon) || !Number.isFinite(vessel.lat) || !vessel.type) {
          return null;
        }
        return vessel;
      })
      .filter(Boolean);
  }

  function buildVesselIcon(vessel) {
    const color = TYPE_COLORS[vessel.type] || DEFAULT_COLOR;
    const heading = Number.isFinite(vessel.cog) ? vessel.cog : 0;

    return L.divIcon({
      className: 'ais-vessel-marker',
      html: `
        <div class="ais-vessel-symbol" style="--ais-color:${color}; --ais-heading:${heading}deg;">
          <svg class="ais-vessel-ship" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path class="ais-vessel-shadow" d="M12 1.6 20.8 22.1 12 17.1 3.2 22.1 12 1.6Z"/>
            <path class="ais-vessel-arrow" d="M12 1.6 20.8 22.1 12 17.1 3.2 22.1 12 1.6Z"/>
          </svg>
        </div>
      `,
      iconSize: [18, 18],
      iconAnchor: [9, 9],
      popupAnchor: [0, -10]
    });
  }

  function buildPopupField(label, value) {
    if (value === null || value === undefined || value === '') return '';
    return `<div class="popup-field"><div class="popup-field-label">${escapeHtml(label)}</div><div class="popup-field-value">${escapeHtml(value)}</div></div>`;
  }

  function formatCog(cog) {
    return cog === null ? null : `${String(cog).padStart(3, '0')}°`;
  }

  function formatTimestamp(value) {
    if (!value) return '';
    const s = String(value).trim();

    // Unix timestamp (純數字，10位秒 or 13位毫秒)
    if (/^\d{10}$/.test(s)) {
      const d = new Date(Number(s) * 1000);
      if (!isNaN(d)) return d.toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false }).replace(/\//g, '-');
    }
    if (/^\d{13}$/.test(s)) {
      const d = new Date(Number(s));
      if (!isNaN(d)) return d.toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false }).replace(/\//g, '-');
    }

    // 有時區的時間維持 UTC 顯示。無時區的時間以臺北當地時間解析。
    const hasTimezone = /Z$|[+-]\d{2}:?\d{2}$/i.test(s);
    const iso = /^\d{4}-\d{2}-\d{2}$/.test(s) ? s + 'T00:00' : s.replace(/\s+/, 'T');
    const d = new Date(iso + (hasTimezone ? '' : '+08:00'));
    if (!isNaN(d)) {
      const tz = hasTimezone ? 'UTC' : 'Asia/Taipei';
      return d.toLocaleString('zh-TW', { timeZone: tz, hour12: false,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit' }).replace(/\//g, '-');
    }

    // 無法解析就原樣顯示
    return s;
  }

  function formatMidlineDistance(value) {
    if (!Number.isFinite(value)) return '';
    const side = value > 0 ? '臺灣側' : value < 0 ? '中國側' : '中線';
    const sign = value > 0 ? '+' : '';
    return `${sign}${value.toFixed(1)} km（${side}）`;
  }

  function buildPopup(vessel) {
    const typeLabel = TYPE_LABELS[vessel.type] || vessel.type || '未知';
    const regionLabel = REGION_LABELS[vessel.region] || '';
    const color = TYPE_COLORS[vessel.type] || DEFAULT_COLOR;
    const annotation = findManualAnnotation(vessel);
    const displayName = annotation?.name || toDisplayVesselName(vessel.name);

    let html = `
      <div class="popup-header">
        <div class="ais-popup-icon" style="background:${color};">${escapeHtml((vessel.type || '?').toUpperCase())}</div>
        <h3 class="popup-title">${escapeHtml(displayName || '未知')}</h3>
      </div>
    `;

    html += buildPopupField('MMSI', vessel.mmsi);
    html += buildPopupField('AIS 原始船名', vessel.name || '未知');
    if (annotation?.name || annotation?.note) {
      html += buildPopupField('人工名稱', annotation.name);
      html += buildPopupField('人工備註', annotation.note);
      html += buildPopupField('標註來源', '人工歷史清單，船名及識別資訊可能已變更');
    }
    html += buildPopupField('類型', typeLabel);
    html += buildPopupField('區域', regionLabel);
    html += buildPopupField('速度', Number.isFinite(vessel.sog) ? `${vessel.sog.toFixed(1)} 節` : null);
    html += buildPopupField('航向', formatCog(vessel.cog));

    if (vessel.type === 'g') {
      html += buildPopupField('類別', vessel.cat);
      html += buildPopupField('中線距離', formatMidlineDistance(vessel.ml));
    }

    html += buildPopupField('最後紀錄', formatTimestamp(vessel.ts));

    return html;
  }

  function shouldUseDefaultAisView() {
    // 讀合併後的參數：#shape=... 也該壓掉 AIS 的預設視野
    const params = window.UrlParams.read();
    return !params.has('lat') &&
      !params.has('lng') &&
      !params.has('coords') &&
      !params.has('shape');
  }

  function render(vessels = parseVessels()) {
    if (!mapRef || !layerGroup) return [];

    layerGroup.clearLayers();
    if (!vessels.length) {
      if (shouldUseDefaultAisView()) {
        try {
          mapRef.setView(DEFAULT_AIS_CENTER, DEFAULT_AIS_ZOOM);
        } catch (_) {}
      }
      return [];
    }

    const markers = vessels.map(vessel => {
      const latlng = [vessel.lat, vessel.lon];
      const marker = L.marker(latlng, { icon: buildVesselIcon(vessel), zIndexOffset: 500 });
      marker.bindPopup(buildPopup(vessel), {
        className: 'custom-popup ais-popup',
        maxWidth: Math.min(420, window.innerWidth - 32),
        minWidth: Math.min(300, window.innerWidth - 48)
      });
      layerGroup.addLayer(marker);
      return { marker, vessel };
    });

    if (!manualAnnotations) {
      loadManualAnnotations().then(() => {
        if (!manualAnnotations?.size) return;
        for (const { marker, vessel } of markers) {
          if (layerGroup.hasLayer(marker) && findManualAnnotation(vessel)) {
            marker.setPopupContent(buildPopup(vessel));
          }
        }
      });
    }

    layerGroup.addTo(mapRef);

    if (shouldUseDefaultAisView()) {
      try {
        mapRef.setView(DEFAULT_AIS_CENTER, DEFAULT_AIS_ZOOM);
      } catch (_) {}
    }

    if (typeof window.updateInfoPanel === 'function') {
      window.updateInfoPanel(`AIS 船舶快照：${vessels.length} 艘`);
    }

    return vessels;
  }

  function init(map) {
    mapRef = map || window.map;
    if (!mapRef || !window.L) return [];

    if (!layerGroup) {
      layerGroup = L.layerGroup();
      window.addEventListener('hashchange', () => render());
    }

    return render();
  }

  window.AISSnapshot = {
    init,
    render,
    hasAisHash,
    parseVessels,
    formatTimestamp
  };
})();
