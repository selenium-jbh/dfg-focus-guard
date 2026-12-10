/* =========================================================================
 * DFG Agent · ISOLATED world · document_start
 *
 * 职责：读扩展存储 → 算出“本站是否启用 + 各模块开关” → 写成同源 localStorage 里的
 * 一条 marker，供 MAIN world 的 hook 在 document_start 同步读取。
 *
 * 为什么用 localStorage：sessionStorage 只在一个标签页内有效，新标签页第一次加载时
 * hook 看不到 marker；localStorage 同源标签共享，新标签页也能零时差武装。
 *
 * 页面可见性：agent 不再把配置广播到 document。只有“本页已经有一条 marker”（站点
 * 曾经/正在启用）时，配置变化才用 dv:s 事件做当前页热更新；未启用站点不写 marker、
 * 不发事件，页面看不到任何扩展动作。
 * ========================================================================= */
(function () {
  'use strict';

  // 顺序必须与 src/hook.js 的 KEYS 完全一致（tools/config-sync.js 校验）
  var KEYS = [
    'visibility', 'focusEvents', 'fullscreen', 'fakeFullscreen',
    'mouse', 'devtools', 'leaveGuard', 'clipboard',
    'shortcut', 'hotkeys', 'blockEscape', 'workerTimers',
    'rafGuard', 'hud', 'pointerLock', 'exposeApi',
    'fsEvent'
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
    exposeApi: false,
    fsEvent: true
  };

  // 默认不启用任何站点
  var DEFAULT_SITES = {};

  /* 新格式：1 位武装 + 16 位模块，共 17 字符；
     旧版格式带 “|<token>” 后缀，仍兼容读取（token 不再使用）。 */
  var MARKER_RE = /^[01][01]{16}(\|[0-9a-f]{8,16})?$/;
  /* v2：值不再是可读位串，而是 'dg' + hex(字节 XOR 固定表)，
     字节 = [版本, 武装位, 模块高位, 模块低位, 校验]。与 hook 侧保持一致。 */
  var MARKER_V = 3;
  var MARKER_XOR = [0x6d, 0x1f, 0x93, 0x2a, 0xa7];
  var MARKER_MAGIC = 'dg';
  var MARKER_V2_RE = /^dg(?:[0-9a-f]{10}|[0-9a-f]{12})$/;

  function markSum(b, n) {
    var s = 0;
    for (var i = 0; i < n; i++) { s = (s * 31 + b[i]) & 0xff; }
    return s;
  }

  function decodeArmed(v) {
    if (typeof v !== 'string' || !v) { return null; }
    if (MARKER_RE.test(v)) { return v.charAt(0) === '1'; }
    var low = v.toLowerCase();
    if (!MARKER_V2_RE.test(low)) { return null; }
    var hex = low.substring(2), b = [];
    for (var i = 0; i < hex.length; i += 2) {
      b.push(parseInt(hex.substring(i, i + 2), 16) ^ MARKER_XOR[(i / 2) % MARKER_XOR.length]);
    }
    var ver = b[0];
    var groups = ver === 2 ? 2 : (ver === 3 ? 3 : 0);
    if (!groups || b.length !== groups + 3) { return null; }
    if (markSum(b, b.length - 1) !== b[b.length - 1]) { return null; }
    return b[1] === 1;
  }

  function packMarker(cfg, armed) {
    var groups = [0, 0, 0];
    for (var i = 0; i < KEYS.length; i++) {
      if (!cfg[KEYS[i]]) { continue; }
      groups[i >> 3] |= (1 << (i & 7));
    }
    var b = [MARKER_V, armed ? 1 : 0, groups[0] & 0xff, groups[1] & 0xff, groups[2] & 0xff];
    b.push(markSum(b, b.length));
    var out = MARKER_MAGIC;
    for (var k = 0; k < b.length; k++) {
      var x = (b[k] ^ MARKER_XOR[k % MARKER_XOR.length]) & 0xff;
      out += ('0' + x.toString(16)).slice(-2);
    }
    return out;
  }
  var LEGACY_KEYS = ['__dfh', '__vs'];
  /* 本 frame 启动时 hook 实际读到的 marker（决定 hook 是否武装、配置是什么）。
     之后的 dv:s 只在“hook 启动时确实武装了、且配置真的变了”时发送，
     这样正常加载不会向页面广播配置。 */
  function markerHead(v) {
    return (typeof v === 'string') ? v.split('|')[0] : null;
  }

  function scanBootMarker() {
    var names = ['local', 'session'];
    for (var n = 0; n < names.length; n++) {
      var s = storage(names[n]);
      if (!s) { continue; }
      try {
        for (var i = 0, len = s.length; i < len; i++) {
          var k = s.key(i);
          var v = k ? s.getItem(k) : null;
          if (typeof v === 'string' && (MARKER_RE.test(v) || MARKER_V2_RE.test(v.toLowerCase()))) { return v; }
        }
      } catch (e) {}
    }
    return null;
  }

  var bootPacked = scanBootMarker();
  var bootArmed = decodeArmed(bootPacked) === true;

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

  function randomHex(bytes) {
    var s = '';
    try {
      var buf = new Uint8Array(bytes);
      crypto.getRandomValues(buf);
      for (var i = 0; i < buf.length; i++) { s += ('0' + buf[i].toString(16)).slice(-2); }
    } catch (e) {
      var alphabet = '0123456789abcdef';
      for (var j = 0; j < bytes * 2; j++) {
        s += alphabet.charAt(Math.floor(Math.random() * 16));
      }
    }
    return s;
  }

  // 存储项名字每次安装随机，页面无法用固定 key 名去扫描
  function keyFrom(store) {
    var k = store && store.mkey;
    if (typeof k === 'string' && /^k[0-9a-f]{8}$/.test(k)) { return k; }
    k = 'k' + randomHex(4);
    try { chrome.storage.local.set({ mkey: k }); } catch (e) {}
    return k;
  }

  function storage(name) {
    try { return name === 'local' ? localStorage : sessionStorage; } catch (e) { return null; }
  }

  function readMarker(key, store) {
    try { return (key && store) ? store.getItem(key) : null; } catch (e) { return null; }
  }

  function writeMarker(key, value, store) {
    try { if (key && store) { store.setItem(key, value); } } catch (e) {}
  }

  /* 清掉历史版本 / 旧名字留在 sessionStorage 的 marker。
     如果当前主存储就是 sessionStorage（localStorage 不可用），保留当前 key。 */
  function cleanupLegacyMarkers(key, primary) {
    var s = storage('session');
    if (!s) { return; }
    try {
      var doomed = [];
      for (var i = 0; i < s.length; i++) {
        var k = s.key(i);
        if (!k) { continue; }
        if (s === primary && k === key) { continue; }
        if (LEGACY_KEYS.indexOf(k) >= 0 || MARKER_RE.test(String(s.getItem(k) || ''))) {
          doomed.push(k);
        }
      }
      for (var j = 0; j < doomed.length; j++) { s.removeItem(doomed[j]); }
    } catch (e) {}
  }

  function findMarker() {
    var names = ['local', 'session'];
    for (var n = 0; n < names.length; n++) {
      var s = storage(names[n]);
      if (!s) { continue; }
      try {
        for (var i = 0, len = s.length; i < len; i++) {
          var k = s.key(i);
          if (!k) { continue; }
          var v = s.getItem(k);
          if (typeof v === 'string' && MARKER_RE.test(v)) {
            return { key: k, value: v, store: names[n] };
          }
        }
      } catch (e) {}
    }
    return null;
  }

  function dispatchPacked(packed) {
    try {
      /* Firefox：content script 里的对象属于扩展 compartment，页面（MAIN world）
         读 ev.detail.s 会抛 “Permission denied to access property”。cloneInto 把
         detail 克隆进页面 realm；Chrome 没有这个函数，照原样传对象。 */
      var detail = { s: packed };
      try {
        if (typeof cloneInto === 'function') { detail = cloneInto(detail, document.defaultView); }
      } catch (e0) {}
      document.dispatchEvent(new CustomEvent('dv:s', { detail: detail }));
    } catch (e) {}
  }

  /* 站点匹配：先精确匹配 host（带端口）；再试 `*.example.com` 这种通配项，
     它同时匹配 example.com 本身和它的所有子域。精确项为 false 时视为“明确关闭”，
     不再回落到通配项——否则用户关了主域反而被子域规则重新打开。 */
  function hostnameOf(h) {
    var i = String(h || '').indexOf(':');
    return i < 0 ? String(h || '') : String(h).substring(0, i);
  }

  function matchesSite(map, host) {
    if (!map || !host) { return false; }
    if (Object.prototype.hasOwnProperty.call(map, host)) { return !!map[host]; }
    var name = hostnameOf(host).toLowerCase();
    for (var k in map) {
      if (!Object.prototype.hasOwnProperty.call(map, k)) { continue; }
      if (!map[k] || k.length < 3 || k.charAt(0) !== '*' || k.charAt(1) !== '.') { continue; }
      var base = k.substring(2).toLowerCase();
      if (name === base) { return true; }
      if (name.length > base.length + 1 && name.slice(-(base.length + 1)) === '.' + base) { return true; }
    }
    return false;
  }

  function apply(store) {
    store = store || {};
    var global = store.global !== false;
    var sites = store.sites || {};
    var host = hostKey();
    var enabledSite = matchesSite(sites, host) || matchesSite(DEFAULT_SITES, host);

    var isFile = false;
    try { isFile = location.protocol === 'file:'; } catch (e) {}

    /* about:blank / blob: / data: / srcdoc 等继承父页面 origin 的 frame：
       location.host 为空，但它们和父页面共享 localStorage。如果在这里按“未启用”
       写 0 marker，会把父页面的武装状态覆盖掉（blob iframe 就会触发）。直接跳过。 */
    if (!host && !isFile) { return; }

    var armed = !!global && (enabledSite || (isFile && store.fileAuto !== false));
    var cfg = mergeCfg(store.cfg);
    var mkey = keyFrom(store);

    var local = storage('local');
    var session = storage('session');
    var primary = local || session;

    var prevLocal = readMarker(mkey, local);
    var prevSession = readMarker(mkey, session);
    var prev = prevLocal !== null ? prevLocal : prevSession;
    var hadMarker = prev !== null;

    var packed = packMarker(cfg, armed);

    /* 已启用：写 marker（首次启用只写，不广播，刷新后 hook 武装）；
       曾经启用过、现在关闭：写 0 marker，让当前页 hook 热更新解除武装。 */
    if (armed || hadMarker) {
      writeMarker(mkey, packed, primary);
      cleanupLegacyMarkers(mkey, primary);
    }

    /* 只有“本 frame 的 hook 启动时就已武装”且配置真的变了才广播：
       · 未启用站点 / 首次启用（hook 根本没装）不广播，页面无法自武装；
       · 正常加载时 marker 与配置一致，不广播；
       · 弹窗改模块或关闭站点时，才做当前页热更新。 */
    if (bootArmed && markerHead(packed) !== markerHead(bootPacked)) {
      bootPacked = packed;
      dispatchPacked(packed);
    }
  }

  function load(done) {
    try {
      chrome.storage.local.get(null, function (store) {
        if (chrome.runtime && chrome.runtime.lastError) { apply({}); }
        else { apply(store || {}); }
        if (done) { try { done(); } catch (e) {} }
      });
    } catch (e) {
      apply({});
      if (done) { try { done(); } catch (e2) {} }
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
        /* 等 marker 真正写进 storage 再回复；弹窗收到回复后才刷新页面，
           避免“刷新发生在 marker 写入之前 → 新页面 hook 看不到 marker”。 */
        load(function () {
          try { reply({ ok: true, host: hostKey() }); } catch (e) {}
        });
        return true;
      }
      if (msg.type === 'dfg:status') {
        var m = findMarker();
        try {
          reply({
            ok: true,
            host: hostKey(),
            /* 反映本 frame 的 hook 启动时是否真的武装（marker 可能刚由本 agent 写入，
               但当前文档的 hook 已经错过 document_start，不能算“已接管”）。 */
            armed: bootArmed,
            markerArmed: !!(m && m.value.charAt(0) === '1'),
            marker: m ? m.value.length : 0
          });
        } catch (e) {}
      }
    });
  } catch (e) {}

  // SPA 路由变化时补一次
  try {
    window.addEventListener('popstate', load);
    window.addEventListener('hashchange', load);
  } catch (e) {}
})();
