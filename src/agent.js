/* =========================================================================
 * DFG Agent · ISOLATED world · document_start
 *
 * 职责：读扩展存储 → 算出“本站是否启用 + 各模块开关” → 用两种方式交给 MAIN world 的 hook：
 *   1. 同步通道：写进本页 sessionStorage 的一个存储项（hook 在 document_start 同步读取），
 *      这样从第二次加载起是零时差武装，页面第一个字节执行时就已接管；
 *   2. 异步通道：CustomEvent 推送（配置改动、首次加载时用）。
 *
 * 事件名不再是固定字符串：首次加载用静态名，之后用每次安装随机生成的 token，
 * 页面即使读了源码也猜不到稳态通道名（降低“监听扩展事件”的探测面）。
 * ========================================================================= */
(function () {
  'use strict';

  // 顺序必须与 src/hook.js 的 KEYS 完全一致（tools/config-sync.js 校验）
  var KEYS = [
    'visibility', 'focusEvents', 'fullscreen', 'fakeFullscreen',
    'mouse', 'devtools', 'leaveGuard', 'clipboard',
    'shortcut', 'hotkeys', 'blockEscape', 'workerTimers',
    'rafGuard', 'hud', 'pointerLock', 'exposeApi'
  ];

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
    workerTimers: true,
    rafGuard: true,
    hud: false,
    pointerLock: true,
    exposeApi: false
  };

  // 默认不启用任何站点
  var DEFAULT_SITES = {};

  var MARKER_RE = /^[01][01]{16}\|[0-9a-f]{8,16}$/;
  var LEGACY_KEYS = ['__dfh', '__vs'];
  var lastSent = '';

  function hostKey() {
    try { return String(location.host || '').toLowerCase(); } catch (e) { return ''; }
  }

  function mergeCfg(stored) {
    var out = {}, k;
    for (k in DEFAULT_CFG) { out[k] = DEFAULT_CFG[k]; }
    if (stored && typeof stored === 'object') {
      for (k in DEFAULT_CFG) {
        if (Object.prototype.hasOwnProperty.call(stored, k)) { out[k] = !!stored[k]; }
      }
    }
    return out;
  }

  function bits(cfg) {
    var s = '';
    for (var i = 0; i < KEYS.length; i++) { s += cfg[KEYS[i]] ? '1' : '0'; }
    return s;
  }

  function randomToken() {
    var s = '';
    try {
      var buf = new Uint8Array(6);
      crypto.getRandomValues(buf);
      for (var i = 0; i < buf.length; i++) { s += ('0' + buf[i].toString(16)).slice(-2); }
    } catch (e) {
      for (var j = 0; j < 12; j++) { s += '0123456789abcdef'.charAt(Math.floor(Math.random() * 16)); }
    }
    return s;
  }

  function tokenFrom(store) {
    var t = store && store.token;
    if (typeof t === 'string' && /^[0-9a-f]{8,16}$/.test(t)) { return t; }
    t = randomToken();
    try { chrome.storage.local.set({ token: t }); } catch (e) {}
    return t;
  }

  // 存储项名字每次安装随机，页面无法用固定 key 名去扫描
  function keyFrom(store) {
    var k = store && store.mkey;
    if (typeof k === 'string' && /^k[0-9a-f]{8}$/.test(k)) { return k; }
    k = 'k' + randomToken().slice(0, 8);
    try { chrome.storage.local.set({ mkey: k }); } catch (e) {}
    return k;
  }

  function readMarker(key) {
    try { return key ? sessionStorage.getItem(key) : null; } catch (e) { return null; }
  }

  function writeMarker(key, v) {
    try { sessionStorage.setItem(key, v); } catch (e) {}
  }

  // 清掉历史版本 / 旧名字留下的标记，避免 hook 扫到一条过期的“开”
  function cleanupMarkers(key) {
    try {
      var doomed = [];
      for (var i = 0; i < sessionStorage.length; i++) {
        var k = sessionStorage.key(i);
        if (!k || k === key) { continue; }
        if (LEGACY_KEYS.indexOf(k) >= 0 || MARKER_RE.test(String(sessionStorage.getItem(k) || ''))) {
          doomed.push(k);
        }
      }
      for (var j = 0; j < doomed.length; j++) { sessionStorage.removeItem(doomed[j]); }
    } catch (e) {}
  }

  function findMarkerKey() {
    try {
      for (var i = 0; i < sessionStorage.length; i++) {
        var k = sessionStorage.key(i);
        if (k && MARKER_RE.test(String(sessionStorage.getItem(k) || ''))) { return k; }
      }
    } catch (e) {}
    return null;
  }

  function dispatchPacked(packed, token, known) {
    try {
      /* Firefox：content script 里的对象属于扩展 compartment，页面（MAIN world）
         读 ev.detail.s 会抛 “Permission denied to access property”。cloneInto 把
         detail 克隆进页面 realm；Chrome 没有这个函数，照原样传对象。 */
      var detail = { s: packed };
      try {
        if (typeof cloneInto === 'function') { detail = cloneInto(detail, document.defaultView); }
      } catch (e0) {}
      var ev = new CustomEvent(known && token ? ('dv:' + token + ':s') : 'dv:s', {
        detail: detail
      });
      document.dispatchEvent(ev);
      // 首次加载：hook 还不知道 token，两个通道都发一次
      if (!known && token) {
        document.dispatchEvent(new CustomEvent('dv:' + token + ':s', { detail: detail }));
      }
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
    var cfg = mergeCfg(store.cfg);
    var token = tokenFrom(store);
    var mkey = keyFrom(store);
    var prev = readMarker(mkey);
    var known = typeof prev === 'string' && prev.split('|')[1] === token;

    var packed = (armed ? '1' : '0') + bits(cfg) + '|' + token;

    cleanupMarkers(mkey);
    // 未启用且本来就没有痕迹时，什么都不写（不给页面留任何标记）
    if (armed) {
      writeMarker(mkey, packed);
    } else if (prev !== null) {
      writeMarker(mkey, packed);
    }

    var key = packed;
    if (key === lastSent) { return; }
    lastSent = key;

    // 已启用：写入同步标记（下次加载零时差）；未启用：把旧标记改成“关”
    dispatchPacked(packed, token, known);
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
      if (!msg) { return; }
      if (msg.type === 'dfg:refresh') {
        lastSent = '';
        load();
        try { reply({ ok: true, host: hostKey() }); } catch (e) {}
        return;
      }
      if (msg.type === 'dfg:status') {
        var mk = findMarkerKey();
        var prev = readMarker(mk);
        try {
          reply({
            ok: true,
            host: hostKey(),
            armed: !!(prev && prev.charAt(0) === '1'),
            marker: prev ? prev.length : 0
          });
        } catch (e) {}
      }
    });
  } catch (e) {}

  // SPA 路由变化时补一次；hook 在 document_start ping 时也补一次
  try {
    window.addEventListener('popstate', load);
    window.addEventListener('hashchange', load);
    document.addEventListener('dv:ping', function () { lastSent = ''; load(); }, true);
    try {
      var t = readMarker(findMarkerKey());
      var tok = t && t.split('|')[1];
      if (tok && /^[0-9a-f]{8,16}$/.test(tok)) {
        document.addEventListener('dv:' + tok + ':p', function () { lastSent = ''; load(); }, true);
      }
    } catch (e) {}
  } catch (e) {}
})();
