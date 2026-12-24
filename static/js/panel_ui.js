// ==========================================================
// panel_ui.js - 控制面板顯示/隱藏、資訊面板
// 更新紀錄已統一由 App 面板（pwa.js）呈現，這裡不再有變更日誌 modal
// ==========================================================

// 更新資訊面板，顯示點位統計資訊
function updateInfoPanel(message) {
  const infoPanel = document.getElementById('infoPanel');
  const infoText = document.getElementById('infoText');
  if (!infoPanel || !infoText) return;
  infoText.innerHTML = `
    <div class="info-panel-content">
      <span class="info-message">${message}</span>
    </div>
  `;
  infoPanel.style.display = 'block';
}

// 組出可還原「目前畫面狀態」的分享連結
// layers=/osm= 已由 unified_dropdown.js / osm_facilities.js 即時同步進 URL，這裡只需
// 補上尚未即時同步的地圖中心點／縮放層級（base= 已由 map_init.js 的 switchBaseLayer 同步）
function buildShareUrl() {
  const urlParams = window.UrlParams.read();

  try {
    if (window.map && typeof window.map.getCenter === 'function' && typeof window.map.getZoom === 'function') {
      const center = window.map.getCenter();
      urlParams.set('lat', center.lat.toFixed(6));
      urlParams.set('lng', center.lng.toFixed(6));
      urlParams.set('zoom', window.map.getZoom());
    }
  } catch (_) {
    // 地圖尚未初始化時，退回目前 URL 既有參數
  }

  return window.UrlParams.buildUrl(urlParams);
}

// 將文字複製到剪貼簿，並顯示成功/失敗提示（共用於各種「複製連結」按鈕）
async function copyTextToClipboard(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }

    if (window.IslandActivity) {
      window.IslandActivity.transient('✓ 網址已複製', 'success');
    } else if (window.Notes && typeof window.Notes.showToast === 'function') {
      window.Notes.showToast('網址已複製');
    }
    return true;
  } catch (error) {
    console.error('[Map] 複製網址失敗:', error);
    if (window.IslandActivity) {
      window.IslandActivity.transient('複製網址失敗', 'error');
    } else if (window.Notes && typeof window.Notes.showToast === 'function') {
      window.Notes.showToast('複製網址失敗', 'error');
    }
    return false;
  }
}

// 沿用既有 URL（shape 模式等既有深連結參數不變，僅補上目前實際的地圖中心/縮放）
async function copyCurrentUrl() {
  const url = (() => {
    try {
      return decodeURI(buildShareUrl());
    } catch (_) {
      return buildShareUrl();
    }
  })();
  await copyTextToClipboard(url);
}

// 「分享目前畫面」按鈕：完整重建分享連結並複製。
// 只有走剪貼簿時才回傳成敗（布林值），系統分享選單自有回饋
async function shareCurrentView() {
  const url = buildShareUrl();
  if (navigator.share) {
    try {
      await navigator.share({ title: '溫SINT地圖 - APEINTEL ATLAS', url });
      return;
    } catch (error) {
      if (error.name === 'AbortError') return;
    }
  }
  return copyTextToClipboard(url);
}

// 手機版的半透明遮罩：面板展開時蓋住地圖，點一下即可關閉（#panelBackdrop 的 onclick）
function setPanelBackdrop(visible) {
  document.getElementById('panelBackdrop')?.classList.toggle('show', visible);
}

// 面板版型必須與樣式表的斷點一致；用 UA 判斷會讓橫放的手機套到桌面版型卻少了 hidden，面板關不掉
function isMobileLayout() {
  return window.matchMedia('(max-width: 768px)').matches;
}

// 隱藏/顯示控制面板
function closeControlPanel() {
  const panel = document.getElementById('controlPanel');
  const toggleBtn = document.querySelector('.toggle-panel:not(.toggle-panel-mobile)');
  if (!panel) return;

  panel.classList.remove('show-mobile');
  setPanelBackdrop(false);
  if (isMobileLayout()) {
    panel.classList.remove('hidden');
  } else {
    panel.classList.add('hidden');
  }

  // 桌面版按鈕使用 class 控制顯示
  if (toggleBtn) toggleBtn.classList.remove('panel-open');
}

