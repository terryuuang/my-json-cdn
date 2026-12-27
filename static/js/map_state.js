// ==========================================================
// map_state.js - 全域設定常數、共用狀態、基礎文字/欄位工具
// 由 main.js 拆分而來（Phase E 可維護性重構），需最先載入
// ==========================================================

// ==========================================================
// 資料來源 URL 設定（支援自訂 DOMAIN）
// ==========================================================
// 統一資料規格：所有 GeoJSON/JSON 資料集集中於 geojson/ 目錄
// 對外最新版同步至 https://github.com/terryuuang/my-json-cdn/tree/main/geojson
// 專案根目錄的舊檔暫時保留，待確認無外部依賴後再移除
const DATA_BASE_URL = './geojson/';  // 使用相對路徑以支援自訂域名
const GEOJSON_FILENAME = 'joseph_w.geojson';

// ==========================================================
// 更新日誌設定（統一維護）
// ==========================================================
const CHANGELOG = [
  {
    date: '2026年12月28日',
    description: 'v0.9.3：繁簡字典因網路不穩載入失敗時會自動重試，不必重新整理即可恢復繁簡互通搜尋。'
  },
  {
    date: '2026年12月28日',
    description: 'v0.9.2：修正以空域底圖連結開啟時，底圖按鈕仍標示為海域。'
  },
  {
    date: '2026年12月24日',
    description: 'v0.9.1：小標誌與 App 面板標誌改為去背，深色與淺色模式都能融入畫面。'
  },
  {
    date: '2026年12月24日',
    description: 'v0.9.0：手機版全面改版，加入底部導覽列、可下拉關閉的面板與點位資訊卡；標誌重繪為向量圖並加上翻開地圖的動畫；開站與按鈕反應更快，原有功能不變。'
  },
  {
    date: '2026年12月24日',
    description: 'v0.8.9：國防部通報未載明共機或共艦時仍顯示當日資料，並標示為未提供。'
  },
  {
    date: '2026年12月24日',
    description: 'v0.8.8：確保更新後載入最新程式，修正部分裝置仍無法點擊線段開啟資訊視窗的問題。'
  },
  {
    date: '2026年12月24日',
    description: 'v0.8.7：修正點擊線段或圖形邊線時無法開啟資訊視窗的問題。'
  },
  {
    date: '2026年12月14日',
    description: 'v0.8.6：禁航區顏色預設色票新增黃色與橙色，紅、橙、黃、綠、青、藍、紫 7 色齊備。'
  },
  {
    date: '2026年12月11日',
    description: 'v0.8.5：AIS 快照支援將中國環監閩系列船名轉成繁體中文，並顯示三位數編號。'
  },
  {
    date: '2026年12月11日',
    description: 'v0.8.4：AIS 快照支援將完整的中國漁政拼音船名轉成繁體中文。'
  },
  {
    date: '2026年12月11日',
    description: 'v0.8.3：AIS 快照按需讀取可獨立更新的繁體船名清單，並保留原始廣播船名。'
  },
  {
    date: '2026年12月11日',
    description: 'v0.8.1：修正 OSM 設施名稱顯示與座標判讀、AIS 快照的缺值與時間解析，以及試算表架次統計。'
  },
  {
    date: '2026年12月03日',
    description: '效能與品質（v0.8.0）：搜尋改由預建索引服務，每次鍵入從約 11 毫秒降到 1 毫秒以內，'
      + '且比對結果與舊版逐字相同（由屬性測試保證）；350KB 繁簡轉換改為首次搜尋才載入、資料檔提前預載、'
      + '統計腳本延後載入，開站 DOM 就緒時間縮短約 3 倍。移除「通報活動範圍」向量化圖層（與每日統計重複）。'
      + '新增 29 項屬性測試與不變量文件（INVARIANTS.md），歷年修復的 bug 全部轉為可重現的隨機測試。'
  },
  {
    date: '2026年09月22日',
    description: '海底電纜分享參數（v0.7.8）：cable=all 開全部、cable=tpkm2 只顯示指定電纜並自動縮放，'
      + '支援代號簡寫與多條逗號分隔；比不到時退回顯示全部。刻意不用會漂移的序號。'
  },
  {
    date: '2026年09月22日',
    description: '修正資料圖層下拉（v0.7.7）：選單曾被控制面板蓋住導致「點了沒反應」，並修正無法多選。'
  },
  {
    date: '2026年09月22日',
    description: '網址參數支援 # 片段（v0.7.6）：# 與 ? 完全等效且逐鍵覆蓋；# 不進伺服器連線紀錄、'
      + '長度上限更高；調色寫回原本那一側；手動改 # 直接重繪不重新載入。'
  },
  {
    date: '2026年09月21日',
    description: '手機版修正（v0.7.5）：面板被自己的遮罩吃掉點擊、長按座標選單誤關；桌面 popup 加寬。'
  },
  {
    date: '2026年09月21日',
    description: '介面修正（v0.7.4）：popup 寬度改為開啟當下依視窗計算，窄畫面不再破版。'
  },
  {
    date: '2026年09月21日',
    description: '官方示意圖上圖臺（v0.7.2）：國防部每日示意圖依原圖格線換算精準貼合（誤差 <1px），'
      + '附透明度控制列；版面改版時自動移除，寧可不顯示也不畫錯位置。點位 popup 新增衛星縮圖與最高解析度縮放。'
  },
  {
    date: '2026年09月21日',
    description: 'PLATracker 圖臺化（v0.7.1）：改讀公開資料自行排版（最新架次、7/30 日統計、長條圖），'
      + '不再嵌入整頁試算表；修正面板遮罩與橫向捲軸。'
  },
  {
    date: '2026年09月21日',
    description: '地圖互動（v0.7.0）：右鍵／長按選單顯示座標並一鍵搜尋周邊；動態島提示例子改為可點按鈕。'
  },
  {
    date: '2026年09月17日',
    description: 'v0.6.5–v0.6.9：動態島整合搜尋（分層／戰區／ADIZ／百科／線上地名）、國防部機艦繞臺與'
      + 'PLATracker 資料接入、Open-Meteo 海象、繁簡通配維基百科查詢修正、手機鍵盤與破版系列修正、'
      + 'App 面板更新資訊重排。'
  },
  {
    date: '2026年04月09日',
    description: 'v0.3–v0.6.4：多圖形參數（multi 圓／線／多邊形／扇形）、圖形顏色參數、KML 匯出、'
      + 'PWA 離線安裝、筆記系統、戰區與海浬線疊加、防空識別區、搜尋效能與行動版體驗一系列優化。'
  },
  {
    date: '2025年11月24日',
    description: 'v0.1–v0.2：Leaflet 地圖骨架、GeoJSON 點位渲染、半徑搜尋、popup 與基礎篩選。'
  }
];

