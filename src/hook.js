/* =========================================================================
 * DFG Hook · MAIN world · document_start · kernel v2
 *
 * 目标：让页面**看不出**自己被接管，同时认为：
 *   标签页可见 / 窗口有焦点 / 仍在全屏 / 鼠标未离开 / 控制台未打开 / 不打算离开
 *
 * v2 相对 v1 的关键变化（都是为了“不可探测”）：
 *   1. 事件不再“丢弃注册”，而是注册一个过滤包装：
 *        · 页面自己 dispatchEvent 的事件 → 照常送达（否则“注册后自派发”探针立刻识破）
 *        · 真实事件（isTrusted）→ 由模块开关决定是否吞掉
 *   2. on* 属性处理器（window.onblur / document.onfullscreenchange …）同样走过滤，
 *      页面赋值成功、真实事件不触发、脚本自派发可触发。
 *   3. 合成事件（假全屏 announce）的 isTrusted 伪装成 true。
 *   4. 访问器/方法的 name / length / toString 与原生逐项对齐（get hidden 之类）。
 *   5. 假全屏做到“自洽”：:fullscreen / innerWidth / outerWidth / screenX 一起改。
 *   6. 配置通过 sessionStorage 同步下发（零时差武装），并对页面隐藏这个存储项。
 *   7. 调试全局 __DFG_HOOK__ 默认不存在（cfg.exposeApi 打开才有）。
 * ========================================================================= */
