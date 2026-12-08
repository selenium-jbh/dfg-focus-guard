/* =========================================================================
 * DFG Hook  ·  MAIN world  ·  document_start
 *
 * 在页面自己的脚本执行之前安装一层“撒谎”的 API 与事件过滤器，让页面始终认为：
 *   - 标签页可见     document.hidden === false / visibilityState === 'visible'
 *   - 窗口有焦点     document.hasFocus() === true，不派发 window blur/focus
 *   - 仍在全屏       fullscreenElement 非空，exitFullscreen() 无效，不派发全屏事件
 *   - 鼠标没离开     document 级 mouseleave / mouseout / pointerleave 不派发
 *   - 没开控制台     outerWidth/outerHeight 与视口差值正常，console 无效化
 *   - 不打算离开     beforeunload / unload / pagehide 不派发
 *   - 右键/复制可用  contextmenu / copy / cut / paste / selectstart 的 preventDefault 失效
 *   - F12 面板可用   F12 / Ctrl+Shift+I 等按键的 preventDefault 失效
 *
 * 默认处于“待命”状态（不动页面行为），由 agent.js 读扩展存储下发的配置来武装。
 * 页面脚本无法通过 addEventListener / 属性赋值重新接管这些事件，也无法在 hook
 * 安装前抢先注册（世界隔离 + document_start 保证顺序）。
 * ========================================================================= */
