/* 开发用：在 Node 里用一个假 DOM 跑一遍 hook.js，验证 v2 的行为与“不可探测性”。
   用法：node tools/hook-smoke.js  （只用于自测，不参与扩展运行） */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '..', 'src', 'hook.js');
const code = fs.readFileSync(SRC, 'utf8');

const KEYS = [
  'visibility', 'focusEvents', 'fullscreen', 'fakeFullscreen',
  'mouse', 'devtools', 'leaveGuard', 'clipboard',
  'shortcut', 'hotkeys', 'blockEscape', 'workerTimers',
  'rafGuard', 'hud', 'pointerLock', 'exposeApi',
  'fsEvent'
];

const BASE_CFG = {
  visibility: true, focusEvents: true, fullscreen: true, fakeFullscreen: true, fsEvent: true,
  mouse: true, devtools: true, leaveGuard: true, clipboard: true,
  shortcut: true, hotkeys: true, blockEscape: false, workerTimers: true,
  rafGuard: true, hud: false, pointerLock: true, exposeApi: false
};

/* 与 src/agent.js 的 packMarker 一致：v2 marker = 'dg' + hex(字节 XOR 表)，
   字节 = [版本, 武装位, 模块高位, 模块低位, 校验]。 */
const MARKER_XOR = [0x6d, 0x1f, 0x93, 0x2a, 0xa7];
function pack(cfg, armed) {
  const groups = [0, 0, 0];
  KEYS.forEach((k, i) => { if (cfg[k]) groups[i >> 3] |= (1 << (i & 7)); });
  const bytes = [3, armed ? 1 : 0, groups[0] & 0xff, groups[1] & 0xff, groups[2] & 0xff];
  let sum = 0;
  for (const b of bytes) sum = (sum * 31 + b) & 0xff;
  bytes.push(sum);
  let out = 'dg';
  bytes.forEach((b, i) => {
    out += ('0' + ((b ^ MARKER_XOR[i % MARKER_XOR.length]) & 0xff).toString(16)).slice(-2);
  });
  return out;
}

/* v2（16 位，1.4.2 写出来的）：用来验证旧值仍能被认领 */
function packV2(cfg, armed) {
  let lo = 0, hi = 0;
  KEYS.forEach((k, i) => {
    if (!cfg[k] || i > 15) return;
    if (i < 8) lo |= (1 << i); else hi |= (1 << (i - 8));
  });
  const bytes = [2, armed ? 1 : 0, lo & 0xff, hi & 0xff];
  let sum = 0;
  for (const b of bytes) sum = (sum * 31 + b) & 0xff;
  bytes.push(sum);
  let out = 'dg';
  bytes.forEach((b, i) => {
    out += ('0' + ((b ^ MARKER_XOR[i % MARKER_XOR.length]) & 0xff).toString(16)).slice(-2);
  });
  return out;
}

/* 旧格式：'1' + 16 位（可带 |token）。升级过渡期必须继续认。 */
function packLegacy(cfg, armed) {
  let s = armed ? '1' : '0';
  for (const k of KEYS) s += cfg[k] ? '1' : '0';
  return s + '|a1b2c3d4';
}

/* ----------------------------- 假 DOM 工厂 -----------------------------
   每个 build() 都生成一套全新的原型链 —— 真实浏览器里每个 realm 也是独立的，
   共用原型会让上一次构建打的补丁（闭包里带着上份 ARMED）污染下一次测试。 */