(function () {
  'use strict';

  var W = window;
  if (!W || !W.document) { return; }

  /* 注意：这里**不**往 window 上挂任何“防重复注入”标记 ——
     Object.getOwnPropertyNames(window) 与 iframe.contentWindow 一对比就能发现多出来的属性。
     扩展的 content script 每个 frame 只注入一次，不需要额外哨兵。 */

  var doc = document;

  /* ============================ 0. 配置表 ============================ */
  // 顺序即“位序”，agent.js / popup.js 的键名与顺序必须与之一致（tools/config-sync.js 会校验）
  var KEYS = [
    'visibility', 'focusEvents', 'fullscreen', 'fakeFullscreen',
    'mouse', 'devtools', 'leaveGuard', 'clipboard',
    'shortcut', 'hotkeys', 'blockEscape', 'workerTimers',
    'rafGuard', 'hud', 'pointerLock', 'exposeApi'
  ];

  var DEFAULTS = {
    arming: true,          // 总闸（agent 判定本站启用后才真正武装）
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
    workerTimers: true,    // v2 默认开启：后台标签页被节流本身就是“你没在看”的证据
    rafGuard: true,
    hud: false,
    pointerLock: true,
    exposeApi: false       // v2 默认关闭：window.__DFG_HOOK__ 不再默认存在
  };

  var cfg = {};
  for (var dk in DEFAULTS) {
    if (Object.prototype.hasOwnProperty.call(DEFAULTS, dk)) { cfg[dk] = DEFAULTS[dk]; }
  }

  var ARMED = false;
  var TOKEN = '';
  /* 存储项名字每个安装都不一样（agent 随机生成），hook 靠“值的形状”认领它。
     这样页面即使读了源码，也无法用固定 key 名去扫描或探测。 */
  var MARKER_KEY = null;
  var STATS = {};

  /* ============================ 1. 同步配置（零时差武装） ============================ */
  /* 首次加载时，marker 是 agent 在 hook 启动之后才写进 sessionStorage 的，
     启动阶段的扫描看不到它；页面脚本随后就能枚举到一个 k<8hex> 的可疑键，
     既没被 hideMarker 隐藏，也躲不过 Object.keys/遍历。
     收到配置后再认领一次，把它一并隐藏。 */
  var NATIVE_STORAGE = (function () {
    try { return { key: Storage.prototype.key, get: Storage.prototype.getItem }; } catch (e) { return null; }
  })();

  function adoptMarker() {
    if (MARKER_KEY || !NATIVE_STORAGE) { return; }
    try {
      var s = sessionStorage;
      for (var i = 0, n = s.length; i < n; i++) {
        var k = null;
        try { k = NATIVE_STORAGE.key.call(s, i); } catch (e1) { k = null; }
        if (!k || !/^k[0-9a-f]{8}$/.test(k)) { continue; }
        var v = null;
        try { v = NATIVE_STORAGE.get.call(s, k); } catch (e2) { v = null; }
        if (decodeMarker(v)) { MARKER_KEY = k; return; }
      }
    } catch (e3) {}
  }

  function decodeMarker(raw) {
    if (typeof raw !== 'string' || !raw) { return null; }
    var bar = raw.indexOf('|');
    var head = bar < 0 ? raw : raw.substring(0, bar);
    var token = bar < 0 ? '' : raw.substring(bar + 1);
    if (head.length !== KEYS.length + 1) { return null; }
    var flag = head.charAt(0);
    if (flag !== '0' && flag !== '1') { return null; }
    var out = { armed: flag === '1', cfg: {}, token: '' };
    for (var i = 0; i < KEYS.length; i++) {
      var c = head.charAt(i + 1);
      if (c !== '0' && c !== '1') { return null; }
      out.cfg[KEYS[i]] = c === '1';
    }
    out.token = /^[0-9a-f]{6,16}$/.test(token) ? token : '';
    return out;
  }

  try {
    var boot = null;
    var st = sessionStorage;
    for (var si = 0, sn = st.length; si < sn; si++) {
      var sk = null, sv = null;
      try { sk = st.key(si); } catch (e1) { sk = null; }
      if (!sk) { continue; }
      try { sv = st.getItem(sk); } catch (e2) { sv = null; }
      var parsed = decodeMarker(sv);
      if (parsed) { MARKER_KEY = sk; boot = parsed; break; }
    }
    if (boot) {
      ARMED = boot.armed;
      TOKEN = boot.token;
      for (var bk in boot.cfg) {
        if (Object.prototype.hasOwnProperty.call(cfg, bk)) { cfg[bk] = !!boot.cfg[bk]; }
      }
    }
  } catch (e) {}

  /* ============================ 2. 原生性伪装 ============================ */
  var NATIVE_FN = new WeakSet();
  var nativeToString = Function.prototype.toString;

  function mimic(fn, ref) {
    try { NATIVE_FN.add(fn); } catch (e) {}
    if (ref) {
      try { Object.defineProperty(fn, 'name', { value: ref.name, configurable: true }); } catch (e2) {}
      try { Object.defineProperty(fn, 'length', { value: ref.length, configurable: true }); } catch (e3) {}
    }
    return fn;
  }

  var fakeToString = mimic(function toString() {
    if (NATIVE_FN.has(this)) {
      var n = '', l = null;
      try { n = String(this.name || ''); } catch (e) {}
      try { l = this.length; } catch (e2) {}
      void l;
      return 'function ' + n + '() { [native code] }';
    }
    return nativeToString.call(this);
  }, nativeToString);

  try {
    Object.defineProperty(Function.prototype, 'toString', {
      value: fakeToString, writable: true, configurable: true, enumerable: false
    });
  } catch (e) {}

  function findDescriptor(target, prop) {
    var o = target;
    while (o) {
      var d = Object.getOwnPropertyDescriptor(o, prop);
      if (d) { return { holder: o, desc: d }; }
      o = Object.getPrototypeOf(o);
    }
    return null;
  }

  function overrideGetter(target, prop, factory) {
    var found;
    try { found = findDescriptor(target, prop); } catch (e) { return false; }
    if (!found || !found.desc.get) { return false; }
    var getter = mimic(factory(found.desc.get), found.desc.get);
    try {
      Object.defineProperty(found.holder, prop, {
        configurable: true,
        enumerable: !!found.desc.enumerable,
        get: getter,
        set: found.desc.set || undefined
      });
      return true;
    } catch (e) { return false; }
  }

  function overrideMethod(target, prop, factory) {
    var found;
    try { found = findDescriptor(target, prop); } catch (e) { return false; }
    if (!found || typeof found.desc.value !== 'function') { return false; }
    var fn = mimic(factory(found.desc.value), found.desc.value);
    try {
      Object.defineProperty(found.holder, prop, {
        configurable: true,
        enumerable: !!found.desc.enumerable,
        writable: true,
        value: fn
      });
      return true;
    } catch (e) { return false; }
  }

  /* ============================ 3. isTrusted 与合成事件 ============================ */
  var OURS = new WeakSet();
  var nativeTrustedDesc = (function () {
    try { return findDescriptor(Event.prototype, 'isTrusted'); } catch (e) { return null; }
  })();
  var nativeIsTrusted = nativeTrustedDesc && nativeTrustedDesc.desc.get ? nativeTrustedDesc.desc.get : null;

  function isTrustedOf(ev) {
    try { return nativeIsTrusted ? nativeIsTrusted.call(ev) === true : ev.isTrusted === true; } catch (e) { return true; }
  }

  if (nativeIsTrusted) {
    overrideGetter(Event.prototype, 'isTrusted', function (nativeGet) {
      return function () {
        try { if (OURS.has(this)) { return true; } } catch (e) {}
        return nativeGet.call(this);
      };
    });
  }

  function makeEvent(type, init) {
    var ev;
    try { ev = new Event(type); } catch (e) { return null; }
    OURS.add(ev);
    void init;
    return ev;
  }

  /* isTrusted 在 Chrome/Firefox 里是 [LegacyUnforgeable]：它是**每个实例自己的、
     不可配置**的属性，改 Event.prototype 完全没用（这也是为什么 v1 的合成事件
     一读 isTrusted 就是 false）。
     能做到的是：事件仍然由我们 dispatch，但交给页面处理器时换成一层 Proxy，
     让它读到 isTrusted === true，同时保持 instanceof / type / target 全部正常。 */
  var PSEUDO = new WeakMap();
  function pseudoEvent(ev) {
    try {
      var cached = PSEUDO.get(ev);
      if (cached) { return cached; }
      var p = new Proxy(ev, {
        get: function (t, k) {
          if (k === 'isTrusted') { return true; }
          var v;
          try { v = t[k]; } catch (e) { return undefined; }
          return (typeof v === 'function') ? v.bind(t) : v;
        },
        has: function (t, k) { return k === 'isTrusted' ? true : (k in t); },
        getOwnPropertyDescriptor: function (t, k) {
          if (k === 'isTrusted') {
            return { value: true, writable: false, enumerable: true, configurable: false };
          }
          return Object.getOwnPropertyDescriptor(t, k);
        }
      });
      PSEUDO.set(ev, p);
      return p;
    } catch (e) { return ev; }
  }

  function deliver(ev) {
    return OURS.has(ev) ? pseudoEvent(ev) : ev;
  }

  /* ============================ 4. 可见性 ============================ */
  var NATIVE_HIDDEN = (function () {
    try {
      var f = findDescriptor(doc, 'hidden');
      return (f && f.desc && f.desc.get) ? f.desc.get : null;
    } catch (e) { return null; }
  })();

  try {
    overrideGetter(doc, 'hidden', function (nativeGet) {
      return function () { return (ARMED && cfg.visibility) ? false : nativeGet.call(this); };
    });
    overrideGetter(doc, 'webkitHidden', function (nativeGet) {
      return function () { return (ARMED && cfg.visibility) ? false : nativeGet.call(this); };
    });
    overrideGetter(doc, 'visibilityState', function (nativeGet) {
      return function () { return (ARMED && cfg.visibility) ? 'visible' : nativeGet.call(this); };
    });
    overrideGetter(doc, 'webkitVisibilityState', function (nativeGet) {
      return function () { return (ARMED && cfg.visibility) ? 'visible' : nativeGet.call(this); };
    });
    overrideGetter(doc, 'wasDiscarded', function (nativeGet) {
      return function () { return (ARMED && cfg.visibility) ? false : nativeGet.call(this); };
    });
    overrideMethod(Document.prototype, 'hasFocus', function (nativeFn) {
      return function hasFocus() { return (ARMED && cfg.visibility) ? true : nativeFn.apply(this, arguments); };
    });
  } catch (e) {}

  /* ============================ 5. 全屏（自洽） ============================ */
  var lastFsEl = null;

  function fakeFs() {
    return !!(ARMED && cfg.fullscreen && cfg.fakeFullscreen && lastFsEl);
  }

  try {
    overrideGetter(doc, 'fullscreenElement', function (nativeGet) {
      return function () {
        if (ARMED && cfg.fullscreen) { return lastFsEl || nativeGet.call(this); }
        return nativeGet.call(this);
      };
    });
    // 元素型访问器：永远给出“最后请求过的那个元素”
    ['webkitFullscreenElement', 'webkitCurrentFullScreenElement', 'mozFullScreenElement',
     'msFullscreenElement'].forEach(function (p) {
      overrideGetter(doc, p, function (nativeGet) {
        return function () {
          if (ARMED && cfg.fullscreen) { return lastFsEl || nativeGet.call(this); }
          return nativeGet.call(this);
        };
      });
    });
    // 布尔型访问器：只要“进入过全屏”就恒为 true
    ['webkitIsFullScreen', 'mozFullScreen'].forEach(function (p) {
      overrideGetter(doc, p, function (nativeGet) {
        return function () {
          if (ARMED && cfg.fullscreen && lastFsEl) { return true; }
          return nativeGet.call(this);
        };
      });
    });
    ['fullscreenEnabled', 'webkitFullscreenEnabled'].forEach(function (p) {
      overrideGetter(doc, p, function (nativeGet) {
        return function () { return (ARMED && cfg.fullscreen) ? true : nativeGet.call(this); };
      });
    });

    function noopExit(nativeFn) {
      return function () {
        if (ARMED && cfg.fullscreen) {
          lastFsEl = lastFsEl || doc.documentElement;
          return Promise.resolve();
        }
        return nativeFn.apply(this, arguments);
      };
    }
    overrideMethod(Document.prototype, 'exitFullscreen', noopExit);
    ['webkitExitFullscreen', 'webkitCancelFullScreen', 'mozCancelFullScreen', 'msExitFullscreen']
      .forEach(function (p) { overrideMethod(Document.prototype, p, noopExit); });

    function announce(type) {
      var ev = makeEvent(type);
      if (!ev) { return; }
      try { doc.dispatchEvent(ev); } catch (e) {}
    }

    function patchRequest(proto, prop) {
      overrideMethod(proto, prop, function (nativeFn) {
        return function () {
          var el = this;
          if (ARMED && cfg.fullscreen && cfg.fakeFullscreen) {
            lastFsEl = el || doc.documentElement;
            announce('fullscreenchange');
            announce('webkitfullscreenchange');
            return Promise.resolve();
          }
          var ret = nativeFn.apply(this, arguments);
          try {
            if (ret && typeof ret.then === 'function') {
              ret.then(function () { lastFsEl = el; }, function () {});
            } else {
              lastFsEl = el;
            }
          } catch (e) {}
          return ret;
        };
      });
    }
    patchRequest(Element.prototype, 'requestFullscreen');
    ['webkitRequestFullscreen', 'webkitRequestFullScreen', 'mozRequestFullScreen', 'msRequestFullscreen']
      .forEach(function (p) { patchRequest(Element.prototype, p); });

    /* CSS/选择器层的一致性：:fullscreen 与 querySelector(':fullscreen') */
    function patchMatches(proto, prop) {
      overrideMethod(proto, prop, function (nativeFn) {
        return function (sel) {
          try {
            if (fakeFs() && typeof sel === 'string' && /:(?:-webkit-)?full-?screen\b/i.test(sel)) {
              if (this === lastFsEl || this === doc.documentElement || this === doc.body) { return true; }
            }
          } catch (e) {}
          return nativeFn.apply(this, arguments);
        };
      });
    }
    patchMatches(Element.prototype, 'matches');
    patchMatches(Element.prototype, 'webkitMatchesSelector');

    /* querySelector(':fullscreen') 只做精确选择器，不碰 querySelectorAll：
       返回数组冒充 NodeList 会破坏页面（item() / for..of 的差异）。 */
    function patchQuery(proto, prop) {
      overrideMethod(proto, prop, function (nativeFn) {
        return function (sel) {
          try {
            if (fakeFs() && typeof sel === 'string' && /^\s*:(?:-webkit-)?full-?screen\s*$/i.test(sel)) {
              return lastFsEl;
            }
          } catch (e) {}
          return nativeFn.apply(this, arguments);
        };
      });
    }
    patchQuery(Document.prototype, 'querySelector');
    patchQuery(Element.prototype, 'querySelector');
  } catch (e) {}

  try {
    ['innerWidth', 'innerHeight'].forEach(function (p) {
      overrideGetter(W, p, function (nativeGet) {
        return function () {
          var v = nativeGet.call(this);
          if (!fakeFs()) { return v; }
          try {
            var s = W.screen;
            var t = (p === 'innerWidth') ? s.width : s.height;
            return Number(t) || v;
          } catch (e) { return v; }
        };
      });
    });
    ['screenX', 'screenY'].forEach(function (p) {
      overrideGetter(W, p, function (nativeGet) {
        return function () {
          if (fakeFs()) { return 0; }
          return nativeGet.call(this);
        };
      });
    });
  } catch (e) {}

  /* ============================ 6. 指针锁定 ============================ */
  var lastLockEl = null;
  try {
    overrideGetter(doc, 'pointerLockElement', function (nativeGet) {
      return function () {
        if (ARMED && cfg.pointerLock) { return lastLockEl || nativeGet.call(this); }
        return nativeGet.call(this);
      };
    });
    overrideMethod(Element.prototype, 'requestPointerLock', function (nativeFn) {
      return function () {
        if (ARMED && cfg.pointerLock) {
          lastLockEl = this || doc.documentElement;
          var ev = makeEvent('pointerlockchange');
          if (ev) { try { doc.dispatchEvent(ev); } catch (e) {} }
          return Promise.resolve();
        }
        return nativeFn.apply(this, arguments);
      };
    });
    overrideMethod(Document.prototype, 'exitPointerLock', function (nativeFn) {
      return function () {
        if (ARMED && cfg.pointerLock) { return undefined; }
        return nativeFn.apply(this, arguments);
      };
    });
  } catch (e) {}

  /* ============================ 7. 事件过滤 ============================ */
  var ET = EventTarget.prototype;
  var nativeAdd = ET.addEventListener;
  var nativeRemove = ET.removeEventListener;

  var RULES = {
    /* 可见性 */
    visibilitychange:      { key: 'visibility' },
    webkitvisibilitychange: { key: 'visibility' },
    mozvisibilitychange:   { key: 'visibility' },
    freeze:                { key: 'visibility' },
    /* 焦点：只处理窗口/文档级 */
    blur:                  { key: 'focusEvents', docOnly: true },
    focus:                 { key: 'focusEvents', docOnly: true },
    /* 全屏 */
    fullscreenchange:      { key: 'fullscreen' },
    webkitfullscreenchange: { key: 'fullscreen' },
    mozfullscreenchange:   { key: 'fullscreen' },
    msfullscreenchange:    { key: 'fullscreen' },
    /* 鼠标离开文档：元素级保留（下拉菜单），文档级只在“真的离开”时吞 */
    mouseleave:            { key: 'mouse', docOnly: true, geo: true },
    mouseout:              { key: 'mouse', docOnly: true, geo: true },
    pointerleave:          { key: 'mouse', docOnly: true, geo: true },
    pointerout:            { key: 'mouse', docOnly: true, geo: true },
    /* 离开拦截 */
    beforeunload:          { key: 'leaveGuard' },
    unload:                { key: 'leaveGuard' },
    pagehide:              { key: 'leaveGuard' },
    /* 防作弊页的按键封锁：文档捕获阶段 */
    keydown:               { key: 'hotkeys', docOnly: true, captureOnly: true },
    keyup:                 { key: 'hotkeys', docOnly: true, captureOnly: true },
    keypress:              { key: 'hotkeys', docOnly: true, captureOnly: true },
    /* 指针锁定 */
    pointerlockchange:     { key: 'pointerLock' },
    pointerlockerror:      { key: 'pointerLock' }
  };

  function isDocLevel(target) {
    return target === W || target === doc || target === doc.documentElement || target === doc.body;
  }

  function isCapture(options) {
    if (typeof options === 'boolean') { return options; }
    return !!(options && options.capture);
  }

  // 返回 true = 放行（页面处理器照常执行）；false = 吞掉这条真实事件
  function shouldPass(type, ev, target, capture) {
    if (!ARMED) { return true; }
    if (OURS.has(ev)) { return true; }
    var trusted = isTrustedOf(ev);
    // 页面自己 dispatch 的合成事件一律放行：
    // 否则“注册监听 → 自己派发一次 → 看计数器”这种探针一眼就能看出监听被吃了。
    if (!trusted) { return true; }
    var r = RULES[type];
    if (!r) { return true; }
    if (!cfg[r.key]) { return true; }
    if (r.docOnly && !isDocLevel(target)) { return true; }
    if (r.captureOnly && !capture) { return true; }
    if (r.geo) {
      var rt = null;
      try { rt = ev.relatedTarget; } catch (e) {}
      if (rt && (rt === target || (doc.documentElement && doc.documentElement.contains(rt)) ||
                 (rt.nodeType === 9))) {
        return true;   // 文档内部的移动，交给页面自己处理
      }
    }
    STATS[type] = (STATS[type] || 0) + 1;
    return false;
  }

  function callListener(listener, thisArg, ev) {
    try {
      if (typeof listener === 'function') { return listener.call(thisArg, ev); }
      if (listener && typeof listener.handleEvent === 'function') { return listener.handleEvent(ev); }
    } catch (e) {
      try { setTimeout(function () { throw e; }, 0); } catch (e2) {}
    }
    return undefined;
  }

  /* 监听器包装表：target -> { 'type|capture' -> Map(listener -> wrapper) } */
  var REG = new WeakMap();

  function regKey(type, capture) { return type + '|' + (capture ? '1' : '0'); }

  function remember(target, key, listener, wrapper) {
    try {
      var bucket = REG.get(target);
      if (!bucket) { bucket = Object.create(null); REG.set(target, bucket); }
      var map = bucket[key];
      if (!map) { map = new Map(); bucket[key] = map; }
      map.set(listener, wrapper);
    } catch (e) {}
  }

  function forget(target, key, listener) {
    try {
      var bucket = REG.get(target);
      var map = bucket && bucket[key];
      if (!map) { return null; }
      var wrapper = map.get(listener) || null;
      map.delete(listener);
      return wrapper;
    } catch (e) { return null; }
  }

  function watchedType(type) {
    return typeof type === 'string' && Object.prototype.hasOwnProperty.call(RULES, type.toLowerCase());
  }

  ET.addEventListener = mimic(function addEventListener(type, listener, options) {
    try {
      if (watchedType(type) && listener) {
        var target = this;
        var capture = isCapture(options);
        var ltype = type.toLowerCase();
        var wrapper = function (ev) {
          if (!shouldPass(ltype, ev, this, capture)) { return; }
          return callListener(listener, this, deliver(ev));
        };
        if (typeof listener === 'function') {
          try { Object.defineProperty(wrapper, 'name', { value: listener.name || '', configurable: true }); } catch (e0) {}
        }
        remember(target, regKey(ltype, capture), listener, wrapper);
        return nativeAdd.call(target, type, wrapper, options);
      }
    } catch (e) {}
    return nativeAdd.apply(this, arguments);
  }, nativeAdd);

  ET.removeEventListener = mimic(function removeEventListener(type, listener, options) {
    try {
      if (watchedType(type) && listener) {
        var capture = isCapture(options);
        var wrapper = forget(this, regKey(type.toLowerCase(), capture), listener);
        if (wrapper) { return nativeRemove.call(this, type, wrapper, options); }
      }
    } catch (e) {}
    return nativeRemove.apply(this, arguments);
  }, nativeRemove);

  /* ---- on* 属性处理器：赋值成功、真实事件不触发、脚本自派发可触发 ---- */
  var PROP_TYPES = {};
  Object.keys(RULES).forEach(function (t) { PROP_TYPES['on' + t] = t; });

  function propHandler(target, prop) {
    var type = PROP_TYPES[prop];
    if (!type) { return; }
    var found;
    try { found = findDescriptor(target, prop); } catch (e) { return; }
    if (!found || !found.desc.get || !found.desc.set) { return; }
    var store = { fn: null };
    try {
      Object.defineProperty(found.holder, prop, {
        configurable: true,
        enumerable: !!found.desc.enumerable,
        get: mimic(function () { return store.fn; }, found.desc.get),
        set: mimic(function (v) {
          /* 一律“只存不装原生”：原生内联处理器没法过滤，装上去就会在真实事件里
             把页面叫醒，而且武装前后各装一次会双重触发。
             原生语义里的唯一特例（beforeunload 靠返回值弹确认框）在下面的监听器里手工补。 */
          store.fn = (typeof v === 'function' || (v && typeof v.handleEvent === 'function')) ? v : null;
          try { found.desc.set.call(this, null); } catch (e) {}
        }, found.desc.set)
      });
    } catch (e) { return; }
    try {
      nativeAdd.call(target, type, function (ev) {
        var fn = store.fn;
        if (!fn) { return; }
        if (!shouldPass(type, ev, this, false)) { return; }
        var r = callListener(fn, this, deliver(ev));
        // onbeforeunload / onunload 的“返回字符串即弹确认框”是原生语义，这里补回来
        if (r && (type === 'beforeunload' || type === 'unload')) {
          try { ev.returnValue = r; } catch (e2) {}
        }
        return r;
      }, false);
    } catch (e) {}
  }

  // 元素级属性（document.body.onmouseout 之类）：用原型上的访问器 + 每元素存储，
  // 这样元素在 document_start 还不存在也照样能拦住。
  function elementPropHandler(proto, prop) {
    var type = PROP_TYPES[prop];
    if (!type) { return; }
    var found;
    try { found = findDescriptor(proto, prop); } catch (e) { return; }
    if (!found || !found.desc.get || !found.desc.set) { return; }
    var stores = new WeakMap();
    try {
      Object.defineProperty(found.holder, prop, {
        configurable: true,
        enumerable: !!found.desc.enumerable,
        get: mimic(function () {
          var s = stores.get(this);
          return s ? s.fn : null;
        }, found.desc.get),
        set: mimic(function (v) {
          var s = stores.get(this);
          if (!s) { s = { fn: null, bound: false }; stores.set(this, s); }
          s.fn = (typeof v === 'function' || (v && typeof v.handleEvent === 'function')) ? v : null;
          if (!s.bound) {
            s.bound = true;
            try {
              nativeAdd.call(this, type, function (ev) {
                var cur = stores.get(this);
                if (!cur || !cur.fn) { return; }
                if (!shouldPass(type, ev, this, false)) { return; }
                return callListener(cur.fn, this, deliver(ev));
              }, false);
            } catch (e) {}
          }
        }, found.desc.set)
      });
    } catch (e) {}
  }

  try {
    [W, doc].forEach(function (t) {
      Object.keys(PROP_TYPES).forEach(function (p) { propHandler(t, p); });
    });
  } catch (e) {}

  try {
    if (typeof HTMLElement !== 'undefined' && HTMLElement.prototype) {
      ['onmouseleave', 'onmouseout', 'onpointerleave', 'onpointerout'].forEach(function (p) {
        elementPropHandler(HTMLElement.prototype, p);
      });
    }
  } catch (e) {}

  /* ============================ 8. 默认行为（右键/复制/F12） ============================ */
  var nativePreventDefault = Event.prototype.preventDefault;
  Event.prototype.preventDefault = mimic(function preventDefault() {
    try {
      if (ARMED) {
        var t = this.type;
        if (cfg.clipboard && (t === 'contextmenu' || t === 'copy' || t === 'cut' || t === 'paste' ||
            t === 'selectstart' || t === 'dragstart' || t === 'beforecopy' || t === 'beforecut' ||
            t === 'beforepaste')) {
          return;
        }
        if (t === 'keydown' || t === 'keyup' || t === 'keypress') {
          if (cfg.shortcut && isDevtoolsKey(this)) { return; }
          if (cfg.blockEscape && this.key === 'Escape') { return; }
        }
      }
    } catch (e) {}
    return nativePreventDefault.apply(this, arguments);
  }, nativePreventDefault);

  var nativeReturnValue = (function () {
    try { return findDescriptor(Event.prototype, 'returnValue'); } catch (e) { return null; }
  })();
  if (nativeReturnValue && nativeReturnValue.desc.set) {
    try {
      var rvSet = nativeReturnValue.desc.set;
      Object.defineProperty(Event.prototype, 'returnValue', {
        configurable: true,
        enumerable: !!nativeReturnValue.desc.enumerable,
        get: nativeReturnValue.desc.get,
        set: mimic(function (v) {
          try {
            if (ARMED && v === false) {
              var t = this.type;
              if (cfg.clipboard && /^(contextmenu|copy|cut|paste|selectstart|dragstart)$/.test(t)) { return; }
              if (cfg.leaveGuard && /^(beforeunload|unload|pagehide)$/.test(t)) { return; }
            }
          } catch (e) {}
          return rvSet.call(this, v);
        }, rvSet)
      });
    } catch (e) {}
  }

  function isDevtoolsKey(ev) {
    try {
      var k = String(ev.key || '');
      if (k === 'F12') { return true; }
      if (ev.ctrlKey && ev.shiftKey && /^(i|j|c|k)$/i.test(k)) { return true; }
      if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && /^(u|s)$/i.test(k) && ev.target === doc.body) { return true; }
    } catch (e) {}
    return false;
  }

  /* ============================ 9. 窗口尺寸 / 控制台 ============================ */
  try {
    overrideGetter(W, 'outerWidth', function (nativeGet) {
      return function () {
        if (ARMED && cfg.devtools) {
          try { if (fakeFs()) { return Number(W.screen.width) || nativeGet.call(this); } } catch (e) {}
          return (Number(this.innerWidth) || 0) + 8;
        }
        return nativeGet.call(this);
      };
    });
    overrideGetter(W, 'outerHeight', function (nativeGet) {
      return function () {
        if (ARMED && cfg.devtools) {
          try { if (fakeFs()) { return Number(W.screen.height) || nativeGet.call(this); } } catch (e) {}
          return (Number(this.innerHeight) || 0) + 86;
        }
        return nativeGet.call(this);
      };
    });
  } catch (e) {}

  try {
    var consoleMethods = ['log', 'info', 'warn', 'error', 'debug', 'dir', 'dirxml', 'table', 'trace',
      'clear', 'profile', 'profileEnd', 'group', 'groupCollapsed', 'groupEnd', 'time', 'timeEnd',
      'timeStamp', 'assert', 'count', 'countReset'];
    var nativeConsole = {};
    consoleMethods.forEach(function (k) {
      if (typeof W.console[k] !== 'function') { return; }
      nativeConsole[k] = W.console[k];
      var stub = mimic(function () {
        if (ARMED && cfg.devtools) { return undefined; }
        return nativeConsole[k].apply(W.console, arguments);
      }, nativeConsole[k]);
      try {
        Object.defineProperty(W.console, k, { value: stub, writable: true, configurable: true, enumerable: true });
      } catch (e) {}
    });
  } catch (e) {}

  /* ============================ 10. 后台定时器保活 ============================ */
  var TIMER_BASE = 1000000000;
  var installedTimers = false;

  function installWorkerTimers() {
    if (installedTimers) { return; }
    installedTimers = true;

    var nSetTimeout = W.setTimeout, nClearTimeout = W.clearTimeout;
    var nSetInterval = W.setInterval, nClearInterval = W.clearInterval;
    var worker = null, workerFailed = false, seq = 0, pending = Object.create(null);

    function hiddenNow() {
      /* 必须读原生 hidden：覆盖后的 document.hidden 在武装时永远是 false。 */
      try { return NATIVE_HIDDEN ? !!NATIVE_HIDDEN.call(doc) : false; } catch (e) { return false; }
    }

    function fire(id, mode) {
      var t = pending[id];
      /* Worker 出错回退后，旧消息即使晚到也不能重复执行原生任务。 */
      if (!t || (mode && t.mode !== mode)) { return; }
      if (!t.rep) { delete pending[id]; }
      try { t.cb.apply(W, t.args); } catch (e) { nSetTimeout.call(W, function () { throw e; }, 0); }
    }

    function armNative(id, t, delay) {
      var nativeFn = t.rep ? nSetInterval : nSetTimeout;
      t.mode = 'native';
      t.nativeId = nativeFn.call(W, function () { fire(id, 'native'); }, Math.max(0, Number(delay) || 0));
    }

    function failWorker() {
      if (workerFailed) { return; }
      workerFailed = true;
      var old = worker;
      worker = null;
      if (old) {
        try { old.onmessage = null; old.onerror = null; old.onmessageerror = null; } catch (e0) {}
        try { old.terminate(); } catch (e1) {}
      }
      /* CSP 可能让 new Worker() 成功、随后才派发 error。把仍在等待的任务
         全部转回原生计时器，避免 React/xterm 的回调永久丢失。 */
      var ids = Object.keys(pending);
      for (var i = 0; i < ids.length; i++) {
        var id = ids[i], t = pending[id];
        if (!t || t.mode !== 'worker') { continue; }
        armNative(id, t, t.rep ? t.ms : Math.max(0, t.due - Date.now()));
      }
    }

    function ensure() {
      if (worker) { return worker; }
      if (workerFailed) { return null; }
      try {
        var src = '"use strict";var h=Object.create(null);onmessage=function(e){var d=e.data;' +
          'if(d.op==="set"){var id=d.id;var f=function(){postMessage(id)};' +
          'var nid=d.rep?setInterval(f,d.ms):setTimeout(f,d.ms);h[id]={nid:nid,rep:d.rep};}' +
          'else{var r=h[d.id];if(r){if(r.rep){clearInterval(r.nid)}else{clearTimeout(r.nid)}delete h[d.id];}}};';
        var url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        worker = new Worker(url);
        worker.onmessage = function (ev) { fire(ev.data, 'worker'); };
        worker.onerror = function (ev) {
          try { if (ev && ev.preventDefault) { ev.preventDefault(); } } catch (e) {}
          failWorker();
        };
        worker.onmessageerror = failWorker;
      } catch (e) {
        worker = null;
        workerFailed = true;
      }
      return worker;
    }

    function schedule(cb, ms, extra, repeat) {
      var nativeFn = repeat ? nSetInterval : nSetTimeout;
      /* 前台绝不动原生时序。xterm、React、WebSocket 的渲染和状态更新
         与后台保活无关，统一转 Worker 只会在 CSP 页面上制造空白终端。 */
      if (typeof cb !== 'function' || !(ARMED && cfg.workerTimers) || !hiddenNow()) {
        return nativeFn.apply(W, [cb, ms].concat(extra));
      }
      var w = ensure();
      if (!w) { return nativeFn.apply(W, [cb, ms].concat(extra)); }
      seq = (seq + 1) % 2000000000;
      var id = TIMER_BASE + seq;
      var delay = Math.max(0, Number(ms) || 0);
      pending[id] = {
        cb: cb, args: extra, rep: !!repeat, ms: delay,
        due: Date.now() + delay, mode: 'worker', nativeId: null
      };
      try { w.postMessage({ op: 'set', id: id, ms: delay, rep: !!repeat }); }
      catch (e) { failWorker(); }
      return id;
    }

    function cancel(id, repeat) {
      if (typeof id === 'number' && id >= TIMER_BASE && pending[id]) {
        var t = pending[id];
        delete pending[id];
        if (t.mode === 'native') {
          return (t.rep ? nClearInterval : nClearTimeout).call(W, t.nativeId);
        }
        try { if (worker) { worker.postMessage({ op: 'clear', id: id }); } } catch (e) {}
        return;
      }
      return (repeat ? nClearInterval : nClearTimeout).call(W, id);
    }

    try {
      W.setTimeout = mimic(function setTimeout(cb, ms) {
        return schedule(cb, ms, Array.prototype.slice.call(arguments, 2), false);
      }, nSetTimeout);
      W.setInterval = mimic(function setInterval(cb, ms) {
        return schedule(cb, ms, Array.prototype.slice.call(arguments, 2), true);
      }, nSetInterval);
      W.clearTimeout = mimic(function clearTimeout(id) { return cancel(id, false); }, nClearTimeout);
      W.clearInterval = mimic(function clearInterval(id) { return cancel(id, true); }, nClearInterval);
    } catch (e) {}

    /* requestIdleCallback 只在真正进入后台时接管，前台保留原生实现。 */
    try {
      var nRic = W.requestIdleCallback, nCic = W.cancelIdleCallback;
      if (typeof nRic === 'function') {
        W.requestIdleCallback = mimic(function requestIdleCallback(cb, opts) {
          if (!(ARMED && cfg.workerTimers && hiddenNow()) || typeof cb !== 'function') {
            return nRic.apply(W, arguments);
          }
          var start = 0;
          try { start = (W.performance && W.performance.now) ? W.performance.now() : Date.now(); } catch (e) { start = Date.now(); }
          return schedule(function () {
            cb({
              didTimeout: !!(opts && opts.timeout),
              timeRemaining: function () { return 50; },
              _start: start
            });
          }, 1, [], false);
        }, nRic);
        if (typeof nCic === 'function') {
          W.cancelIdleCallback = mimic(function cancelIdleCallback(id) { return cancel(id, false); }, nCic);
        }
      }
    } catch (e) {}
  }

  /* ============================ 11. 后台 rAF 续命 ============================ */
  var rafInstalled = false;
  function installRafGuard() {
    if (rafInstalled) { return; }
    rafInstalled = true;

    var nRaf = W.requestAnimationFrame;
    var nCaf = W.cancelAnimationFrame;
    if (typeof nRaf !== 'function') { return; }

    var RAF_BASE = 2000000000;
    var rseq = 0;
    var queue = Object.create(null);
    var ticker = null;

    function hiddenNow() {
      try { return NATIVE_HIDDEN ? !!NATIVE_HIDDEN.call(doc) : false; } catch (e) { return false; }
    }
    function nowMs() {
      try { return (W.performance && W.performance.now) ? W.performance.now() : Date.now(); } catch (e) { return Date.now(); }
    }
    function ensureTicker() {
      if (ticker) { return ticker; }
      try {
        var src = '"use strict";var t=null;onmessage=function(e){' +
          'if(e.data==="start"){if(!t){t=setInterval(function(){postMessage(1)},16)}}' +
          'else if(e.data==="stop"){if(t){clearInterval(t);t=null}}};';
        var url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        ticker = new Worker(url);
        ticker.onmessage = flush;
        ticker.postMessage('start');
      } catch (e) { ticker = null; }
      return ticker;
    }
    function stopTicker() {
      if (!ticker) { return; }
      try { ticker.postMessage('stop'); } catch (e) {}
    }
    function flush() {
      var ids = Object.keys(queue);
      if (!ids.length) { stopTicker(); return; }
      var ts = nowMs();
      for (var i = 0; i < ids.length; i++) {
        var cb = queue[ids[i]];
        delete queue[ids[i]];
        if (typeof cb === 'function') {
          try { cb(ts); } catch (e) { try { W.setTimeout(function () { throw e; }, 0); } catch (e2) {} }
        }
      }
      if (!Object.keys(queue).length) { stopTicker(); }
    }

    try {
      W.requestAnimationFrame = mimic(function requestAnimationFrame(cb) {
        if (typeof cb !== 'function') { return nRaf.call(W, cb); }
        if (!(ARMED && cfg.rafGuard) || !hiddenNow()) {
          return nRaf.call(W, function (ts) { cb(ts); });
        }
        rseq = (rseq + 1) % 100000000;
        var id = RAF_BASE + rseq;
        queue[id] = cb;
        ensureTicker();
        return id;
      }, nRaf);
      W.cancelAnimationFrame = mimic(function cancelAnimationFrame(id) {
        if (typeof id === 'number' && id >= RAF_BASE) {
          delete queue[id];
          if (!Object.keys(queue).length) { stopTicker(); }
          return;
        }
        return nCaf.call(W, id);
      }, nCaf);
    } catch (e) {}
  }

  /* ============================ 12. 存储项隐藏（配置通道） ============================ */
  var storagePatched = false;
  function hideMarker() {
    if (storagePatched || !ARMED || !MARKER_KEY) { return; }
    if (typeof Storage === 'undefined' || !Storage.prototype) { return; }
    storagePatched = true;
    var SP = Storage.prototype;
    try {
      var nGet = SP.getItem, nSet = SP.setItem, nDel = SP.removeItem, nKey = SP.key;
      var lenDesc;
      try { lenDesc = Object.getOwnPropertyDescriptor(SP, 'length'); } catch (e) { lenDesc = null; }
      var nLen = lenDesc && lenDesc.get ? lenDesc.get : null;

      var hasMarker = function (self) {
        try { return nGet.call(self, MARKER_KEY) !== null; } catch (e) { return false; }
      };

      Object.defineProperty(SP, 'getItem', {
        configurable: true, writable: true, enumerable: true,
        value: mimic(function getItem(k) {
          if (String(k) === MARKER_KEY) { return null; }
          return nGet.apply(this, arguments);
        }, nGet)
      });
      Object.defineProperty(SP, 'setItem', {
        configurable: true, writable: true, enumerable: true,
        value: mimic(function setItem(k, v) {
          if (String(k) === MARKER_KEY) { return undefined; }
          return nSet.apply(this, arguments);
        }, nSet)
      });
      Object.defineProperty(SP, 'removeItem', {
        configurable: true, writable: true, enumerable: true,
        value: mimic(function removeItem(k) {
          if (String(k) === MARKER_KEY) { return undefined; }
          return nDel.apply(this, arguments);
        }, nDel)
      });
      Object.defineProperty(SP, 'key', {
        configurable: true, writable: true, enumerable: true,
        value: mimic(function key(i) {
          try {
            if (!hasMarker(this)) { return nKey.apply(this, arguments); }
            var list = [], n = nLen ? nLen.call(this) : 0;
            for (var j = 0; j < n; j++) {
              var k = nKey.call(this, j);
              if (k !== MARKER_KEY) { list.push(k); }
            }
            var idx = Number(i);
            return (idx >= 0 && idx < list.length) ? list[idx] : null;
          } catch (e) { return nKey.apply(this, arguments); }
        }, nKey)
      });
      if (lenDesc && lenDesc.configurable && nLen) {
        Object.defineProperty(SP, 'length', {
          configurable: true,
          enumerable: !!lenDesc.enumerable,
          get: mimic(function () {
            var n = nLen.call(this);
            try { if (hasMarker(this)) { return Math.max(0, n - 1); } } catch (e) {}
            return n;
          }, nLen),
          set: lenDesc.set
        });
      }
    } catch (e) {}
  }

  /* ============================ 13. HUD ============================ */
  var hudRoot = null;
  function renderHud() {
    try {
      if (!cfg.hud || !ARMED) {
        if (hudRoot && hudRoot.parentNode) { hudRoot.parentNode.removeChild(hudRoot); }
        hudRoot = null;
        return;
      }
      if (!doc.documentElement) { return; }
      if (!hudRoot) {
        hudRoot = doc.createElement('div');
        hudRoot.style.cssText = 'position:fixed;right:10px;bottom:10px;z-index:2147483647;pointer-events:none;';
        var shadow = hudRoot.attachShadow({ mode: 'closed' });
        var box = doc.createElement('div');
        box.textContent = 'DFG · 已武装';
        box.style.cssText = 'font:12px/1.4 system-ui,sans-serif;color:#7CFFB2;background:rgba(10,14,20,.82);' +
          'border:1px solid rgba(124,255,178,.45);border-radius:8px;padding:4px 8px;letter-spacing:.4px;';
        shadow.appendChild(box);
        doc.documentElement.appendChild(hudRoot);
      }
    } catch (e) {}
  }

  /* ============================ 14. 与 agent 的握手 ============================ */
  function applyConfig(next, armed) {
    if (next && typeof next === 'object') {
      for (var k in next) {
        if (Object.prototype.hasOwnProperty.call(cfg, k)) { cfg[k] = !!next[k]; }
      }
    }
    if (typeof armed === 'boolean') { ARMED = armed; }
    else { ARMED = !!cfg.arming; }

    if (ARMED) { adoptMarker(); hideMarker(); }
    if (ARMED && cfg.workerTimers) { installWorkerTimers(); }
    if (cfg.rafGuard) { installRafGuard(); }
    syncApi();
    renderHud();
  }

  var API = {
    version: 2,
    arm: function (next, armed) { applyConfig(next, armed !== false); },
    state: function () { return { armed: ARMED, cfg: cfg, blocked: STATS }; }
  };

  function syncApi() {
    try {
      if (ARMED && cfg.exposeApi) {
        Object.defineProperty(W, '__DFG_HOOK__', {
          value: API, enumerable: false, configurable: true, writable: false
        });
      } else if (Object.prototype.hasOwnProperty.call(W, '__DFG_HOOK__')) {
        delete W.__DFG_HOOK__;
      }
    } catch (e) {}
  }

  function applyPacked(s) {
    var m = decodeMarker(s);
    if (!m) { return; }
    try { ARMED = m.armed; } catch (e) {}
    for (var k in m.cfg) {
      if (Object.prototype.hasOwnProperty.call(cfg, k)) { cfg[k] = !!m.cfg[k]; }
    }
    if (m.token) { TOKEN = m.token; }
    if (ARMED) { adoptMarker(); hideMarker(); }
    if (ARMED && cfg.workerTimers) { installWorkerTimers(); }
    if (cfg.rafGuard) { installRafGuard(); }
    syncApi();
    renderHud();
  }

  // 静态通道（首次加载用）+ 带随机 token 的通道（稳态用，页面猜不到名字）
  var CH_S = 'dv:s';
  var CH_P = 'dv:ping';
  function chanList(base) {
    var out = [base];
    if (TOKEN) { out.push('dv:' + TOKEN + ':' + (base === CH_S ? 's' : 'p')); }
    return out;
  }

  try {
    chanList(CH_S).forEach(function (name) {
      nativeAdd.call(doc, name, function (ev) {
        /* Firefox：content script 派发的 detail 可能是扩展 compartment 的对象，
           直接读属性会抛 “Permission denied”。这里统一 try/catch，并兼容字符串负载。 */
        var s = '', nextCfg = null, nextArmed = null;
        try {
          var d = (ev && ev.detail) || {};
          if (typeof d === 'string') { s = d; }
          else { s = (typeof d.s === 'string') ? d.s : ''; nextCfg = d.cfg; nextArmed = d.armed; }
        } catch (e0) {}
        if (s) { applyPacked(s); }
        /* 只有真正读到负载才应用：detail 读不出来时（Firefox 权限拒绝等）
           不能落到 applyConfig(null,null) —— 那会按 cfg.arming 直接把站点武装，
           等于给用户没启用的站点开启了保护。 */
        else if (nextCfg || typeof nextArmed === 'boolean') { applyConfig(nextCfg, nextArmed); }
      }, true);
    });
    chanList(CH_P).forEach(function (name) {
      nativeAdd.call(doc, name, function () {
        var ev;
        try {
          ev = new CustomEvent(TOKEN ? 'dv:' + TOKEN + ':r' : 'dv:r', { detail: { armed: ARMED } });
        } catch (e) { return; }
        try { doc.dispatchEvent(ev); } catch (e2) {}
      }, true);
    });
  } catch (e) {}

  // 首次武装：标记里已经有完整配置时，这里不需要任何异步
  if (ARMED) {
    hideMarker();
    if (cfg.workerTimers) { installWorkerTimers(); }
    if (cfg.rafGuard) { installRafGuard(); }
  }
  syncApi();

  // 通知可能已就绪的 agent：请把配置下发给我
  try { doc.dispatchEvent(new CustomEvent(CH_P)); } catch (e) {}
})();