// 全域變數
let map;
let allFeatures = [];
// 分層索引快取：加速分層篩選
let layerIndex = null; // { layerName: Feature[] }
let currentMarkers = L.layerGroup();
let centerMarker = null;
// 禁航區圖層（No-Fly Zones）
let nfzLayerGroup = L.layerGroup();
const NFZ_NEARBY_BUFFER_KM = 100;
let unitsVisible = true;
// 繪圖控制元件
let drawnItems = null;
let drawControl = null;

// 動態島天氣即時活動輪播（osint_weather.js）的預設點位：
// 中國沿岸/台灣沿岸常用 OSINT 觀測點，逐點輪播風速/雲量/起霧等判讀提示
const OSINT_PRESET_LOCATIONS = [
  { label: '福建沿岸（平潭）', lat: 25.03, lng: 119.55 },
  { label: '浙江沿岸（舟山）', lat: 29.95, lng: 122.2 },
  { label: '廣東沿岸（汕頭）', lat: 23.35, lng: 116.9 },
  { label: '新竹外海', lat: 24.9, lng: 120.85 },
  { label: '臺中外海', lat: 24.2, lng: 120.2 },
  { label: '花蓮外海', lat: 23.9, lng: 121.75 },
  { label: '福鼎（沙埕）', lat: 27.15, lng: 120.43 },
  { label: '寧德（三都澳）', lat: 26.68, lng: 119.98 },
  { label: '福州（馬尾）', lat: 26.0, lng: 119.46 },
  { label: '泉州', lat: 24.87, lng: 118.68 },
  { label: '廈門', lat: 24.48, lng: 118.09 },
  { label: '汕尾', lat: 22.78, lng: 115.36 }
];
window.OSINT_PRESET_LOCATIONS = OSINT_PRESET_LOCATIONS;

// GeoJSON properties 內分層欄位的容錯讀取（不同資料來源可能用不同鍵名）
function getFeatureLayerName(props) {
  return props.layer || props['分層'] || props['類別'] || '武裝警察、海外軍事設施及其他分類';
}

// 建立分層索引（一次 O(N)），提高後續分層切換效能
function buildLayerIndex(features) {
  const idx = Object.create(null);
  for (const f of features) {
    const props = f.properties || {};
    const layerName = getFeatureLayerName(props);
    (idx[layerName] ||= []).push(f);
  }
  return idx;
}

// 篩選功能 - 根據距離篩選點位
function filterFeaturesByDistance(features, centerLat, centerLng, radiusKm = 50) {
return features.filter(feature => {
    const coords = feature.geometry.coordinates;
    const distance = calculateDistance(centerLat, centerLng, coords[1], coords[0]);
    return distance <= radiusKm;
});
}

// 預設搜尋半徑（km）：帶座標 50、未帶座標 100。
// 這條規則曾被分享連結過度依賴（連結省略 radius 時畫面範圍全憑它），抽成
// 單一函數讓 bootstrap 與屬性測試共用同一個事實來源。
function defaultRadiusKm(hasCoordinates) {
  return hasCoordinates ? 50 : 100;
}