function makeDOM() {
  function invoke(fn, thisArg, ev) {
    if (typeof fn === 'function') return fn.call(thisArg, ev);
    if (fn && typeof fn.handleEvent === 'function') return fn.handleEvent(ev);
    return undefined;
  }

  class ET {
    constructor() { this.__l = []; }
    addEventListener(type, fn) {
      const opts = arguments[2];
      const capture = typeof opts === 'boolean' ? opts : !!(opts && opts.capture);
      const t = String(type);
      /* 原生 EventTarget 对相同 (type, callback, capture) 的重复注册是 no-op */
      if (this.__l.some((it) => it.type === t && it.fn === fn && it.capture === capture)) return;
      this.__l.push({ type: t, fn, opts, capture });
    }
    removeEventListener(type, fn) {
      const opts = arguments[2];
      const capture = typeof opts === 'boolean' ? opts : !!(opts && opts.capture);
      this.__l = this.__l.filter((it) => !(it.type === String(type) && it.fn === fn && it.capture === capture));
    }
    dispatchEvent(ev) {
      if (!ev.target) ev.target = this;
      for (const it of this.__l.slice()) {
        if (it.type !== ev.type) continue;
        invoke(it.fn, this, ev);
        const once = it.opts && it.opts !== true && it.opts.once;
        if (once) this.__l = this.__l.filter((x) => x !== it);
      }
      return !ev.defaultPrevented;
    }
    count(type) { return this.__l.filter((it) => it.type === type).length; }
  }

  class FakeEvent {
    constructor(type, init) {
      /* Chrome/Firefox 里 isTrusted 是 [LegacyUnforgeable]：实例自己的、不可配置的属性，
         改 Event.prototype 完全没用 —— 这里照样模拟（内部标志 + 不可配置访问器）。 */
      this.__trusted = false;
      Object.defineProperty(this, 'isTrusted', {
        configurable: false,
        enumerable: true,
        get: () => this.__trusted === true,
        set: undefined
      });
      this.type = String(type);
      this.defaultPrevented = false;
      this.__rv = true;
      if (init) Object.assign(this, init);
    }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() {}
  }
  /* 浏览器内部派发时 isTrusted 为 true（不可伪造的那个值只能由“引擎”改） */
  FakeEvent.prototype.__setTrusted = function () { this.__trusted = true; };
  Object.defineProperty(FakeEvent.prototype, 'returnValue', {
    configurable: true,
    get() { return this.__rv; },
    set(v) { this.__rv = v; }
  });

  class FakeCustomEvent extends FakeEvent {
    constructor(type, init) {
      super(type, init);
      this.detail = (init && init.detail) || null;
    }
  }

  class FakeElement extends ET {
    constructor() {
      super();
      this.__on = Object.create(null);
    }
    requestFullscreen() { return Promise.resolve(); }
    requestPointerLock() { return undefined; }
    attachShadow() { return new FakeElement(); }
    appendChild() {}
    contains(other) {
      if (!other) return false;
      let n = other;
      while (n) { if (n === this) return true; n = n.__parent; }
      return false;
    }
    matches(sel) { return this.__matches === sel; }
    querySelector() { return null; }
  }
  ['onmouseleave', 'onmouseout', 'onpointerleave', 'onpointerout', 'onblur', 'onfocus'].forEach((p) => {
    Object.defineProperty(FakeElement.prototype, p, {
      configurable: true,
      get() { return this.__on[p] || null; },
      set(v) { this.__on[p] = v; }
    });
  });

  const ON_PROPS = [
    'onvisibilitychange', 'onwebkitvisibilitychange', 'onmozvisibilitychange', 'onfreeze', 'onresume',
    'onblur', 'onfocus',
    'onfullscreenchange', 'onwebkitfullscreenchange', 'onmozfullscreenchange', 'onmsfullscreenchange',
    'onmouseleave', 'onmouseout', 'onpointerleave', 'onpointerout',
    'onbeforeunload', 'onunload', 'onpagehide',
    'onkeydown', 'onkeyup', 'onkeypress',
    'onpointerlockchange', 'onpointerlockerror'
  ];
  function addOnProps(proto) {
    for (const p of ON_PROPS) {
      Object.defineProperty(proto, p, {
        configurable: true,
        enumerable: true,
        get() { return this.__on ? (this.__on[p] || null) : null; },
        set(v) { if (!this.__on) this.__on = Object.create(null); this.__on[p] = v; }
      });
    }
  }

  class FakeDocument extends ET {
    constructor() {
      super();
      this.documentElement = new FakeElement();
      this.body = new FakeElement();
      this.body.__parent = this.documentElement;
      this.documentElement.__parent = this;
    }
    get hidden() { return this.__hidden !== false; }
    get visibilityState() { return 'hidden'; }
    get wasDiscarded() { return false; }
    get fullscreenElement() { return null; }
    get webkitFullscreenElement() { return null; }
    get webkitIsFullScreen() { return false; }
    get fullscreenEnabled() { return true; }
    get pointerLockElement() { return null; }
    hasFocus() { return false; }
    exitFullscreen() { return Promise.resolve(); }
    exitPointerLock() { return undefined; }
  }

  class FakeScreen {
    get width() { return 1920; }
    get height() { return 1080; }
    get availWidth() { return 1920; }
    get availHeight() { return 1040; }   // 有任务栏
    get availLeft() { return 0; }
    get availTop() { return 0; }
    get isExtended() { return true; }    // 默认“接了外接屏”，便于验证被压成 false
    get orientation() { return { type: 'landscape-primary', angle: 0 }; }
  }

  class FakeWindow extends ET {
    get innerWidth() { return 1200; }
    get innerHeight() { return 800; }
    get outerWidth() { return 1500; }
    get outerHeight() { return 1100; }
    get screenX() { return 40; }
    get screenY() { return 60; }
    get screenLeft() { return 40; }
    get screenTop() { return 60; }
    blur() { this.__blurred = true; }
  }

  class FakeStorage {
    constructor() { this.__m = new Map(); }
    get length() { return this.__m.size; }
    key(i) { const k = Array.from(this.__m.keys())[i]; return k === undefined ? null : k; }
    getItem(k) { const v = this.__m.get(String(k)); return v === undefined ? null : v; }
    setItem(k, v) {
      const key = String(k);
      this.__m.set(key, String(v));
      /* 真实 Storage 的 named property 行为：storage[key] 也能直接读到 */
      try { this[key] = String(v); } catch (e) {}
    }
    removeItem(k) {
      const key = String(k);
      this.__m.delete(key);
      try { delete this[key]; } catch (e) {}
    }
  }

  addOnProps(FakeWindow.prototype);
  addOnProps(FakeDocument.prototype);

  return { ET, FakeEvent, FakeCustomEvent, FakeElement, FakeDocument, FakeWindow, FakeStorage, FakeScreen };
}

