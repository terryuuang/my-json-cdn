/** Installation, offline status and explicit app updates. No framework required. */
(() => {
  let registration;
  let installPrompt;
  let updateRequested = false;
  let dataOffline = false;
  let installedThisSession = false;
  let version = '0.9.2';
  let checking = false;
  let updateReady = false;
  let lastFocus;
  let toastTimer;
  const standalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  const ios = () => /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const byId = id => document.getElementById(id);

  function toast(message) {
    const el = byId('app-feedback');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 4500);
  }

  function workerMessage(type) {
    return new Promise((resolve, reject) => {
      const worker = navigator.serviceWorker?.controller || registration?.active;
      if (!worker) return reject(new Error('App 尚未準備完成'));
      const channel = new MessageChannel();
      const timer = setTimeout(() => { channel.port1.close(); reject(new Error('回應逾時')); }, 5000);
      channel.port1.onmessage = event => {
        clearTimeout(timer);
        channel.port1.close();
        resolve(event.data);
      };
      worker.postMessage({ type }, [channel.port2]);
    });
  }

  function renderInstall() {
    const installed = standalone() || installedThisSession;
    const button = byId('app-install');
    const help = byId('app-install-help');
    button.hidden = installed;
    button.textContent = installPrompt ? '安裝到主畫面' : '如何加入主畫面';
    // 可直接安裝時按鈕會開啟系統確認；否則按鈕用來展開步驟說明
    if (installed || installPrompt) help.hidden = true;
    if (installPrompt) button.removeAttribute('aria-expanded');
    else button.setAttribute('aria-expanded', String(!help.hidden));
    byId('app-mode').textContent = standalone() ? '主畫面 App' : installedThisSession ? '已加入主畫面' : '瀏覽器模式';
    help.textContent = ios()
      ? '開啟瀏覽器的「分享」選單，選擇「加入主畫面」，再點「新增」。若有「作為 Web App 打開」，請保持開啟；找不到選項時可改用 Safari。'
      : '開啟瀏覽器選單，選擇「安裝應用程式」或「加入主畫面」。';
    document.body.classList.toggle('app-standalone', standalone());
  }

  function renderConnection() {
    const offline = !navigator.onLine || dataOffline;
    byId('app-connection').textContent = offline ? '目前離線' : '網路已連線';
    byId('app-connection').classList.toggle('is-offline', offline);
    byId('app-offline').hidden = !offline;
    byId('app-launcher').classList.toggle('is-offline', offline);
  }

  async function refreshStatus() {
    renderConnection();
    if (!navigator.serviceWorker?.controller && !registration?.active) return;
    try {
      const [info, status] = await Promise.all([workerMessage('GET_VERSION'), workerMessage('OFFLINE_STATUS')]);
      version = info.version;
      byId('app-version').textContent = `版本 ${version}`;
      byId('app-cache-state').textContent = status.ready ? '地理資料已儲存' : '尚未儲存地理資料';
      byId('app-cache-date').textContent = status.cachedAt
        ? `儲存於 ${new Date(status.cachedAt).toLocaleString('zh-TW')}；此時間不是來源發布時間。`
        : '連線開啟地圖後會自動儲存；完成後可離線查看點位。';
    } catch (error) {
      console.warn('[PWA] 無法讀取離線狀態', error);
      byId('app-cache-state').textContent = '暫時無法讀取離線狀態';
    }
  }

  function open() {
    const sheet = byId('app-sheet');
    if (sheet.open) return;
    lastFocus = document.activeElement;
    // 面板標頭沿用載入畫面的向量標誌，第一次開啟才複製
    const art = document.querySelector('.app-art');
    if (!art.firstChild) {
      const mark = document.querySelector('.app-loading-mark').cloneNode(true);
      mark.setAttribute('class', 'ape');
      // 檢查通常瞬間完成；讓放大鏡掃完一圈再停，不會閃一下就沒了
      mark.addEventListener('animationiteration', event => {
        if (event.animationName === 'ape-scan' && !checking) mark.classList.remove('is-scanning');
      });
      art.append(mark);
    }
    // 先讓面板出現，狀態隨後補上：按下按鈕的反應不等任何查詢
    // 手機版是導覽列的一個分頁：導覽列要保持可按，不用會鎖住整頁的 modal
    if (window.MobileUI?.isActive()) sheet.show();
    else sheet.showModal();
    document.querySelector('.app-sheet-body').scrollTop = 0;
    byId('app-close').focus();
    sheet.appendChild(byId('app-feedback'));
    requestAnimationFrame(() => setTimeout(() => {
      renderLatestChange();
      refreshStatus();
      if (registration) showUpdate();
    }, 0));
  }

  function renderLatestChange() {
    if (typeof CHANGELOG === 'undefined' || !CHANGELOG.length) return;
    byId('app-changelog-latest').textContent = `${CHANGELOG[0].date}：${CHANGELOG[0].description}`;
  }

  // 歷次更新有數十筆，展開時才建立
  function renderHistory() {
    const body = byId('app-changelog-body');
    if (body.childElementCount || typeof CHANGELOG === 'undefined') return;
    body.replaceChildren(...CHANGELOG.slice(1).map(item => {
      const entry = document.createElement('div');
      entry.className = 'app-changelog-entry';
      const date = document.createElement('time');
      date.textContent = item.date;
      const text = document.createElement('p');
      text.textContent = item.description;
      entry.append(date, text);
      return entry;
    }));
  }

  function showInstallHelp(visible) {
    byId('app-install-help').hidden = !visible;
    renderInstall();
    if (visible) byId('app-install-help').focus();
  }

  async function install() {
    if (!installPrompt) {
      open();
      if (!byId('app-install').hidden) showInstallHelp(true);
      return;
    }
    const prompt = installPrompt;
    installPrompt = null;
    try {
      await prompt.prompt();
      const choice = await prompt.userChoice;
      if (choice.outcome === 'accepted') toast('已送出安裝要求');
    } catch (_) { toast('請使用瀏覽器選單加入主畫面'); }
    renderInstall();
  }

  // 檢查更新列只由這裡決定文字，避免檢查途中被其他事件蓋掉「正在檢查」
  function renderCheck(status) {
    const button = byId('app-check');
    button.setAttribute('aria-busy', String(checking));
    const mark = document.querySelector('.app-art .ape');
    if (checking) mark?.classList.add('is-scanning');
    mark?.classList.toggle('is-nodding', updateReady);
    byId('app-check-label').textContent = checking ? '正在檢查更新…' : updateReady ? '有新版本可用' : '檢查更新';
    if (checking) byId('app-check-status').textContent = '';
    else if (updateReady) byId('app-check-status').textContent = '前往更新';
    else if (status !== undefined) byId('app-check-status').textContent = status;
  }

  async function showUpdate() {
    registration = await navigator.serviceWorker.getRegistration();
    const wasReady = updateReady;
    updateReady = !!navigator.serviceWorker.controller &&
      registration?.waiting?.state === 'installed' &&
      registration.waiting !== navigator.serviceWorker.controller;
    byId('app-update').hidden = !updateReady;
    byId('app-launcher').classList.toggle('has-update', updateReady);
    byId('app-launcher').setAttribute('aria-label', updateReady ? 'App：有新版本可用' : 'App 安裝、更新與離線設定');
    renderCheck(wasReady && !updateReady ? '' : undefined);
  }

  async function checkUpdate() {
    if (checking) return;
    if (updateReady && byId('app-sheet').open) {
      document.querySelector('.app-sheet-body').scrollTop = 0;
      byId('app-apply-update').focus();
      return;
    }
    if (!('serviceWorker' in navigator) || !window.isSecureContext) { renderCheck('此環境不支援'); return; }
    if (!navigator.onLine) { renderCheck('請連線後再試'); return; }
    if (!registration) { renderCheck('準備中，請稍候'); return; }
    checking = true;
    renderCheck();
    let status;
    try {
      await registration.update();
      await showUpdate();
      status = registration.installing ? '正在下載新版本' : '已是最新版本';
    } catch (_) { status = '暫時無法檢查'; }
    checking = false;
    renderCheck(status);
  }

  async function applyUpdate() {
    const button = byId('app-apply-update');
    const label = button.textContent;
    const reset = () => { button.disabled = false; button.textContent = label; };
    button.disabled = true;
    button.textContent = '正在更新…';
    registration = await navigator.serviceWorker.getRegistration();
    const worker = registration?.waiting;
    if (!worker || worker.state !== 'installed') { reset(); showUpdate(); return; }
    // Only the requesting tab reloads, and only after the controller changes.
    if (typeof window.buildShareUrl === 'function') {
      history.replaceState(history.state, '', window.buildShareUrl());
    }
    updateRequested = true;
    worker.postMessage({ type: 'SKIP_WAITING' });
    setTimeout(() => {
      if (!updateRequested) return;
      reset();
      toast('更新尚未完成，請再試一次');
    }, 10000);
  }

  async function clearData() {
    const button = byId('app-clear');
    const label = button.textContent;
    button.disabled = true;
    button.textContent = '正在清除…';
    try {
      await workerMessage('CLEAR_CACHE');
      await refreshStatus();
      toast('已清除下載資料，個人筆記仍保留');
    } catch (_) { toast('暫時無法清除下載資料'); }
    button.disabled = false;
    button.textContent = label;
  }

  // 首次造訪沒有快取可用，預載整套離線檔會與地圖資料搶頻寬，等地圖就緒再開始。
  // 已安裝過的裝置立即註冊，更新檢查時機不變。
  function whenMapReady() {
    if (!navigator.serviceWorker || navigator.serviceWorker.controller) return Promise.resolve();
    return new Promise(resolve => {
      window.addEventListener('atlas-ready', resolve, { once: true });
      setTimeout(resolve, 15000);
    });
  }

  async function register() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) {
      byId('app-cache-state').textContent = '此環境不支援離線儲存';
      return;
    }
    navigator.serviceWorker.addEventListener('message', event => {
      if (event.data?.type === 'DATA_CONNECTION') {
        dataOffline = !event.data.online;
        renderConnection();
      }
    });
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (updateRequested) {
        updateRequested = false;
        window.location.reload();
      } else {
        showUpdate();
        refreshStatus();
      }
    });
    try {
      registration = await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
      showUpdate();
      const watched = new WeakSet();
      const watch = worker => {
        if (!worker || watched.has(worker)) return;
        watched.add(worker);
        worker.addEventListener('statechange', () => {
          if (worker.state === 'installed') {
            setTimeout(() => showUpdate(), 0);
            if (navigator.serviceWorker.controller) toast('新版本已準備好，可在 App 面板更新');
          } else if (worker.state === 'redundant' && !registration.active) {
            byId('app-cache-state').textContent = '離線準備未完成，請連線後重試';
          }
        });
      };
      registration.addEventListener('updatefound', event => watch(event.target.installing));
      watch(registration.installing);
      navigator.serviceWorker.ready.then(() => refreshStatus());
      let lastCheck = Date.now();
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        refreshStatus();
        if (navigator.onLine && Date.now() - lastCheck > 30 * 60 * 1000) {
          lastCheck = Date.now();
          registration.update().catch(() => {});
        }
      });
    } catch (_) {
      byId('app-cache-state').textContent = '離線準備未完成，請連線後重試';
    }
  }

  function init() {
    byId('app-launcher').addEventListener('click', open);
    byId('app-close').addEventListener('click', () => byId('app-sheet').close());
    byId('app-sheet').addEventListener('click', event => {
      if (event.target !== byId('app-sheet')) return;
      const rect = event.target.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right ||
          event.clientY < rect.top || event.clientY > rect.bottom) event.target.close();
    });
    byId('app-sheet').addEventListener('close', () => {
      document.body.appendChild(byId('app-feedback'));
      lastFocus?.focus({ preventScroll: true });
    });
    // 展開後把整段帶進視線內：summary 常常剛好停在面板底部，
    // 不捲動的話使用者看不到剛長出來的清單。
    document.querySelector('.app-changelog-history')?.addEventListener('toggle', event => {
      if (!event.target.open) return;
      renderHistory();
      event.target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    byId('app-install').addEventListener('click', () => {
      if (!installPrompt && !byId('app-install-help').hidden) showInstallHelp(false);
      else install();
    });
    byId('app-check').addEventListener('click', checkUpdate);
    byId('app-apply-update').addEventListener('click', applyUpdate);
    byId('app-share').addEventListener('click', async () => {
      // 動態島提示會被面板蓋住，複製結果另外顯示在面板內
      const copied = await window.shareCurrentView();
      if (typeof copied === 'boolean') toast(copied ? '網址已複製' : '複製網址失敗');
    });
    byId('app-clear').addEventListener('click', clearData);
    window.addEventListener('online', () => { dataOffline = false; refreshStatus(); });
    window.addEventListener('offline', refreshStatus);
    window.addEventListener('appinstalled', () => {
      installPrompt = null;
      installedThisSession = true;
      renderInstall();
      toast('已加入主畫面，可從 App 圖示開啟');
    });
    matchMedia('(display-mode: standalone)').addEventListener('change', renderInstall);
    renderInstall();
    renderConnection();
    whenMapReady().then(register);
  }

  // Capture early; no automatic modal interrupts map use.
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    installPrompt = event;
    if (byId('app-install')) renderInstall();
  });
  document.addEventListener('DOMContentLoaded', init);
  window.PWA = {
    open, install, checkUpdate, getVersion: () => version, showToast: toast,
    clearCache: () => workerMessage('CLEAR_CACHE').then(result => result.success)
  };
})();