// 檢測是否為手機設備
function isMobileDevice() {
return window.innerWidth <= 768 || /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
}

// 清理文字中的HTML實體字符和多餘空格
function cleanText(text) {
if (!text) return '';

return text.toString()
    .replace(/&nbsp;/g, ' ')           // 替換 &nbsp; 為普通空格
    .replace(/&amp;/g, '&')           // 替換 &amp; 為 &
    .replace(/&lt;/g, '<')            // 替換 &lt; 為 <
    .replace(/&gt;/g, '>')            // 替換 &gt; 為 >
    .replace(/&quot;/g, '"')          // 替換 &quot; 為 "
    .replace(/&#39;/g, "'")           // 替換 &#39; 為 '
    .replace(/\s+/g, ' ')             // 多個空格替換為單個空格
    .trim();                          // 移除首尾空格
}

// 與 div.textContent→innerHTML 的跳脫結果一致（& < > "），但不用每次建立 DOM 元素
function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// 用於 HTML 屬性值（雙引號/單引號跳脫），與 escapeHtml 分開是因為屬性值不需要跳脫 < >
function escapeAttr(str) {
  return String(str || '').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// 三點液態脈動（見 main.css「液態 UI 系統」）。刻意用 SVG 圓點 + SVG 內的 filter 屬性，
// 而不是對 HTML 元素套 CSS filter:url(#liquid-goo)：WebKit 對後者渲染錯誤，Safari 上圓點會被裁掉或整組消失
function thinkingOrbsHtml(label = '載入中') {
  return `<svg class="thinking-orbs" viewBox="0 0 44 16" role="img" aria-label="${escapeAttr(label)}">`
    + '<g filter="url(#liquid-goo)"><circle cx="8" cy="8" r="5"/><circle cx="22" cy="8" r="5"/><circle cx="36" cy="8" r="5"/></g></svg>';
}

function extractReferenceLinks(rawText) {
  const source = rawText == null ? '' : rawText.toString();
  const urlRegex = /(https?:\/\/[^\s]+)/g;
  const matchedURLs = source.match(urlRegex) || [];
  const textWithoutUrls = source.replace(urlRegex, ' ');
  return {
    links: matchedURLs,
    text: textWithoutUrls
  };
}

function formatDescriptionText(text) {
  if (!text) return '';

  return text.toString()
    .replace(/&nbsp;/g, ' ')
    .replace(/\u00A0/g, ' ')
    .replace(/\u3000/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/([。；])/g, '$1\n')
    .replace(/\s+(?=(裝備[:：]|戰術編號[:：]|部隊番號[:：]|別稱[:：]|榮譽稱號[:：]|車牌號[:：]|電話[:：]|地址[:：]|訓練科目[:：]|此地訓練科目[:：]|司令員[:：]|政治委員[:：]))/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map(line => cleanText(line))
    .filter(Boolean)
    .join('\n');
}

// 僅供「顯示」使用的分層名稱轉換：原始 GeoJSON/篩選邏輯一律維持「解放軍」不變，
// 只在呈現給使用者的文字（popup、搜尋結果等）改顯示為「共軍」
function toDisplayLayerName(name) {
  if (!name) return name;
  return String(name).replace(/解放軍/g, '共軍');
}

function buildPopupFieldHtml(label, value, options = {}) {
  const {
    accentColor = '',
    accentColorDark = '',
    multiline = false,
    valueClassName = ''
  } = options;

  const cleanValue = multiline ? formatDescriptionText(value) : cleanText(value);
  if (!cleanValue) return '';

  const extraClass = multiline ? ' popup-field-multiline' : '';
  const valueClass = ['popup-field-value', valueClassName].filter(Boolean).join(' ');
  // 淺色/深色模式使用不同的強調色（透過 CSS 變數切換，見 .popup-field-badge），
  // 避免深色主題下深色文字疊在灰底上難以辨識
  const styleAttr = accentColor
    ? ` style="--field-accent: ${accentColor}; --field-accent-dark: ${accentColorDark || accentColor}; font-weight: 600;"`
    : '';

  return `<div class="popup-field${extraClass}"><div class="popup-field-label">${escapeHtml(label)}</div><div class="${valueClass}"${styleAttr}>${escapeHtml(cleanValue)}</div></div>`;
}

// （保留由點擊地圖/切換按鈕控制面板開關）

// 根據分層篩選特徵
function filterFeaturesByLayer(features, selectedLayer) {
if (!selectedLayer) return features;
// 若已建立索引，直接回傳對應陣列（避免重複掃描全量 features）
if (layerIndex && layerIndex[selectedLayer]) return layerIndex[selectedLayer];
// 後備：無索引時退回線性過濾
return features.filter(feature => {
    const props = feature.properties || {};
    const layerName = getFeatureLayerName(props);
    return layerName === selectedLayer;
});
}