/* ----------------------------- 沙箱 ----------------------------- */
function build(opts) {
  opts = opts || {};
  const D = makeDOM();
  const win = new D.FakeWindow();
  const doc = new D.FakeDocument();
  const storage = new D.FakeStorage();
  const calls = { log: 0, nativeTimeouts: 0, nativeIntervals: 0 };

  if (opts.marker) storage.setItem(opts.markerKey || '__vs', opts.marker);

  win.document = doc;
  win.screen = new D.FakeScreen();
  win.setTimeout = (fn, ms) => { calls.nativeTimeouts++; return global.setTimeout(fn, ms); };
  win.clearTimeout = (id) => global.clearTimeout(id);
  win.setInterval = (fn, ms) => { calls.nativeIntervals++; return global.setInterval(fn, ms); };
  win.clearInterval = (id) => global.clearInterval(id);
  win.requestAnimationFrame = () => 1;
  win.cancelAnimationFrame = () => {};
  win.requestIdleCallback = () => 1;
  win.cancelIdleCallback = () => {};
  win.performance = { now: () => 1000 };
  win.console = {
    log() { calls.log++; },
    info() {}, warn() {}, error() {}, debug() {}, dir() {}, table() {},
    trace() {}, clear() {}, group() {}, groupEnd() {}
  };

  const sandbox = {
    window: win,
    document: doc,
    Document: D.FakeDocument,
    Element: D.FakeElement,
    HTMLElement: D.FakeElement,
    EventTarget: D.ET,
    Event: D.FakeEvent,
    CustomEvent: D.FakeCustomEvent,
    Storage: D.FakeStorage,
    sessionStorage: storage,
    localStorage: new D.FakeStorage(),
    location: { host: opts.host || 'enabled.example', protocol: 'https:', href: 'https://enabled.example/' },
    console: win.console,
    performance: win.performance,
    screen: win.screen,
    crypto: require('node:crypto').webcrypto,
    Blob: class {},
    URL: { createObjectURL: () => 'blob:stub' },
    Worker: class { constructor() { this.onmessage = null; } postMessage() {} },
    setTimeout: (fn, ms) => global.setTimeout(fn, ms),
    clearTimeout: (id) => global.clearTimeout(id),
    setInterval: (fn, ms) => global.setInterval(fn, ms),
    clearInterval: (id) => global.clearInterval(id)
  };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(code, ctx, { filename: 'hook.js' });
  return { win, doc, storage, calls, ctx, sandbox, D };
}

