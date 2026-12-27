// 搜尋工具：OpenCC.js 繁簡轉換 + Nominatim API + 模糊搜尋
(function() {
  // ==========================================================
  // OpenCC.js 繁簡轉換（CDN 延後載入）
  //
  // full.js 約 350KB，是整站最大的單一外部腳本，但它只在搜尋／維基百科
  // 查詢時才被用到。延後載入讓它退出開站關鍵路徑（Service Worker 仍預快取，
  // 離線可用）；載入完成前所有轉換一律退回原文，與 OpenCC 載入失敗時的
  // 既有降級行為完全相同，之後的轉換自動生效。
  // ==========================================================
  const OPENCC_CDN = 'https://cdn.jsdelivr.net/npm/opencc-js@1.0.5/dist/umd/full.js';
  let t2sConverter = null;
  let s2tConverter = null;
  let openccPromise = null;
  let openccRetryAt = Infinity;
  // 失敗後的冷卻時間。建索引會連續觸發上千次轉換，只限次數會在數十毫秒內把機會用完
  const OPENCC_RETRY_MS = 30000;

  // 初始化 OpenCC 轉換器
  function initOpenCC() {
    if (typeof OpenCC === 'undefined') {
      console.warn('[Search] OpenCC.js 未載入，使用基本轉換');
      return false;
    }

    try {
      // 繁體（台灣）→ 簡體（中國大陸）
      // 反向的簡轉繁字典等 simplified2Traditional 第一次用到才建，縮短單次佔用
      t2sConverter = OpenCC.Converter({ from: 'tw', to: 'cn' });
      return true;
    } catch (error) {
      console.error('[Search] OpenCC 初始化失敗:', error);
      return false;
    }
  }

  // 第一次需要繁簡轉換時才下載 OpenCC；載入完成後重建尚未轉換過的搜尋索引
  function ensureOpenCC() {
    if (t2sConverter) return Promise.resolve(true);
    if (!openccPromise || Date.now() >= openccRetryAt) {
      openccRetryAt = Infinity;
      openccPromise = new Promise(resolve => {
        const script = document.createElement('script');
        script.src = OPENCC_CDN;
        script.onload = () => resolve(initOpenCC());
        script.onerror = () => resolve(false);
        document.head.appendChild(script);
      });
      openccPromise.then(ready => {
        if (ready) rebuildSearchIndex();
        else openccRetryAt = Date.now() + OPENCC_RETRY_MS;
      });
    }
    return openccPromise;
  }

  // 繁轉簡函數
  function traditional2Simplified(text) {
    if (!text) return '';

    // 如果 OpenCC 可用，使用它
    if (t2sConverter) {
      try {
        return t2sConverter(text);
      } catch (error) {
        console.error('[Search] OpenCC 轉換錯誤:', error);
      }
    } else {
      ensureOpenCC();
    }

    // Fallback: 返回原文（大部分簡體字已經是簡體了）
    return text;
  }

  // 簡轉繁函數
  function simplified2Traditional(text) {
    if (!text) return '';

    if (t2sConverter) {
      try {
        // 簡體（中國大陸）→ 繁體（台灣）
        s2tConverter ||= OpenCC.Converter({ from: 'cn', to: 'tw' });
        return s2tConverter(text);
      } catch (error) {
        console.error('[Search] OpenCC 轉換錯誤:', error);
      }
    } else {
      ensureOpenCC();
    }

    return text;
  }

  // ==========================================================
  // Nominatim API 整合
  // ==========================================================

  const NOMINATIM_CONFIG = {
    endpoint: 'https://nominatim.openstreetmap.org/search',
    // 根據 Nominatim 使用政策：每秒最多 1 個請求
    rateLimitMs: 1100, // 1.1 秒，留點餘裕
    userAgent: 'MapSearchApp/1.0',
    // 快取搜尋結果（避免重複請求）
    cache: new Map(),
    cacheMaxAge: 3600000, // 1 小時
    // 請求隊列
    requestQueue: [],
    isProcessing: false
  };

  // Rate limiting 請求處理器
  async function nominatimRequest(query) {
    return new Promise((resolve, reject) => {
      // 檢查快取
      const cacheKey = query.toLowerCase();
      const cached = NOMINATIM_CONFIG.cache.get(cacheKey);

      if (cached && Date.now() - cached.timestamp < NOMINATIM_CONFIG.cacheMaxAge) {
        resolve(cached.data);
        return;
      }

      // 加入請求隊列
      NOMINATIM_CONFIG.requestQueue.push({ query, resolve, reject });

      // 處理隊列
      processNominatimQueue();
    });
  }

  // 處理 Nominatim 請求隊列（確保 rate limit）
  async function processNominatimQueue() {
    if (NOMINATIM_CONFIG.isProcessing || NOMINATIM_CONFIG.requestQueue.length === 0) {
      return;
    }

    NOMINATIM_CONFIG.isProcessing = true;
    const { query, resolve, reject } = NOMINATIM_CONFIG.requestQueue.shift();

    try {
      const params = new URLSearchParams({
        q: query,
        format: 'json',
        limit: 5,
        addressdetails: 1,
        'accept-language': 'zh-CN,zh-TW,zh'
      });

      const response = await fetch(`${NOMINATIM_CONFIG.endpoint}?${params}`, {
        headers: {
          'User-Agent': NOMINATIM_CONFIG.userAgent
        }
      });

      if (!response.ok) {
        throw new Error(`Nominatim API error: ${response.status}`);
      }

      const data = await response.json();

      // 存入快取
      NOMINATIM_CONFIG.cache.set(query.toLowerCase(), {
        data: data,
        timestamp: Date.now()
      });

      resolve(data);

    } catch (error) {
      console.error('[Search] Nominatim 請求失敗:', error);
      reject(error);
    } finally {
      // 等待 rate limit 時間後處理下一個請求
      setTimeout(() => {
        NOMINATIM_CONFIG.isProcessing = false;
        processNominatimQueue();
      }, NOMINATIM_CONFIG.rateLimitMs);
    }
  }

  // 搜尋 Nominatim（包含繁簡轉換）
  async function searchNominatim(query) {
    if (!query || query.trim().length < 2) {
      return [];
    }

    try {
      // 同時搜尋繁體和簡體
      const queries = [
        query,
        traditional2Simplified(query)
      ].filter((q, i, arr) => arr.indexOf(q) === i); // 去重

      // 並行搜尋所有變體（但會被 rate limit 序列化）
      const results = await Promise.all(
        queries.map(q => nominatimRequest(q).catch(() => []))
      );

      // 合併並去重結果
      const allResults = results.flat();
      const uniqueResults = [];
      const seen = new Set();

      for (const result of allResults) {
        const key = `${result.lat},${result.lon}`;
        if (!seen.has(key)) {
          seen.add(key);
          uniqueResults.push({
            displayName: result.display_name,
            name: result.name || result.display_name.split(',')[0],
            lat: parseFloat(result.lat),
            lng: parseFloat(result.lon),
            type: result.type,
            source: 'nominatim',
            importance: result.importance || 0
          });
        }
      }

      return uniqueResults;

    } catch (error) {
      console.error('[Search] Nominatim 搜尋錯誤:', error);
      return [];
    }
  }

  // ==========================================================
  // 模糊搜尋（本地 GeoJSON）
  //
  // 每次敲鍵盤都做上萬次 OpenCC 轉換是搜尋輸入卡頓的根源（v0.8.0 前每次
  // 按鍵 6,678 個點位 × 每個欄位都轉換一次，實測 ~11ms/按鍵）。改为：
  //   1. 地圖就緒後建立一次索引——每個欄位只做一次「小寫＋繁轉簡」正規化
  //      （由 prepareSearchIndexWhenIdle 切成小段，不佔住主執行緒）；
  //   2. 每次按鍵只正規化「查詢字串」一次，之後是純 includes() 掃描；
  //   3. OpenCC 延後載入完成時自動分段重建索引，語意（繁簡通配）完全不變。
  // ==========================================================

  const SEARCH_INDEX_FIELDS = ['名稱', 'name', '說明', 'layer'];

  // 正規化：小寫 → 繁轉簡。順序與舊版 fuzzyMatch 逐字一致，維持比對行為
  function normalizeForSearch(text) {
    return traditional2Simplified(String(text).toLowerCase());
  }

  let searchIndex = null;   // { source, entries, converted }
  let indexWanted = null;   // 尚未建立（等 OpenCC）時記下要索引的陣列

  // { feature, coords, displayName, layer, fields: {field: 正規化字串}, all }；不可搜尋者為 null
  function buildSearchEntry(feature) {
    if (!feature.properties || feature.geometry?.type !== 'Point') return null;
    if (!feature.geometry.coordinates?.slice(0, 2).every(Number.isFinite)) return null;
    const fields = Object.create(null);
    let all = '';
    for (const field of SEARCH_INDEX_FIELDS) {
      const value = feature.properties[field];
      if (!value) continue;
      const normalized = normalizeForSearch(value);
      fields[field] = normalized;
      all += normalized + '\u0000';
    }
    return {
      feature,
      coords: feature.geometry.coordinates,
      displayName: feature.properties['名稱'] || feature.properties.name || '未命名',
      layer: feature.properties.layer || '未分類',
      fields,
      all
    };
  }

  function buildSearchIndex(features) {
    const converted = t2sConverter !== null;
    return { source: features, entries: features.map(buildSearchEntry).filter(Boolean), converted };
  }

  // 等 OpenCC 就緒後才分段建立索引，每段約 8ms，讓點擊與拖曳能插隊。
  // 全部完成才換上 searchIndex；在那之前搜尋走逐筆路徑，結果相同
  async function prepareSearchIndexWhenIdle(features) {
    indexWanted = features;
    await ensureOpenCC();
    let converted = t2sConverter !== null;
    let entries = [];
    for (let i = 0; i < features.length;) {
      await new Promise(resolve => {
        if (window.requestIdleCallback) window.requestIdleCallback(resolve, { timeout: 500 });
        else setTimeout(resolve, 16);
      });
      if (indexWanted !== features) return; // 已換成另一份資料
      if (!converted && t2sConverter) { // 字典在建立途中才就緒：從頭來過，避免混入未轉換的項目
        converted = true;
        entries = [];
        i = 0;
      }
      const until = performance.now() + 8;
      do {
        const entry = buildSearchEntry(features[i++]);
        if (entry) entries.push(entry);
      } while (i < features.length && performance.now() < until);
    }
    searchIndex = { source: features, entries, converted };
  }

  // 資料載入後呼叫；OpenCC 尚未載入時先以原文建索引，載入完成後自動重建
  function prepareSearchIndex(features) {
    searchIndex = buildSearchIndex(features);
    indexWanted = features;
    if (!searchIndex.converted) ensureOpenCC();
  }

  function rebuildSearchIndex() {
    if (indexWanted && searchIndex && !searchIndex.converted) {
      searchIndex = null; // 重建期間走逐筆路徑，不拿轉換後的查詢比對原文索引
      prepareSearchIndexWhenIdle(indexWanted);
    }
  }

  // 模糊搜尋：檢查是否包含（忽略大小寫、繁簡通配）
  function fuzzyMatch(text, query) {
    if (!text || !query) return false;

    // 將文本和查詢都轉成簡體小寫
    const normalizedText = normalizeForSearch(text);
    const normalizedQuery = normalizeForSearch(query);

    return normalizedText.includes(normalizedQuery);
  }

  // 搜尋 GeoJSON features
  function searchFeatures(features, query, options = {}) {
    const {
      searchFields = ['名稱', '說明', 'layer'],
      maxResults = 50,
      minQueryLength = 1
    } = options;

    if (!query || query.trim().length < minQueryLength) {
      return [];
    }

    const trimmedQuery = query.trim();
    const normalizedQuery = normalizeForSearch(trimmedQuery);
    const indexed = searchIndex && searchIndex.source === features &&
      searchFields.every(field => SEARCH_INDEX_FIELDS.includes(field));
    const results = [];

    const candidates = indexed ? searchIndex.entries : null;
    const count = candidates ? candidates.length : features.length;

    for (let i = 0; i < count; i++) {
      const entry = candidates ? candidates[i] : null;
      const feature = entry ? entry.feature : features[i];

      if (!entry) {
        // 無索引退回路徑：維持逐一正規化（例如呼叫端傳入自訂欄位）
        if (!feature.properties || feature.geometry?.type !== 'Point') continue;
        if (!feature.geometry.coordinates?.slice(0, 2).every(Number.isFinite)) continue;
      } else if (!entry.all.includes(normalizedQuery)) {
        continue; // 快速排除：任何欄位都不可能命中
      }

      let matched = false;
      let matchedField = '';
      let matchScore = 0;

      // 檢查各個字段
      for (const field of searchFields) {
        const fieldValue = entry ? entry.fields[field] : feature.properties[field];
        if (!fieldValue) continue;
        const normalizedField = entry ? fieldValue : normalizeForSearch(fieldValue);

        if (normalizedField.includes(normalizedQuery)) {
          matched = true;
          matchedField = field;

          // 計算匹配分數（用於排序）：精確匹配得高分
          if (normalizedField === normalizedQuery) {
            matchScore = 100;
          } else if (normalizedField.startsWith(normalizedQuery)) {
            matchScore = 80;
          } else {
            matchScore = 50;
          }

          break;
        }
      }

      if (matched) {
        results.push(entry ? {
          feature: feature,
          matchedField: matchedField,
          matchScore: matchScore,
          displayName: entry.displayName,
          layer: entry.layer,
          coordinates: entry.coords,
          source: 'local'
        } : {
          feature: feature,
          matchedField: matchedField,
          matchScore: matchScore,
          displayName: feature.properties['名稱'] || feature.properties.name || '未命名',
          layer: feature.properties.layer || '未分類',
          coordinates: feature.geometry.coordinates,
          source: 'local'
        });
      }

      // 限制結果數量
      if (results.length >= maxResults) break;
    }

    // 按分數排序
    results.sort((a, b) => b.matchScore - a.matchScore);

    return results;
  }

  // 混合搜尋：本地 GeoJSON + Nominatim API
  async function searchCombined(features, query, options = {}) {
    const {
      includeNominatim = true,
      maxResults = 50,
      nominatimMaxResults = 5
    } = options;

    // 1. 先搜尋本地 GeoJSON（即時）
    const localResults = searchFeatures(features, query, options);

    // 2. 如果本地結果少於 5 個，且查詢長度 >= 3，則搜尋 Nominatim
    if (includeNominatim && localResults.length < 5 && query.trim().length >= 3) {
      try {
        const nominatimResults = await searchNominatim(query);

        // 轉換 Nominatim 結果格式
        const formattedNominatim = nominatimResults.slice(0, nominatimMaxResults).map(result => ({
          displayName: result.displayName,
          name: result.name,
          layer: result.type || '地點',
          coordinates: [result.lng, result.lat],
          source: 'nominatim',
          matchScore: 40 + (result.importance * 10) // Nominatim 結果分數較低
        }));

        // 合併結果
        const combined = [...localResults, ...formattedNominatim];
        combined.sort((a, b) => b.matchScore - a.matchScore);

        return combined.slice(0, maxResults);

      } catch (error) {
        console.error('[Search] Nominatim 搜尋錯誤:', error);
        return localResults;
      }
    }

    return localResults;
  }

  // 高亮匹配文本
  function highlightMatch(text, query) {
    if (!text || !query) return text;

    const normalizedText = traditional2Simplified(text.toString());
    const normalizedQuery = traditional2Simplified(query.toString().toLowerCase());

    // 找到匹配位置
    const lowerText = normalizedText.toLowerCase();
    const index = lowerText.indexOf(normalizedQuery);

    if (index === -1) return text;

    // 返回高亮HTML
    const before = text.substring(0, index);
    const match = text.substring(index, index + query.length);
    const after = text.substring(index + query.length);

    return `${before}<mark class="search-highlight">${match}</mark>${after}`;
  }

  // ==========================================================
  // 初始化和導出
  // ==========================================================
  // OpenCC 探測：腳本若在 HTML 內保留（例如離線測試），DOMContentLoaded 時
  // 直接初始化；否則等第一次使用時由 ensureOpenCC() 延後載入
  function tryInitOpenCC() {
    if (typeof OpenCC !== 'undefined') initOpenCC();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', tryInitOpenCC);
  } else {
    tryInitOpenCC();
  }

  // 導出到全局
  window.searchUtils = {
    traditional2Simplified,
    simplified2Traditional,
    fuzzyMatch,
    searchFeatures,
    searchNominatim,
    searchCombined,
    highlightMatch,
    prepareSearchIndex,
    prepareSearchIndexWhenIdle,
    ensureOpenCC,
    // 提供 OpenCC 狀態檢查
    isOpenCCReady: () => t2sConverter !== null
  };
})();
