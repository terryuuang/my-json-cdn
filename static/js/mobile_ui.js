// ==========================================================
// mobile_ui.js - 手機版操作殼層（寬度 768px 以下）
//   底部導覽列、可下拉關閉的面板、點位資訊卡、繪圖工具收合
// 各面板的內容與開關仍由原模組負責（panel_ui / osint_data / notes / pwa），
// 這裡只從 DOM 狀態推導「現在開著哪一個」，不另外保存一份狀態。
// ==========================================================
window.MobileUI = (() => {
  const mq = window.matchMedia('(max-width: 768px)');
  const isActive = () => mq.matches;
  const byId = id => document.getElementById(id);

  // ---------- 面板 ----------
  let intelSheet;
  const SURFACES = {
    layers: {
      isOpen: () => byId('controlPanel').classList.contains('show-mobile'),
      open: () => togglePanel(),
      close: () => closePanel()
    },
    intel: {
      isOpen: () => !!intelSheet && !intelSheet.hidden,
      open: () => { buildIntelSheet().hidden = false; },
      close: () => { intelSheet.hidden = true; }
    },
    // 情報內容面板：與「情報」分頁共用同一個選中狀態
    intelData: {
      tab: 'intel',
      isOpen: () => { const el = document.querySelector('.osint-data-panel'); return !!el && !el.hidden; },
      close: () => window.OsintData.close()
    },
    notes: {
      isOpen: () => !!byId('notes-list-dialog'),
      open: () => showNotesListDialog(),
      close: () => closeNotesListDialog()
    },
    app: {
      isOpen: () => byId('app-sheet').open,
      open: () => window.PWA.open(),
      close: () => byId('app-sheet').close()
    }
  };
  // 壓暗地圖的面板；情報內容要對照地圖看，不壓暗
  const DIMMING = ['layers', 'intel', 'notes', 'app'];

  let current = null;
  let closeWatcher = null;

  function closeAll(except) {
    Object.entries(SURFACES).forEach(([name, surface]) => {
      if (name !== except && surface.isOpen()) surface.close();
    });
  }

  // 面板可能由遮罩、地圖點擊、Escape、搜尋結果等任何途徑開關，一律從這裡對齊畫面
  function sync() {
    if (!isActive()) return;
    const opened = Object.keys(SURFACES).filter(name => SURFACES[name].isOpen());
    const next = opened.find(name => name !== current) || opened[0] || null;
    current = next;
    if (opened.length > 1) closeAll(next);
    const tab = next ? SURFACES[next].tab || next : 'map';
    document.querySelectorAll('#mobile-tabs [data-tab]').forEach(button => {
      const selected = button.dataset.tab === tab;
      button.classList.toggle('is-selected', selected);
      if (selected) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
    setPanelBackdrop(DIMMING.includes(next));
    watchBackGesture(!!next);
  }

  // Android 返回手勢／返回鍵：先關面板，而不是直接離開 App
  function watchBackGesture(open) {
    if (!('CloseWatcher' in window)) return;
    if (open && !closeWatcher) {
      try {
        closeWatcher = new CloseWatcher();
        closeWatcher.onclose = () => { closeWatcher = null; closeAll(); };
      } catch (_) { closeWatcher = null; }
    } else if (!open && closeWatcher) {
      closeWatcher.destroy();
      closeWatcher = null;
    }
  }

  function selectTab(tab) {
    window.map?.closePopup();
    collapseSearchIsland();
    // 再按一次目前分頁：情報內容回到情報清單，其餘收起面板
    if (tab === 'map' || (SURFACES[tab].isOpen())) { closeAll(); return; }
    closeAll();
    SURFACES[tab].open();
  }

  // ---------- 情報清單 ----------
  const INTEL_ICONS = { mnd: 'bi-airplane', sheet: 'bi-table', marine: 'bi-water' };

  function buildIntelSheet() {
    if (intelSheet) return intelSheet;
    intelSheet = document.createElement('section');
    intelSheet.className = 'mobile-sheet';
    intelSheet.hidden = true;
    intelSheet.setAttribute('aria-labelledby', 'intel-sheet-title');
    intelSheet.innerHTML = '<header class="mobile-sheet-header"><h2 id="intel-sheet-title">公開情報</h2></header><div class="mobile-list"></div>';
    intelSheet.querySelector('.mobile-list').append(...OSINT_RESOURCES.map(resource => {
      const [name, summary] = resource.displayName.split(' · ');
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'mobile-row';
      row.dataset.osint = resource.osint;
      row.innerHTML = `<i class="bi ${INTEL_ICONS[resource.osint] || 'bi-file-text'}" aria-hidden="true"></i><span><strong></strong><small></small></span><i class="bi bi-chevron-right" aria-hidden="true"></i>`;
      row.querySelector('strong').textContent = name;
      row.querySelector('small').textContent = summary;
      row.addEventListener('click', () => window.OsintData.open(resource.osint));
      return row;
    }));
    document.body.appendChild(intelSheet);
    observer.observe(intelSheet, { attributes: true, attributeFilter: ['hidden'] });
    return intelSheet;
  }

  // ---------- 下拉關閉 ----------
  // 只從標題列開始拖，內容區保留原生捲動；過程只動 transform，不重算版面
  const DRAG_HANDLES = [
    ['.control-panel .control-title', '.control-panel', () => closePanel()],
    ['.mobile-sheet-header', '.mobile-sheet', () => SURFACES.intel.close()],
    ['.osint-data-header', '.osint-data-panel', () => window.OsintData.close()],
    ['#notes-list-dialog .note-dialog-header', '.note-dialog', () => closeNotesListDialog()],
    ['.app-header', '.app-sheet', () => SURFACES.app.close()],
    ['.mobile-card-grabber', '.leaflet-popup', () => window.map.closePopup()]
  ];
  const DISMISS_DISTANCE = 90;
  const DISMISS_SPEED = 0.5; // px/ms

  function shouldDismiss(distance, speed) {
    return distance > DISMISS_DISTANCE || (distance > 24 && speed > DISMISS_SPEED);
  }

  function setupDrag() {
    document.addEventListener('pointerdown', event => {
      if (!isActive() || !event.isPrimary || event.target.closest('button, a, input')) return;
      const match = DRAG_HANDLES.find(([handle]) => event.target.closest(handle));
      if (!match) return;
      const sheet = event.target.closest(match[1]);
      const startY = event.clientY;
      let lastY = startY;
      let lastTime = event.timeStamp;
      let speed = 0;
      let offset = 0;
      sheet.classList.add('is-dragging');

      const move = e => {
        if (e.pointerId !== event.pointerId) return;
        const elapsed = e.timeStamp - lastTime;
        if (elapsed > 0) speed = (e.clientY - lastY) / elapsed;
        lastY = e.clientY;
        lastTime = e.timeStamp;
        offset = Math.max(0, e.clientY - startY);
        sheet.style.setProperty('--drag', `${offset}px`);
      };
      const end = e => {
        if (e.pointerId !== event.pointerId) return;
        ['pointermove', 'pointerup', 'pointercancel'].forEach(type => window.removeEventListener(type, type === 'pointermove' ? move : end));
        const dismiss = e.type === 'pointerup' && shouldDismiss(offset, speed);
        sheet.classList.remove('is-dragging');
        if (!dismiss) { sheet.style.removeProperty('--drag'); return; }
        // 從放手的位置滑出畫面後才真正關閉
        sheet.style.setProperty('--drag', '100dvh');
        setTimeout(() => {
          match[2]();
          // 資訊卡關閉時還有淡出，等它離開畫面再歸位
          setTimeout(() => sheet.style.removeProperty('--drag'), 250);
        }, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 200);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', end);
      window.addEventListener('pointercancel', end);
    });
  }

  // ---------- 點位資訊卡 ----------
  // 手機上的 popup 改放在不隨地圖平移的底部面板；所有 popup（點位、圖形、設施、AIS、筆記…）
  // 都經過 L.Popup#onAdd，因此在開啟當下決定一次即可，桌面版維持原選項。
  const CARD_OPTIONS = { pane: 'cardPane', autoPan: false, autoClose: true };

  function resolvePopupOptions(baseOptions, card) {
    return card ? { ...CARD_OPTIONS } : { ...baseOptions };
  }

  function setupPopupCards() {
    const { onAdd } = L.Popup.prototype;
    L.Popup.include({
      onAdd(targetMap) {
        if (!this._baseOptions) {
          const { pane, autoPan, autoClose } = this.options;
          this._baseOptions = { pane, autoPan, autoClose };
        }
        const card = isActive();
        Object.assign(this.options, resolvePopupOptions(this._baseOptions, card));
        if (card && !targetMap.getPane('cardPane')) targetMap.createPane('cardPane', targetMap.getContainer());
        onAdd.call(this, targetMap);
        if (card && !this._container.querySelector('.mobile-card-grabber')) {
          const grabber = document.createElement('div');
          grabber.className = 'mobile-card-grabber';
          this._container.prepend(grabber);
        }
      }
    });
  }

  // 把點位移到資訊卡與搜尋列之間；內容晚到而變高時再對一次，使用者自己拖動地圖後就不再干涉
  function keepAnchorVisible({ popup }) {
    if (!isActive()) return;
    const map = window.map;
    const place = () => {
      if (!popup.isOpen()) return;
      const card = popup.getElement().getBoundingClientRect();
      const mapHeight = map.getSize().y;
      map.panInside(popup.getLatLng(), {
        paddingTopLeft: [32, 88],
        paddingBottomRight: [32, Math.min(mapHeight - 140, mapHeight - card.top + 28)]
      });
    };
    const resize = new ResizeObserver(() => {
      if (map._animatingZoom || map._flyToFrame) map.once('moveend', place);
      else place();
    });
    resize.observe(popup.getElement());
    const stop = () => resize.disconnect();
    map.once('dragstart', stop);
    map.once('popupclose', () => { stop(); map.off('dragstart', stop); });
  }

  // ---------- 繪圖工具 ----------
  function setupDrawToggle() {
    const map = window.map;
    const DrawToggle = L.Control.extend({
      options: { position: 'bottomleft' },
      onAdd() {
        const button = L.DomUtil.create('button', 'leaflet-control mobile-fab mobile-draw-toggle');
        button.type = 'button';
        L.DomEvent.disableClickPropagation(button);
        button.addEventListener('click', () => setOpen(!open));
        this._button = button;
        return button;
      }
    });
    let open = false;
    let busy = false; // 繪製中，「完成／取消」就在工具列裡，不能收起
    const control = new DrawToggle().addTo(map);
    const setOpen = value => {
      open = value || busy;
      map.getContainer().classList.toggle('draw-open', open);
      control._button.setAttribute('aria-expanded', String(open));
      control._button.setAttribute('aria-label', open ? '收起繪圖工具' : '繪圖工具');
      control._button.innerHTML = `<i class="bi ${open ? 'bi-x-lg' : 'bi-pencil'}" aria-hidden="true"></i>`;
    };
    setOpen(false);
    map.on('draw:drawstart draw:editstart draw:deletestart', () => { busy = true; setOpen(true); });
    map.on('draw:drawstop draw:editstop draw:deletestop', () => { busy = false; });
  }

  // ---------- 啟動 ----------
  const observer = new MutationObserver(records => {
    // 情報內容面板第一次使用才建立，出現後納入觀察
    records.forEach(({ addedNodes }) => addedNodes.forEach(node => {
      if (node.classList?.contains('osint-data-panel')) observer.observe(node, { attributes: true, attributeFilter: ['hidden'] });
    }));
    sync();
  });

  function init() {
    document.querySelectorAll('#mobile-tabs [data-tab]').forEach(button => {
      if (button.dataset.tab === 'app') return; // App 按鈕由 pwa.js 處理開啟
      button.addEventListener('click', () => selectTab(button.dataset.tab));
    });
    // 捕捉階段：先收起其他面板；已開啟時改為關閉
    byId('app-launcher').addEventListener('click', event => {
      if (!isActive()) return;
      event.stopImmediatePropagation();
      selectTab('app');
    }, true);
    byId('panelBackdrop').addEventListener('click', () => closeAll());
    byId('searchIslandTrigger').addEventListener('click', () => { if (isActive()) closeAll(); });
    document.addEventListener('click', event => {
      if (isActive() && event.target.id === 'notes-list-dialog') closeNotesListDialog();
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && isActive() && current) closeAll();
    });
    observer.observe(byId('controlPanel'), { attributes: true, attributeFilter: ['class'] });
    observer.observe(byId('app-sheet'), { attributes: true, attributeFilter: ['open'] });
    observer.observe(document.body, { childList: true });
    setupDrag();
    sync();

    // 版型切換時資訊卡與一般 popup 的定位方式不同，直接關閉重來
    mq.addEventListener('change', () => {
      window.map?.closePopup();
      if (intelSheet) intelSheet.hidden = true;
      if (byId('app-sheet').open) byId('app-sheet').close();
      if (mq.matches) sync();
      else { current = null; watchBackGesture(false); }
    });
  }

  // 地圖建立後、任何 popup 開啟前呼叫（bootstrap.js）
  function attachMap(map) {
    setupPopupCards();
    map.on('popupopen', event => {
      if (!isActive()) return;
      closeAll();
      collapseSearchIsland();
      keepAnchorVisible(event);
    });
  }

  document.addEventListener('DOMContentLoaded', init);
  return { isActive, attachMap, setupDrawToggle, shouldDismiss, resolvePopupOptions };
})();