/* ----------------------------- 断言 ----------------------------- */
let pass = 0;
let fail = 0;
function check(name, fn) {
  let ok = false;
  let extra = '';
  try {
    const r = fn();
    if (Array.isArray(r)) { ok = !!r[0]; extra = r[1] === undefined ? '' : String(r[1]); } else { ok = !!r; }
  } catch (e) { extra = e.message; }
  if (ok) { pass++; console.log('  \u2713 ' + name + (extra ? '  [' + extra + ']' : '')); }
  else { fail++; console.log('  \u2717 ' + name + (extra ? '  [' + extra + ']' : '')); }
}
function trusted(target, ev) { ev.__setTrusted(); return target.dispatchEvent(ev); }
function Ev(type, init) { return new FakeEventRef(type, init); }
let FakeEventRef = null;

console.log('== A. 已启用站点（同步 marker）==');
const A = build({ marker: pack(BASE_CFG, true) });
FakeEventRef = A.D.FakeEvent;

console.log('-- marker（不透明值，v3 = 17 位模块）--');
check('v3 marker 形如 dg+12 hex，不含可读位串', () => {
  const v = pack(BASE_CFG, true);
  return [/^dg[0-9a-f]{12}$/.test(v), v];
});
check('模块开关变化会改变 marker 值', () => {
  const off = Object.assign({}, BASE_CFG, { devtools: false });
  return [pack(off, true) !== pack(BASE_CFG, true)];
});
check('marker 值被篡改时校验失败、不武装', () => {
  const good = pack(BASE_CFG, true);
  const last = good.slice(-1) === '0' ? '1' : '0';
  const bad = good.slice(0, -1) + last;
  const X = build({ marker: bad });
  return [X.doc.hidden === true, bad];
});
check('v2 marker（16 位）仍能武装，新模块取默认值', () => {
  const V = build({ marker: packV2(BASE_CFG, true) });
  return [V.doc.hidden === false, packV2(BASE_CFG, true)];
});
check('旧格式 marker 仍能武装（升级兼容）', () => {
  const L = build({ marker: packLegacy(BASE_CFG, true) });
  return [L.doc.hidden === false, 'legacy'];
});
check('非 marker 键名（页面自埋）不会被认领', () => {
  const N = build({ marker: pack(BASE_CFG, true), markerKey: 'stalekey' });
  return [N.doc.hidden === true, 'stalekey'];
});
check('k<8hex> 键名仍会被认领', () => {
  const K = build({ marker: pack(BASE_CFG, true), markerKey: 'k1234abcd' });
  return [K.doc.hidden === false, 'k1234abcd'];
});
check('旧版短明文（8 位）仍能武装', () => {
  const E = build({ marker: '1' + '1'.repeat(8), markerKey: 'k1234abcd' });
  return [E.doc.hidden === false, '8-bit'];
});

check('document.hidden 为 false', () => A.doc.hidden === false);
check('visibilityState 为 visible', () => [A.doc.visibilityState === 'visible', A.doc.visibilityState]);
check('hasFocus() 为 true', () => A.doc.hasFocus() === true);
check('window.blur() 在武装时无效', () => {
  A.win.__blurred = false;
  A.win.blur();
  return [A.win.__blurred === false];
});
check('outerWidth = innerWidth + 8', () => [A.win.outerWidth - A.win.innerWidth === 8, A.win.outerWidth]);
/* 1.4.7：窗口坐标不再等假全屏才归零 —— 武装后（还没 requestFullscreen）就必须是 0 */
check('武装但未全屏时 screenX / screenY 已归零', () => [
  A.win.screenX === 0 && A.win.screenY === 0, String(A.win.screenX) + ',' + String(A.win.screenY)
]);
check('武装但未全屏时 screenLeft / screenTop 已归零', () => [
  A.win.screenLeft === 0 && A.win.screenTop === 0, String(A.win.screenLeft) + ',' + String(A.win.screenTop)
]);