function togglePanel() {
  const panel = document.getElementById('controlPanel');
  const toggleBtn = document.querySelector('.toggle-panel:not(.toggle-panel-mobile)');

  // 面板開啟時關閉目前的 popup，避免地圖因 popup-elevated 提升的 z-index 蓋住剛開啟的面板
  if (window.map && typeof window.map.closePopup === 'function') {
    window.map.closePopup();
  }

  if (isMobileLayout()) {
    // 手機版使用 show-mobile class
    panel.classList.toggle('show-mobile');
    const open = panel.classList.contains('show-mobile');
    setPanelBackdrop(open);
    if (open) collapseSearchIsland();
  } else {
    // 桌面版使用 hidden class
    panel.classList.toggle('hidden');
    // 面板展開時隱藏按鈕，避免重疊
    if (toggleBtn) {
      if (!panel.classList.contains('hidden')) {
        toggleBtn.classList.add('panel-open');
      } else {
        toggleBtn.classList.remove('panel-open');
      }
    }
  }
}

// 背景遮罩的點擊入口（index.html 的 #panelBackdrop onclick）
function closePanel() {
  closeControlPanel();
  if (window.closeAllDropdowns) window.closeAllDropdowns();
}

let panelLayoutIsMobile = null;

// 初始化面板顯示狀態
function initializePanelState() {
  panelLayoutIsMobile = isMobileLayout();
  const panel = document.getElementById('controlPanel');
  const mobileHint = document.getElementById('mobileHint');
  const toggleBtn = document.querySelector('.toggle-panel:not(.toggle-panel-mobile)');

  if (isMobileLayout()) {
    // 手機版預設隱藏
    panel.classList.remove('show-mobile');
    setPanelBackdrop(false);
    // 確保不使用桌面版的 hidden class
    panel.classList.remove('hidden');
    // 顯示手機版提示（如果存在）
    if (mobileHint) {
      mobileHint.style.display = 'block';
    }
  } else {
    // 桌面版也預設收起：地圖才是主角，控制面板由使用者自己點開
    panel.classList.add('hidden');
    panel.classList.remove('show-mobile');
    // 面板收起時要看得到開啟按鈕
    if (toggleBtn) {
      toggleBtn.classList.remove('panel-open');
    }
    // 隱藏手機版提示（如果存在）
    if (mobileHint) {
      mobileHint.style.display = 'none';
    }
  }
}

// 監聽視窗大小變化
function handleResize() {
  const mobile = isMobileLayout();
  // 軟鍵盤、網址列與同一版型內旋轉不應重新打開面板並遮住搜尋。
  if (mobile === panelLayoutIsMobile) return;
  closeControlPanel();
  if (window.closeAllDropdowns) window.closeAllDropdowns();
  initializePanelState();
}

// 清除目前繪製的圖形
function clearDrawings() {
  try {
    if (drawnItems) drawnItems.clearLayers();
  } catch (e) {
    console.warn('[Map] clearDrawings 失敗:', e);
  }
}

// 頂部提醒：整合到動態島活動通知，不再使用獨立的 #topNotice DOM
function showTopNotice() {
  try {
    // 移除舊的 #topNotice DOM（若存在）
    const el = document.getElementById('topNotice');
    if (el && el.parentNode) el.parentNode.removeChild(el);

    if (window.IslandActivity) {
      const id = window.IslandActivity.generateId('init');
      window.IslandActivity.start(id, '資料載入中…');
      // 資料載入完成後由 bootstrap.js 呼叫 finish
      window._initActivityId = id;
    }
  } catch (e) {
    console.warn('[Map] top notice 失敗:', e);
  }
}

// ==========================================================
// OSINT 工具浮動工具列（分享目前畫面）
// 視覺與互動比照 notes.js 的 addNotesControlToMap()，掛在地圖右下角
// ==========================================================
function initOsintToolbar(map) {
  if (!map || !window.L) return;

  const buttons = [
    {
      title: '分享目前畫面',
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="18" cy="5" r="3"/>
        <circle cx="6" cy="12" r="3"/>
        <circle cx="18" cy="19" r="3"/>
        <line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/>
        <line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/>
      </svg>`,
      onClick: () => shareCurrentView()
    }
  ];

  const OsintToolbarControl = L.Control.extend({
    options: { position: 'bottomright' },
    onAdd: function () {
      const container = L.DomUtil.create('div', 'leaflet-control osint-toolbar');
      const stack = L.DomUtil.create('div', 'osint-toolbar-stack', container);

      buttons.forEach(btn => {
        const el = L.DomUtil.create('a', 'osint-toolbar-btn', stack);
        el.href = '#';
        el.title = btn.title;
        el.setAttribute('role', 'button');
        el.setAttribute('aria-label', btn.title);
        el.innerHTML = btn.svg;
        L.DomEvent.disableClickPropagation(el);
        L.DomEvent.on(el, 'click', function (e) {
          L.DomEvent.preventDefault(e);
          btn.onClick();
        });
      });

      return container;
    }
  });

  new OsintToolbarControl().addTo(map);
}
