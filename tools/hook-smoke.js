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
  'rafGuard', 'hud', 'pointerLock', 'exposeApi'
];

const BASE_CFG = {
  visibility: true, focusEvents: true, fullscreen: true, fakeFullscreen: true,
  mouse: true, devtools: true, leaveGuard: true, clipboard: true,
  shortcut: true, hotkeys: true, blockEscape: false, workerTimers: true,
  rafGuard: true, hud: false, pointerLock: true, exposeApi: false
};

function pack(cfg, armed) {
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
      this.__l.push({ type: String(type), fn, opts });
    }
    removeEventListener(type, fn) {
      this.__l = this.__l.filter((it) => !(it.type === String(type) && it.fn === fn));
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
    'onvisibilitychange', 'onwebkitvisibilitychange', 'onmozvisibilitychange', 'onfreeze',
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

  class FakeWindow extends ET {
    get innerWidth() { return 1200; }
    get innerHeight() { return 800; }
    get outerWidth() { return 1500; }
    get outerHeight() { return 1100; }
    get screenX() { return 40; }
    get screenY() { return 60; }
  }

  class FakeStorage {
    constructor() { this.__m = new Map(); }
    get length() { return this.__m.size; }
    key(i) { const k = Array.from(this.__m.keys())[i]; return k === undefined ? null : k; }
    getItem(k) { const v = this.__m.get(String(k)); return v === undefined ? null : v; }
    setItem(k, v) { this.__m.set(String(k), String(v)); }
    removeItem(k) { this.__m.delete(String(k)); }
  }

  addOnProps(FakeWindow.prototype);
  addOnProps(FakeDocument.prototype);

  return { ET, FakeEvent, FakeCustomEvent, FakeElement, FakeDocument, FakeWindow, FakeStorage };
}

/* ----------------------------- 沙箱 ----------------------------- */
function build(opts) {
  opts = opts || {};
  const D = makeDOM();
  const win = new D.FakeWindow();
  const doc = new D.FakeDocument();
  const storage = new D.FakeStorage();
  const calls = { log: 0, nativeTimeouts: 0, nativeIntervals: 0 };

  if (opts.marker) storage.setItem('__vs', opts.marker);

  win.document = doc;
  win.screen = { width: 1920, height: 1080 };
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

check('document.hidden 为 false', () => A.doc.hidden === false);
check('visibilityState 为 visible', () => [A.doc.visibilityState === 'visible', A.doc.visibilityState]);
check('hasFocus() 为 true', () => A.doc.hasFocus() === true);
check('outerWidth = innerWidth + 8', () => [A.win.outerWidth - A.win.innerWidth === 8, A.win.outerWidth]);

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
check('requestFullscreen 后 fullscreenElement 非空', () => {
  A.doc.documentElement.requestFullscreen();
  return [!!A.doc.fullscreenElement, String(A.doc.fullscreenElement)];
});
check('合成 fullscreenchange 的 isTrusted 为 true', () => {
  let seen = null;
  A.doc.addEventListener('fullscreenchange', (e) => { seen = e.isTrusted; });
  A.doc.documentElement.requestFullscreen();
  return [seen === true, String(seen)];
});
check('document.onfullscreenchange 属性处理器会跑（v1 的致命 bug）', () => {
  let n = 0;
  A.doc.onfullscreenchange = () => { n++; };
  A.doc.documentElement.requestFullscreen();
  return [n === 1, 'hits ' + n];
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

console.log('-- 指针锁定 --');
check('requestPointerLock 后 pointerLockElement 非空', () => {
  A.doc.documentElement.requestPointerLock();
  return [!!A.doc.pointerLockElement, String(A.doc.pointerLockElement)];
});

console.log('-- 默认行为与自指纹 --');
check('contextmenu 的 preventDefault 失效', () => {
  const e = Ev('contextmenu');
  e.preventDefault();
  return [e.defaultPrevented === false];
});
check('普通 click 的 preventDefault 正常', () => {
  const e = Ev('click');
  e.preventDefault();
  return [e.defaultPrevented === true];
});
check('F12 preventDefault 失效', () => {
  const e = Ev('keydown', { key: 'F12' });
  e.preventDefault();
  return [e.defaultPrevented === false];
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
check('Object.getOwnPropertyNames(window) 里没有 dfg 痕迹', () => [
  Object.getOwnPropertyNames(A.win).every((k) => !/dfg/i.test(k)),
  Object.getOwnPropertyNames(A.win).join(',')
]);

console.log('== B. 首次加载（异步下发配置）==');
const B = build({ marker: null });
check('无 marker 时保持待命', () => B.doc.hidden === true);
check('cfg 下发后立刻武装', () => {
  B.doc.dispatchEvent(new B.D.FakeCustomEvent('dv:s', { detail: { s: pack(BASE_CFG, true) } }));
  return [B.doc.hidden === false && B.doc.visibilityState === 'visible'];
});
check('exposeApi 打开后 __DFG_HOOK__.state() 可用', () => {
  const cfg = Object.assign({}, BASE_CFG, { exposeApi: true });
  B.doc.dispatchEvent(new B.D.FakeCustomEvent('dv:s', { detail: { s: pack(cfg, true) } }));
  const st = B.win.__DFG_HOOK__ && B.win.__DFG_HOOK__.state();
  return [!!st && st.armed === true, st && JSON.stringify(st.blocked)];
});
check('关掉后恢复正常（并撤掉调试接口）', () => {
  const cfg = Object.assign({}, BASE_CFG, { exposeApi: true });
  B.doc.dispatchEvent(new B.D.FakeCustomEvent('dv:s', { detail: { s: pack(cfg, false) } }));
  return [B.doc.hidden === true && typeof B.win.__DFG_HOOK__ === 'undefined'];
});

console.log('== C. 未启用站点 ==');
const C = build({ marker: pack(BASE_CFG, false) });
check('marker=0：hidden 保持原生', () => C.doc.hidden === true);
check('marker=0：blur 监听原生注册（真实事件照常触发）', () => {
  let n = 0;
  C.win.addEventListener('blur', () => { n++; });
  trusted(C.win, Ev('blur'));
  return [n === 1, 'hits ' + n];
});
check('marker=0：outerWidth 透传原生', () => [C.win.outerWidth === 1500, String(C.win.outerWidth)]);
check('marker=0：onbeforeunload 的返回值仍会写进 returnValue（原生语义保留）', () => {
  C.win.onbeforeunload = function () { return 'sure?'; };
  const ev = Ev('beforeunload');
  trusted(C.win, ev);
  return [ev.returnValue === 'sure?', String(ev.returnValue)];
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

console.log(`\n结果：通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
