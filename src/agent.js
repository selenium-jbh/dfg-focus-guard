/* =========================================================================
 * DFG Agent  ·  ISOLATED world  ·  document_start
 * 读扩展存储，判断当前站点是否启用，把配置下发给 MAIN world 的 hook.js。
 * ========================================================================= */
(function () {
  'use strict';

  var DEFAULT_CFG = {
    visibility: true,
    focusEvents: true,
    fullscreen: true,
    fakeFullscreen: true,
    mouse: true,
    devtools: true,
    leaveGuard: true,
    clipboard: true,
    shortcut: true,
    hotkeys: true,
    blockEscape: false,
    workerTimers: false,
    rafGuard: true,
    hud: false
  };

  // 默认不启用任何站点：在弹窗里对目标站点点开开关即可，选择会存进 chrome.storage。
  // 想改默认值，就在这里加一条，例如： { 'example.com': true }
  var DEFAULT_SITES = {};

  var lastSent = '';

  function hostKey() {
    try { return String(location.host || '').toLowerCase(); } catch (e) { return ''; }
  }

  function mergeCfg(stored) {
    var out = {};
    var k;
    for (k in DEFAULT_CFG) { out[k] = DEFAULT_CFG[k]; }
    if (stored && typeof stored === 'object') {
      for (k in DEFAULT_CFG) {
        if (Object.prototype.hasOwnProperty.call(stored, k)) { out[k] = !!stored[k]; }
      }
    }
    return out;
  }

  function dispatch(armed, cfg) {
    var key = JSON.stringify([armed, cfg]);
    if (key === lastSent) { return; }
    lastSent = key;
    try {
      document.dispatchEvent(new CustomEvent('dfg:config', { detail: { armed: armed, cfg: cfg } }));
    } catch (e) {}
    try {
      var el = document.documentElement;
      if (el) { el.setAttribute('data-dfg', armed ? 'on' : 'off'); }
    } catch (e) {}
  }

  function apply(store) {
    store = store || {};
    var global = store.global !== false;
    var sites = store.sites || {};
    var host = hostKey();
    var enabledSite = Object.prototype.hasOwnProperty.call(sites, host)
      ? !!sites[host]
      : !!DEFAULT_SITES[host];

    var isFile = false;
    try { isFile = location.protocol === 'file:'; } catch (e) {}

    var armed = !!global && (enabledSite || (isFile && store.fileAuto !== false));
    dispatch(armed, mergeCfg(store.cfg));

    // 把判断写进本页的 sessionStorage：下次刷新时 hook.js 能在 document_start
    // 同步读到它，从而在页面任何脚本之前就完成武装（消除几毫秒的竞争窗口）。
    try { sessionStorage.setItem('__dfh', armed ? 'on' : 'off'); } catch (e) {}
  }

  function load() {
    try {
      chrome.storage.local.get(null, function (store) {
        if (chrome.runtime && chrome.runtime.lastError) { apply({}); return; }
        apply(store || {});
      });
    } catch (e) {
      apply({});
    }
  }

  load();

  try {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area === 'local') { load(); }
    });
  } catch (e) {}

  try {
    chrome.runtime.onMessage.addListener(function (msg, sender, reply) {
      if (!msg || msg.type !== 'dfg:refresh') { return; }
      lastSent = '';
      load();
      try { reply({ ok: true, host: hostKey() }); } catch (e) {}
    });
  } catch (e) {}

  // 页面脚本即使把 DOM 拆了也不会影响上面的监听；SPA 路由变化时补一次
  try {
    window.addEventListener('popstate', load);
    window.addEventListener('hashchange', load);
    // hook 在 document_start 会 ping 一次：如果它比 agent 晚就绪，这里补发配置
    document.addEventListener('dfg:ping', function () { lastSent = ''; load(); }, true);
  } catch (e) {}
})();