console.log('-- 原生性伪装（v1 的指纹）--');
check('hidden getter 的 toString 带 "get "（与原生一致）', () => {
  const g = Object.getOwnPropertyDescriptor(A.D.FakeDocument.prototype, 'hidden');
  const s = String(g.get);
  return [s === 'function get hidden() { [native code] }', s];
});
check('hidden getter 的 name 为 "get hidden"', () => {
  const g = Object.getOwnPropertyDescriptor(A.D.FakeDocument.prototype, 'hidden');
  return [g.get.name === 'get hidden', g.get.name];
});
check('addEventListener.toString 为 native', () => {
  const s = String(A.D.ET.prototype.addEventListener);
  return [s === 'function addEventListener() { [native code] }', s];
});
check('addEventListener.length 与原生一致（2）', () => {
  const fd = Object.getOwnPropertyDescriptor(A.D.ET.prototype, 'addEventListener');
  return [fd.value.length === 2, 'len ' + fd.value.length];
});
check('hidden getter 没有 prototype（原生 DOM 访问器形状）', () => {
  const g = Object.getOwnPropertyDescriptor(A.D.FakeDocument.prototype, 'hidden').get;
  return [
    !Object.prototype.hasOwnProperty.call(g, 'prototype'),
    Object.getOwnPropertyNames(g).join(',')
  ];
});
check('addEventListener 没有 prototype 且不可 new（原生 DOM 方法形状）', () => {
  const fn = Object.getOwnPropertyDescriptor(A.D.ET.prototype, 'addEventListener').value;
  let threw = false;
  try { new fn(); } catch (e) { threw = true; }
  return [!Object.prototype.hasOwnProperty.call(fn, 'prototype') && threw];
});

console.log('-- 探针防护：页面自派发必须照常送达 --');
check('document 级 visibilitychange：合成事件送达', () => {
  let n = 0;
  A.doc.addEventListener('visibilitychange', () => { n++; });
  A.doc.dispatchEvent(Ev('visibilitychange'));
  return [n === 1, 'hits ' + n];
});
check('document 级 visibilitychange：真实事件被吞', () => {
  let n = 0;
  A.doc.addEventListener('visibilitychange', () => { n++; });
  trusted(A.doc, Ev('visibilitychange'));
  return [n === 0, 'hits ' + n];
});
check('window.onvisibilitychange 属性写法：合成送达 / 真实吞', () => {
  let n = 0;
  A.win.onvisibilitychange = () => { n++; };
  A.win.dispatchEvent(Ev('visibilitychange'));
  trusted(A.win, Ev('visibilitychange'));
  return [n === 1, 'hits ' + n];
});
check('属性写法不会双重触发（原生内联处理器必须保持关闭）', () => {
  let n = 0;
  A.doc.onvisibilitychange = () => { n++; };
  A.doc.dispatchEvent(Ev('visibilitychange'));
  return [n === 1, 'hits ' + n];
});
check('window blur：合成送达', () => {
  let n = 0;
  A.win.addEventListener('blur', () => { n++; });
  A.win.dispatchEvent(Ev('blur'));
  return [n === 1, 'hits ' + n];
});
check('window blur：真实吞', () => {
  let n = 0;
  A.win.addEventListener('blur', () => { n++; });
  trusted(A.win, Ev('blur'));
  return [n === 0, 'hits ' + n];
});
check('元素级 blur 完全不受影响', () => {
  const el = new A.D.FakeElement();
  let n = 0;
  el.addEventListener('blur', () => { n++; });
  trusted(el, Ev('blur'));
  return [n === 1, 'hits ' + n];
});
check('removeEventListener 能摘掉包装（合成也不再来）', () => {
  let n = 0;
  const fn = () => { n++; };
  A.doc.addEventListener('visibilitychange', fn);
  A.doc.removeEventListener('visibilitychange', fn);
  A.doc.dispatchEvent(Ev('visibilitychange'));
  return [n === 0, 'hits ' + n];
});
check('同一 listener 重复注册只触发一次（原生语义）', () => {
  let n = 0;
  function h() { n++; }
  A.doc.addEventListener('visibilitychange', h);
  A.doc.addEventListener('visibilitychange', h);
  A.doc.dispatchEvent(Ev('visibilitychange'));
  return [n === 1, 'hits ' + n];
});
check('removeEventListener 一次就能摘掉重复注册', () => {
  let n = 0;
  function h() { n++; }
  A.doc.addEventListener('visibilitychange', h);
  A.doc.addEventListener('visibilitychange', h);
  A.doc.removeEventListener('visibilitychange', h);
  A.doc.dispatchEvent(Ev('visibilitychange'));
  return [n === 0, 'hits ' + n];
});