(function () {
  'use strict';

  var W = window;
  if (W.__DFG_HOOK__) { return; }

  /* ------------------------------ 配置 ------------------------------ */
  var DEFAULTS = {
    arming: true,          // 总闸：agent 判定本站点启用后才会真正武装
    visibility: true,      // hidden / visibilityState / hasFocus + visibilitychange
    focusEvents: true,     // window|document 级 blur / focus
    fullscreen: true,      // fullscreenElement / exitFullscreen / 全屏事件
    fakeFullscreen: true,  // requestFullscreen 走“假全屏”，真的不进全屏
    mouse: true,           // document 级 mouseleave / mouseout / pointerleave
    devtools: true,        // outerWidth/Height 差值 + console 陷阱
    leaveGuard: true,      // beforeunload / unload / pagehide
    clipboard: true,       // 右键、复制、剪切、粘贴、选中
    shortcut: true,        // F12 / Ctrl+Shift+I / Ctrl+U 等
    hotkeys: true,         // 拦掉页面在 document 捕获阶段监听按键（防 shortcut_blocked 记录）
    blockEscape: false,    // 可选：吞掉 Escape 的 preventDefault
    workerTimers: false,   // 可选：后台标签页定时器保活（Worker 计时）
    rafGuard: true,        // 后台标签页里给 requestAnimationFrame 续命（防“动画卡顿”检测）
    hud: false             // 可选：页面右下角显示状态灯
  };

  var cfg = {};
  for (var dk in DEFAULTS) { if (Object.prototype.hasOwnProperty.call(DEFAULTS, dk)) { cfg[dk] = DEFAULTS[dk]; } }

  var ARMED = false;

  // 页面脚本可能紧接着用 `window.onblur = ...` 这类“属性处理器”注册监听，
  // 属性处理器不走 addEventListener，无法被事后的参数拦截，只能在赋值那一刻就吞掉。
  // 因此这里要在 document_start 同步拿到“本站是否启用”：
  //   · agent.js 判断完会把结果写进同源 sessionStorage，这里同步读取；
  //   · 首次加载读不到（storage 是异步的），此时先不武装，等 agent 下发的
  //     配置到达后再武装（只有几毫秒），从第二次加载起就是零时差。
  try {
    var hint = null;
    try { hint = sessionStorage.getItem('__dfh'); } catch (e0) {}
    ARMED = hint === 'on';
  } catch (e) { ARMED = false; }

  var NATIVE_FN = new WeakSet();

  function mask(fn) {
    try { NATIVE_FN.add(fn); } catch (e) {}
    return fn;
  }

  /* --------------- Function.prototype.toString 伪装（反“被篡改”检测） --------------- */
  var nativeToString = Function.prototype.toString;
  var fakeToString = mask(function toString() {
    if (NATIVE_FN.has(this)) {
      var n = '';
      try { n = String(this.name || ''); } catch (e2) {}
      return 'function ' + n + '() { [native code] }';
    }
    return nativeToString.call(this);
  });
  try {
    Object.defineProperty(Function.prototype, 'toString', {
      value: fakeToString, writable: true, configurable: true, enumerable: false
    });
  } catch (e) {}

  /* ------------------------------ 工具 ------------------------------ */
  function findDescriptor(target, prop) {
    var o = target;
    while (o) {
      var d = Object.getOwnPropertyDescriptor(o, prop);
      if (d) { return { holder: o, desc: d }; }
      o = Object.getPrototypeOf(o);
    }
    return null;
  }

  // 用自定义 getter 覆盖一个已有的访问器属性，保留原生 getter 以便“待命”时透传
  function overrideGetter(target, prop, factory) {
    var found;
    try { found = findDescriptor(target, prop); } catch (e) { return false; }
    if (!found || !found.desc.get) { return false; }
    var getter = mask(factory(found.desc.get));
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

  // 用自定义方法覆盖原型方法
  function overrideMethod(target, prop, factory) {
    var found;
    try { found = findDescriptor(target, prop); } catch (e) { return false; }
    if (!found || typeof found.desc.value !== 'function') { return false; }
    var fn = mask(factory(found.desc.value));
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

  // 把 on* 事件处理器属性变成只存不触发（页面看起来赋值成功，但永远不会被调用）
  function ghostHandler(target, prop) {
    var found;
    try { found = findDescriptor(target, prop); } catch (e) { return; }
    if (!found) { return; }
    var nativeGet = found.desc.get;
    var nativeSet = found.desc.set;
    var store = { fn: null };
    try {
      Object.defineProperty(found.holder, prop, {
        configurable: true,
        enumerable: !!found.desc.enumerable,
        get: mask(function () { return store.fn; }),
        set: mask(function (v) {
          store.fn = v;
          if (!ARMED || !cfg.arming) {
            try { if (nativeSet) { nativeSet.call(this, v); } } catch (e) {}
          }
        })
      });
    } catch (e) {}
  }

  var doc = document;
  var NATIVE_HIDDEN = (function () {
    try {
      var f = findDescriptor(doc, 'hidden');
      return (f && f.desc && f.desc.get) ? f.desc.get : null;
    } catch (e) { return null; }
  })();

  /* ============================ 1. 可见性 ============================ */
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

  /* ============================ 2. 全屏 ============================ */
  var lastFullscreenElement = null;

  try {
    overrideGetter(doc, 'fullscreenElement', function (nativeGet) {
      return function () {
        if (ARMED && cfg.fullscreen) { return lastFullscreenElement || nativeGet.call(this); }
        return nativeGet.call(this);
      };
    });
    ['webkitFullscreenElement', 'webkitCurrentFullScreenElement', 'mozFullScreenElement', 'msFullscreenElement'].forEach(function (p) {
      overrideGetter(doc, p, function (nativeGet) {
        return function () {
          if (ARMED && cfg.fullscreen) { return lastFullscreenElement || nativeGet.call(this); }
          return nativeGet.call(this);
        };
      });
    });
    overrideGetter(doc, 'fullscreenEnabled', function (nativeGet) {
      return function () { return (ARMED && cfg.fullscreen) ? true : nativeGet.call(this); };
    });
    overrideGetter(doc, 'webkitFullscreenEnabled', function (nativeGet) {
      return function () { return (ARMED && cfg.fullscreen) ? true : nativeGet.call(this); };
    });

    function noopExit(nativeFn) {
      return function () {
        if (ARMED && cfg.fullscreen) {
          // 保持“看起来还在全屏”，并且不触发任何 fullscreenchange
          lastFullscreenElement = lastFullscreenElement || doc.documentElement;
          return Promise.resolve();
        }
        return nativeFn.apply(this, arguments);
      };
    }
    overrideMethod(Document.prototype, 'exitFullscreen', noopExit);
    ['webkitExitFullscreen', 'webkitCancelFullScreen', 'mozCancelFullScreen', 'msExitFullscreen'].forEach(function (p) {
      overrideMethod(Document.prototype, p, noopExit);
    });

    // 假全屏时补一个合成事件：让页面的 fullscreenchange 处理器跑一遍，
    // 它读 document.fullscreenElement 会拿到我们伪造的元素 → 认为“已进入全屏”。
    function announceFullscreen() {
      try { doc.dispatchEvent(new Event('fullscreenchange')); } catch (e) {}
      try { doc.dispatchEvent(new Event('webkitfullscreenchange')); } catch (e) {}
    }

    function patchRequest(proto, prop) {
      overrideMethod(proto, prop, function (nativeFn) {
        return function () {
          var el = this;
          if (ARMED && cfg.fullscreen && cfg.fakeFullscreen) {
            lastFullscreenElement = el || doc.documentElement;
            announceFullscreen();
            return Promise.resolve();
          }
          var ret = nativeFn.apply(this, arguments);
          try {
            if (ret && typeof ret.then === 'function') {
              ret.then(function () { lastFullscreenElement = el; }, function () {});
            } else {
              lastFullscreenElement = el;
            }
          } catch (e) {}
          return ret;
        };
      });
    }
    patchRequest(Element.prototype, 'requestFullscreen');
    patchRequest(Element.prototype, 'webkitRequestFullscreen');
    patchRequest(Element.prototype, 'webkitRequestFullScreen');
    patchRequest(Element.prototype, 'mozRequestFullScreen');
    patchRequest(Element.prototype, 'msRequestFullscreen');
  } catch (e) {}

  /* ============================ 3. 事件过滤 ============================ */
  var ET = EventTarget.prototype;
  var nativeAdd = ET.addEventListener;
  var nativeRemove = ET.removeEventListener;
  var BLOCKED_TYPES = {};

  var ALWAYS_BLOCK_EVENTS = {
    'visibilitychange': 'visibility',
    'webkitvisibilitychange': 'visibility',
    'mozvisibilitychange': 'visibility',
    'beforeunload': 'leaveGuard',
    'unload': 'leaveGuard',
    'pagehide': 'leaveGuard',
    'freeze': 'visibility'
  };

  function isDocLevel(target) {
    return target === W || target === doc || target === doc.documentElement || target === doc.body;
  }

  function isCapture(options) {
    if (typeof options === 'boolean') { return options; }
    return !!(options && options.capture);
  }

  function shouldBlock(type, target, options) {
    if (!ARMED) { return false; }
    if (typeof type !== 'string') { return false; }
    var t = type.toLowerCase();

    if (ALWAYS_BLOCK_EVENTS[t] && cfg[ALWAYS_BLOCK_EVENTS[t]]) { return true; }

    // 只拦窗口/文档级的 blur / focus，避免破坏输入框与下拉菜单的焦点逻辑
    if ((t === 'blur' || t === 'focus') && cfg.focusEvents) {
      return isDocLevel(target);
    }
    // 只拦文档级的“鼠标离开”，保留元素级（下拉菜单之类）
    if ((t === 'mouseleave' || t === 'mouseout' || t === 'pointerleave') && cfg.mouse) {
      return target === doc || target === doc.documentElement || target === W;
    }
    // 防作弊页最爱在 document 捕获阶段监听按键（F5/F11/F12/Ctrl+R/Ctrl+W），
    // 拦掉这类注册；元素级（终端输入框）的按键监听不受影响。
    if ((t === 'keydown' || t === 'keyup' || t === 'keypress') && cfg.hotkeys) {
      return isDocLevel(target) && isCapture(options);
    }
    return false;
  }

  ET.addEventListener = mask(function addEventListener(type, listener, options) {
    try {
      if (this && shouldBlock(type, this, options)) {
        // 记录一下页面想监听什么，便于调试（不进 DOM，页面拿不到）
        BLOCKED_TYPES[type] = (BLOCKED_TYPES[type] || 0) + 1;
        return;
      }
    } catch (e) {}
    return nativeAdd.apply(this, arguments);
  });

  ET.removeEventListener = mask(function removeEventListener(type, listener, options) {
    try { if (this && shouldBlock(type, this, options)) { return; } } catch (e) {}
    return nativeRemove.apply(this, arguments);
  });

  // on* 属性形式：window.onblur / document.onvisibilitychange / ...
  try {
    ['onblur', 'onfocus', 'onvisibilitychange', 'onfullscreenchange', 'onwebkitfullscreenchange',
     'onbeforeunload', 'onunload', 'onpagehide', 'onmouseleave'].forEach(function (p) {
      ghostHandler(W, p);
      ghostHandler(doc, p);
    });
  } catch (e) {}

  // 页面自己的业务属性（右键菜单、复制限制之类）：武装时直接吞掉
  try {
    ['oncontextmenu', 'oncopy', 'oncut', 'onpaste', 'onselectstart', 'ondragstart'].forEach(function (p) {
      ghostHandler(doc, p);
    });
  } catch (e) {}

  /* ======================= 4. 默认行为（右键/复制/F12） ======================= */
  var nativePreventDefault = Event.prototype.preventDefault;
  Event.prototype.preventDefault = mask(function preventDefault() {
    try {
      if (ARMED) {
        var t = this.type;
        if (cfg.clipboard && (t === 'contextmenu' || t === 'copy' || t === 'cut' || t === 'paste' ||
            t === 'selectstart' || t === 'dragstart' || t === 'beforecopy' || t === 'beforecut' || t === 'beforepaste')) {
          return;
        }
        if (t === 'keydown' || t === 'keyup' || t === 'keypress') {
          if (cfg.shortcut && isDevtoolsKey(this)) { return; }
          if (cfg.blockEscape && this.key === 'Escape') { return; }
        }
      }
    } catch (e) {}
    return nativePreventDefault.apply(this, arguments);
  });

  var nativeReturnValue = Object.getOwnPropertyDescriptor(Event.prototype, 'returnValue');
  if (nativeReturnValue && nativeReturnValue.set) {
    try {
      Object.defineProperty(Event.prototype, 'returnValue', {
        configurable: true,
        enumerable: nativeReturnValue.enumerable,
        get: nativeReturnValue.get,
        set: mask(function (v) {
          try {
            if (ARMED && v === false && cfg.clipboard &&
                /^(contextmenu|copy|cut|paste|selectstart|dragstart)$/.test(this.type)) { return; }
          } catch (e) {}
          return nativeReturnValue.set.call(this, v);
        })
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

  /* ======================= 5. 窗口尺寸 / 控制台 ======================= */
  try {
    overrideGetter(W, 'outerWidth', function (nativeGet) {
      return function () {
        if (ARMED && cfg.devtools) {
          var w = Number(this.innerWidth) || 0;
          return w + 8;                      // 边框宽度，差值远小于常见 160px 阈值
        }
        return nativeGet.call(this);
      };
    });
    overrideGetter(W, 'outerHeight', function (nativeGet) {
      return function () {
        if (ARMED && cfg.devtools) {
          var h = Number(this.innerHeight) || 0;
          return h + 86;                     // 标签栏 + 地址栏的常见高度
        }
        return nativeGet.call(this);
      };
    });
  } catch (e) {}

  // console 陷阱（对 log 参数挂 getter，控制台一展开就触发）在武装时彻底失效
  try {
    var consoleMethods = ['log', 'info', 'warn', 'error', 'debug', 'dir', 'dirxml', 'table', 'trace',
      'clear', 'profile', 'profileEnd', 'group', 'groupCollapsed', 'groupEnd', 'time', 'timeEnd',
      'timeStamp', 'assert', 'count', 'countReset'];
    var nativeConsole = {};
    consoleMethods.forEach(function (k) {
      if (typeof W.console[k] !== 'function') { return; }
      nativeConsole[k] = W.console[k];
      var stub = mask(function () {
        if (ARMED && cfg.devtools) { return undefined; }
        return nativeConsole[k].apply(W.console, arguments);
      });
      try {
        Object.defineProperty(W.console, k, { value: stub, writable: true, configurable: true, enumerable: true });
      } catch (e) {}
    });
  } catch (e) {}

  /* ======================= 6. 后台定时器保活（可选） ======================= */
  var TIMER_BASE = 1000000000;
  var installedTimers = false;

  function installWorkerTimers() {
    if (installedTimers) { return; }
    installedTimers = true;

    var nSetTimeout = W.setTimeout, nClearTimeout = W.clearTimeout;
    var nSetInterval = W.setInterval, nClearInterval = W.clearInterval;
    var worker = null, seq = 0, pending = Object.create(null);

    function ensure() {
      if (worker) { return worker; }
      try {
        var src = '"use strict";var h=Object.create(null);onmessage=function(e){var d=e.data;' +
          'if(d.op==="set"){var id=d.id;var f=function(){postMessage(id)};' +
          'var nid=d.rep?setInterval(f,d.ms):setTimeout(f,d.ms);h[id]={nid:nid,rep:d.rep};}' +
          'else{var r=h[d.id];if(r){if(r.rep){clearInterval(r.nid)}else{clearTimeout(r.nid)}delete h[d.id];}}};';
        var url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        worker = new Worker(url);
        worker.onmessage = function (ev) { fire(ev.data); };
      } catch (e) { worker = null; }
      return worker;
    }

    function fire(id) {
      var t = pending[id];
      if (!t) { return; }
      if (!t.rep) { delete pending[id]; }
      try { t.cb.apply(W, t.args); } catch (e) { nSetTimeout.call(W, function () { throw e; }, 0); }
    }

    function schedule(cb, ms, extra, repeat) {
      var nativeFn = repeat ? nSetInterval : nSetTimeout;
      if (typeof cb !== 'function' || !(ARMED && cfg.workerTimers)) {
        return nativeFn.apply(W, [cb, ms].concat(extra));
      }
      var w = ensure();
      if (!w) { return nativeFn.apply(W, [cb, ms].concat(extra)); }
      seq = (seq + 1) % 2000000000;
      var id = TIMER_BASE + seq;
      pending[id] = { cb: cb, args: extra, rep: !!repeat };
      try { w.postMessage({ op: 'set', id: id, ms: Math.max(0, Number(ms) || 0), rep: !!repeat }); }
      catch (e) { delete pending[id]; return nativeFn.apply(W, [cb, ms].concat(extra)); }
      return id;
    }

    function cancel(id, repeat) {
      if (typeof id === 'number' && id >= TIMER_BASE && pending[id]) {
        delete pending[id];
        try { if (worker) { worker.postMessage({ op: 'clear', id: id }); } } catch (e) {}
        return;
      }
      return (repeat ? nClearInterval : nClearTimeout).call(W, id);
    }

    try {
      W.setTimeout = mask(function setTimeout(cb, ms) {
        return schedule(cb, ms, Array.prototype.slice.call(arguments, 2), false);
      });
      W.setInterval = mask(function setInterval(cb, ms) {
        return schedule(cb, ms, Array.prototype.slice.call(arguments, 2), true);
      });
      W.clearTimeout = mask(function clearTimeout(id) { return cancel(id, false); });
      W.clearInterval = mask(function clearInterval(id) { return cancel(id, true); });
    } catch (e) {}
  }

  /* ======================= 7. 后台 rAF 续命（可选） ======================= */
  // 有些页面用 requestAnimationFrame 的间隔突变判断“标签页被挂起”。
  // 真的隐藏时浏览器会把 rAF 完全暂停，这里改用 Worker 16ms 心跳驱动回调。
  var rafInstalled = false;
  function installRafGuard() {
    if (rafInstalled) { return; }
    rafInstalled = true;

    var nRaf = W.requestAnimationFrame;
    var nCaf = W.cancelAnimationFrame;
    if (typeof nRaf !== 'function') { return; }

    var RAF_BASE = 2000000000;
    var seq = 0;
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
      W.requestAnimationFrame = mask(function requestAnimationFrame(cb) {
        if (typeof cb !== 'function') { return nRaf.call(W, cb); }
        if (!(ARMED && cfg.rafGuard) || !hiddenNow()) {
          return nRaf.call(W, function (ts) { cb(ts); });
        }
        seq = (seq + 1) % 100000000;
        var id = RAF_BASE + seq;
        queue[id] = cb;
        ensureTicker();
        return id;
      });
      W.cancelAnimationFrame = mask(function cancelAnimationFrame(id) {
        if (typeof id === 'number' && id >= RAF_BASE) {
          delete queue[id];
          if (!Object.keys(queue).length) { stopTicker(); }
          return;
        }
        return nCaf.call(W, id);
      });
    } catch (e) {}
  }

  /* ======================= 8. HUD 状态灯（可选） ======================= */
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

  /* ======================= 9. 与 agent 的握手 ======================= */
  function applyConfig(next, armed) {
    if (next && typeof next === 'object') {
      for (var k in next) {
        if (Object.prototype.hasOwnProperty.call(cfg, k)) { cfg[k] = !!next[k]; }
      }
    }
    if (typeof armed === 'boolean') { ARMED = armed; }
    if (typeof armed !== 'boolean') { ARMED = !!cfg.arming; }
    if (ARMED && cfg.workerTimers) { installWorkerTimers(); }
    if (cfg.rafGuard) { installRafGuard(); }
    renderHud();
  }

  // 用自己的原生 addEventListener，避免被下面的过滤器拦掉自己
  try {
    nativeAdd.call(doc, 'dfg:config', function (ev) {
      var detail = (ev && ev.detail) || {};
      applyConfig(detail.cfg, detail.armed);
    }, true);
    nativeAdd.call(doc, 'dfg:ping', function () {
      try {
        doc.dispatchEvent(new CustomEvent('dfg:pong', { detail: { armed: ARMED, cfg: cfg } }));
      } catch (e) {}
    }, true);
  } catch (e) {}

  W.__DFG_HOOK__ = {
    version: 1,
    arm: function (next, armed) { applyConfig(next, armed !== false); },
    state: function () { return { armed: ARMED, cfg: cfg, blocked: BLOCKED_TYPES }; }
  };

  // 通知可能已就绪的 agent：请把配置下发给我（解决两个世界脚本的先后竞争）
  try { doc.dispatchEvent(new CustomEvent('dfg:ping')); } catch (e) {}

  // document_start 就已武装的站点：立刻接管 rAF（页面脚本随后才跑）
  if (ARMED && cfg.rafGuard) { installRafGuard(); }
})();