console.log('-- hotkeys 只吞指定键 --');
check('普通 a 键真实事件照常送达 document 捕获监听', () => {
  let n = 0;
  A.doc.addEventListener('keydown', () => { n++; }, true);
  trusted(A.doc, Ev('keydown', { key: 'a' }));
  return [n === 1, 'hits ' + n];
});
check('F5 真实事件被吞（document 捕获）', () => {
  let n = 0;
  A.doc.addEventListener('keydown', () => { n++; }, true);
  trusted(A.doc, Ev('keydown', { key: 'F5' }));
  return [n === 0, 'hits ' + n];
});
check('Ctrl+R 真实事件被吞（document 捕获）', () => {
  let n = 0;
  A.doc.addEventListener('keydown', () => { n++; }, true);
  trusted(A.doc, Ev('keydown', { key: 'r', ctrlKey: true }));
  return [n === 0, 'hits ' + n];
});

console.log('-- 鼠标离开：只在“真的离开文档”时吞 --');
check('文档级 mouseout + relatedTarget=null（真实离开）被吞', () => {
  let n = 0;
  A.doc.addEventListener('mouseout', () => { n++; });
  trusted(A.doc, Ev('mouseout', { relatedTarget: null }));
  return [n === 0, 'hits ' + n];
});
check('文档级 mouseout + relatedTarget 在文档内 照常触发', () => {
  let n = 0;
  A.doc.addEventListener('mouseout', () => { n++; });
  const inner = new A.D.FakeElement();
  inner.__parent = A.doc.documentElement;
  trusted(A.doc, Ev('mouseout', { relatedTarget: inner }));
  return [n === 1, 'hits ' + n];
});
check('body 的 onmouseout 属性也被接管', () => {
  let n = 0;
  A.doc.body.onmouseout = () => { n++; };
  trusted(A.doc.body, Ev('mouseout', { relatedTarget: null }));
  return [n === 0, 'hits ' + n];
});

console.log('-- 全屏：状态、事件、isTrusted、:fullscreen 全自洽 --');
let fsSeen = null, fsPropCount = 0, fsGopdErr = null;
A.doc.addEventListener('fullscreenchange', function (e) {
  fsSeen = e.isTrusted;
  try { Object.getOwnPropertyDescriptor(e, 'isTrusted'); }
  catch (err) { fsGopdErr = err; }
});
A.doc.onfullscreenchange = function () { fsPropCount++; };
check('requestFullscreen 后 fullscreenElement 非空', () => {
  A.doc.documentElement.requestFullscreen();
  return [!!A.doc.fullscreenElement, String(A.doc.fullscreenElement)];
});
check('真实 fullscreenchange（用户按 Esc 等）被吞', () => {
  let n = 0;
  A.doc.addEventListener('fullscreenchange', () => { n++; });
  trusted(A.doc, Ev('fullscreenchange'));
  return [n === 0, 'hits ' + n];
});
check('exitFullscreen 后仍“在全屏”', () => [!!A.doc.fullscreenElement]);
check('documentElement.matches(":fullscreen") 为 true', () => [A.doc.documentElement.matches(':fullscreen') === true]);
check('假全屏时 innerWidth = screen.width', () => [A.win.innerWidth === 1920, String(A.win.innerWidth)]);
check('假全屏时 outerWidth = screen.width（不再是 +8）', () => [A.win.outerWidth === 1920, String(A.win.outerWidth)]);
check('假全屏时 screenX = 0', () => [A.win.screenX === 0, String(A.win.screenX)]);
check('武装时 screen.isExtended 压成 false', () => [A.win.screen.isExtended === false, String(A.win.screen.isExtended)]);
check('screen.isExtended 不受 fullscreen 模块开关影响', () => {
  const S = build({ marker: pack(Object.assign({}, BASE_CFG, { fullscreen: false }), true) });
  return [S.win.screen.isExtended === false, String(S.win.screen.isExtended)];
});
check('假全屏时 screenLeft = 0', () => [A.win.screenLeft === 0, String(A.win.screenLeft)]);
check('假全屏时 availWidth/Height 对齐主屏（无任务栏差）', () => [
  A.win.screen.availWidth === 1920 && A.win.screen.availHeight === 1080,
  A.win.screen.availWidth + 'x' + A.win.screen.availHeight
]);
check('假全屏时 availLeft/Top = 0', () => [A.win.screen.availLeft === 0 && A.win.screen.availTop === 0]);

const FE = build({ marker: pack(Object.assign({}, BASE_CFG, { fsEvent: false }), true) });
let feHits = 0;
FE.doc.addEventListener('fullscreenchange', () => { feHits++; });
check('fsEvent=false：requestFullscreen 仍设置 fullscreenElement', () => {
  FE.doc.documentElement.requestFullscreen();
  return [!!FE.doc.fullscreenElement];
});

console.log('-- 指针锁定 --');
check('requestPointerLock 后 pointerLockElement 非空', () => {
  A.doc.documentElement.requestPointerLock();
  return [!!A.doc.pointerLockElement, String(A.doc.pointerLockElement)];
});

console.log('-- 默认行为与自指纹 --');
check('真实 contextmenu 的 preventDefault 失效', () => {
  const e = Ev('contextmenu');
  e.__setTrusted();
  e.preventDefault();
  return [e.defaultPrevented === false];
});
check('合成 contextmenu 的 preventDefault 正常（页面自检不受影响）', () => {
  const e = Ev('contextmenu');
  e.preventDefault();
  return [e.defaultPrevented === true];
});
check('普通 click 的 preventDefault 正常', () => {
  const e = Ev('click');
  e.preventDefault();
  return [e.defaultPrevented === true];
});
check('真实 F12 的 preventDefault 失效', () => {
  const e = Ev('keydown', { key: 'F12' });
  e.__setTrusted();
  e.preventDefault();
  return [e.defaultPrevented === false];
});
check('合成 F12 的 preventDefault 正常', () => {
  const e = Ev('keydown', { key: 'F12' });
  e.preventDefault();
  return [e.defaultPrevented === true];
});
check('console.log 被无效化', () => {
  const n = A.calls.log;
  A.win.console.log('x');
  return [A.calls.log === n];
});
check('默认不存在 window.__DFG_HOOK__', () => [typeof A.win.__DFG_HOOK__ === 'undefined']);
check('sessionStorage 的 marker 对页面 getItem 不可见', () => [A.storage.getItem('__vs') === null]);
check('sessionStorage 的 marker 不计入 length / key()', () => [
  A.storage.length === 0 && A.storage.key(0) === null,
  'len ' + A.storage.length
]);
check('已知边界：named property（storage[key]）仍能直接读到 marker', () => [
  A.storage['__vs'] === pack(BASE_CFG, true),
  String(A.storage['__vs'])
]);
check('Object.getOwnPropertyNames(window) 里没有 dfg 痕迹', () => [
  Object.getOwnPropertyNames(A.win).every((k) => !/dfg/i.test(k)),
  Object.getOwnPropertyNames(A.win).join(',')
]);

console.log('== B. 没有 marker：不武装、不接受页面自武装 ==');
const B = build({ marker: null });
check('无 marker 时保持待命', () => B.doc.hidden === true);
check('未武装时窗口坐标保持原生（不碰不等于乱改）', () => [
  B.win.screenX === 40 && B.win.screenLeft === 40 && B.win.screen.isExtended === true,
  String(B.win.screenX) + '/' + String(B.win.screenLeft) + '/' + String(B.win.screen.isExtended)
]);
check('无 marker 时页面派发 dv:s 不会武装', () => {
  B.doc.dispatchEvent(new B.D.FakeCustomEvent('dv:s', { detail: { s: pack(BASE_CFG, true) } }));
  B.doc.dispatchEvent(new B.D.FakeCustomEvent('dv:s', { detail: { armed: true, cfg: BASE_CFG } }));
  return [B.doc.hidden === true && typeof B.win.__DFG_HOOK__ === 'undefined'];
});
check('无 marker 时 hook 不注册 dv:s 监听', () => [B.doc.count('dv:s') === 0, 'listeners ' + B.doc.count('dv:s')]);

const B2 = build({ marker: pack(Object.assign({}, BASE_CFG, { exposeApi: true }), true) });
check('已武装页：exposeApi 下 state() 可用', () => {
  const st = B2.win.__DFG_HOOK__ && B2.win.__DFG_HOOK__.state();
  return [!!st && st.armed === true, st && JSON.stringify(st.blocked)];
});
check('已武装页：dv:s 热更新（armed=false）解除武装并撤掉 API', () => {
  const cfg = Object.assign({}, BASE_CFG, { exposeApi: true });
  B2.doc.dispatchEvent(new B2.D.FakeCustomEvent('dv:s', { detail: { s: pack(cfg, false) } }));
  return [B2.doc.hidden === true && typeof B2.win.__DFG_HOOK__ === 'undefined'];
});
check('解除武装后 dv:s 监听被移除', () => [B2.doc.count('dv:s') === 0, 'listeners ' + B2.doc.count('dv:s')]);

console.log('== C. 未启用站点（marker=0）==');
const C = build({ marker: pack(BASE_CFG, false) });
check('marker=0：hidden 保持原生', () => C.doc.hidden === true);
check('marker=0：blur 监听原生注册（真实事件照常触发）', () => {
  let n = 0;
  C.win.addEventListener('blur', () => { n++; });
  trusted(C.win, Ev('blur'));
  return [n === 1, 'hits ' + n];
});
check('marker=0：window.blur() 保持原生', () => {
  C.win.__blurred = false;
  C.win.blur();
  return [C.win.__blurred === true];
});
check('marker=0：outerWidth 透传原生', () => [C.win.outerWidth === 1500, String(C.win.outerWidth)]);
check('marker=0：hook 不接管 onbeforeunload（不额外注册监听）', () => {
  C.win.onbeforeunload = function () { return 'sure?'; };
  return [C.win.count('beforeunload') === 0, 'listeners ' + C.win.count('beforeunload')];
});
check('武装站点：onbeforeunload 既不触发也不设置 returnValue', () => {
  let n = 0;
  A.win.onbeforeunload = function () { n++; return 'sure?'; };
  const ev = Ev('beforeunload');
  trusted(A.win, ev);
  return [n === 0 && ev.returnValue === true, 'hits ' + n + ' rv ' + ev.returnValue];
});
check('marker=0：hook 不改写 marker', () => [C.storage.getItem('__vs') === pack(BASE_CFG, false)]);

console.log('-- 计时器兼容：前台原生 / 后台 Worker 失败回退 --');
const F = build({ marker: pack(BASE_CFG, true) });
F.doc.__hidden = false;
let foregroundWorker = false;
F.sandbox.Worker = class {
  constructor() { foregroundWorker = true; this.onmessage = null; }
  postMessage() {}
};
const foregroundId = F.win.setTimeout(() => {}, 25);
check('页面可见时 setTimeout 走原生，不创建 Worker', () => [
  F.calls.nativeTimeouts === 1 && !foregroundWorker,
  'native=' + F.calls.nativeTimeouts + ' worker=' + foregroundWorker
]);
F.win.clearTimeout(foregroundId);

const T = build({ marker: pack(BASE_CFG, true) });
let brokenWorker = null;
T.sandbox.Worker = class {
  constructor() { brokenWorker = this; this.onmessage = null; this.onerror = null; this.terminated = false; }
  postMessage() {}
  terminate() { this.terminated = true; }
};
const fallbackId = T.win.setTimeout(() => {}, 25);
brokenWorker.onerror({ preventDefault() {} });
check('后台 Worker 被 CSP 拒绝后，等待中的任务转回原生计时器', () => [
  T.calls.nativeTimeouts === 1 && brokenWorker.terminated,
  'native=' + T.calls.nativeTimeouts + ' terminated=' + brokenWorker.terminated
]);
T.win.clearTimeout(fallbackId);

(async function () {
  /* fullscreenchange 现在是异步派发，等微任务跑完再断言 */
  await Promise.resolve();
  await Promise.resolve();
  check('合成 fullscreenchange 的 isTrusted 为 true（异步派发）', () => [fsSeen === true, String(fsSeen)]);
  check('document.onfullscreenchange 属性处理器会跑（异步派发）', () => [fsPropCount === 1, 'hits ' + fsPropCount]);
  check('isTrusted 的 getOwnPropertyDescriptor 不抛 TypeError', () => [fsGopdErr === null, fsGopdErr && fsGopdErr.message]);
  check('fsEvent=false：不补发 fullscreenchange', () => [feHits === 0, 'hits ' + feHits]);

  console.log(`\n结果：通过 ${pass} 项，失败 ${fail} 项`);
  process.exit(fail ? 1 : 0);
})();
