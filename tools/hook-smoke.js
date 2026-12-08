/* 开发用：在 Node 里用一个假 DOM 跑一遍 hook.js，验证补丁确实生效。
   用法：node dev/hook-smoke.js  （只用于自测，不参与扩展运行） */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '..', 'src', 'hook.js');
const code = fs.readFileSync(SRC, 'utf8');

/* ----------------------------- 假 DOM ----------------------------- */
class ET {}
ET.prototype.addEventListener = function (type, fn, opts) {
  (this.__l || (this.__l = [])).push([String(type), fn, opts]);
};
ET.prototype.removeEventListener = function (type, fn) {
  this.__l = (this.__l || []).filter((it) => !(it[0] === type && it[1] === fn));
};
ET.prototype.dispatchEvent = function (ev) {
  const list = (this.__l || []).slice();
  for (const [type, fn] of list) {
    if (type !== ev.type) continue;
    if (typeof fn === 'function') fn.call(this, ev);
    else if (fn && typeof fn.handleEvent === 'function') fn.handleEvent(ev);
  }
  return !ev.defaultPrevented;
};

class FakeEvent {
  constructor(type, init) {
    this.type = type;
    if (init) Object.assign(this, init);
    this.defaultPrevented = false;
    this.__rv = true;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() {}
}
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
  requestFullscreen() { return Promise.resolve(); }
  attachShadow() { return new FakeElement(); }
  appendChild() {}
}

class FakeDocument extends ET {
  constructor() {
    super();
    this.documentElement = new FakeElement();
    this.body = new FakeElement();
  }
  get hidden() { return true; }
  get visibilityState() { return 'hidden'; }
  get wasDiscarded() { return false; }
  get fullscreenElement() { return null; }
  get fullscreenEnabled() { return true; }
  hasFocus() { return false; }
  exitFullscreen() { return Promise.resolve(); }
}

class FakeWindow extends ET {
  get innerWidth() { return 1200; }
  get innerHeight() { return 800; }
  get outerWidth() { return 1500; }   // 原生值：差值 300（典型“控制台已打开”特征）
  get outerHeight() { return 1100; }
}

/* ----------------------------- 沙箱 ----------------------------- */
function build(host, hint) {
  const win = new FakeWindow();
  const doc = new FakeDocument();
  const calls = { log: 0, rAF: 0 };
  let rafId = 0;

  win.document = doc;
  win.setTimeout = (fn, ms) => win.setTimeout.native(fn, ms);
  win.setTimeout.native = (fn, ms) => global.setTimeout(fn, ms);
  win.clearTimeout = (id) => global.clearTimeout(id);
  win.setInterval = (fn, ms) => global.setInterval(fn, ms);
  win.clearInterval = (id) => global.clearInterval(id);
  win.requestAnimationFrame = () => ++rafId;
  win.cancelAnimationFrame = () => {};
  win.performance = { now: () => 1000 };
  win.console = {
    log() { calls.log++; },
    info() {}, warn() {}, error() {}, debug() {}, dir() {}, table() {},
    trace() {}, clear() {}, group() {}, groupEnd() {}
  };

  const sandbox = {
    window: win,
    document: doc,
    Document: FakeDocument,
    Element: FakeElement,
    EventTarget: ET,
    Event: FakeEvent,
    CustomEvent: FakeCustomEvent,
    location: { host, protocol: 'https:', href: `https://${host}/` },
    console: win.console,
    performance: win.performance,
    Blob: class {},
    URL: { createObjectURL: () => 'blob:stub' },
    Worker: class { constructor() { this.onmessage = null; } postMessage() {} },
    // agent 会用同源 sessionStorage 记下“本站是否启用”，hook 在 document_start 同步读它
    sessionStorage: {
      getItem: (k) => (k === '__dfh' ? (hint || null) : null),
      setItem: () => {},
      removeItem: () => {}
    },
    setTimeout: (fn, ms) => global.setTimeout(fn, ms),
    clearTimeout: (id) => global.clearTimeout(id),
    setInterval: (fn, ms) => global.setInterval(fn, ms),
    clearInterval: (id) => global.clearInterval(id)
  };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(code, ctx, { filename: 'hook.js' });
  return { win, doc, calls, ctx };
}

/* ----------------------------- 断言 ----------------------------- */
let pass = 0;
let fail = 0;
function check(name, fn) {
  let ok = false;
  let extra = '';
  try {
    const r = fn();
    if (Array.isArray(r)) { ok = r[0]; extra = r[1]; } else { ok = !!r; }
  } catch (e) { extra = e.message; }
  if (ok) { pass++; console.log('  \u2713 ' + name + (extra ? '  [' + extra + ']' : '')); }
  else { fail++; console.log('  \u2717 ' + name + (extra ? '  [' + extra + ']' : '')); }
}

console.log('== 已启用站点（sessionStorage 提示 on）==');
const A = build('enabled.example', 'on');

check('document.hidden 为 false', () => A.doc.hidden === false);
check('visibilityState 为 visible', () => [A.doc.visibilityState === 'visible', A.doc.visibilityState]);
check('hasFocus() 为 true', () => A.doc.hasFocus() === true);
check('outerWidth 伪造成 innerWidth+8', () => [A.win.outerWidth - A.win.innerWidth === 8, `${A.win.outerWidth}-${A.win.innerWidth}`]);
check('outerHeight 伪造成 innerHeight+86', () => [A.win.outerHeight - A.win.innerHeight === 86, `${A.win.outerHeight}-${A.win.innerHeight}`]);

const before = (A.doc.__l || []).length;
A.doc.addEventListener('visibilitychange', () => {});
A.win.addEventListener('blur', () => {});
const afterDoc = (A.doc.__l || []).length;
const afterWin = (A.win.__l || []).filter((it) => it[0] === 'blur').length;
check('document 级 visibilitychange 被拦下', () => [afterDoc === before, `listeners ${before}->${afterDoc}`]);
check('window 级 blur 被拦下', () => [afterWin === 0, `blur listeners ${afterWin}`]);

const input = new FakeElement();
const beforeInput = (input.__l || []).length;
input.addEventListener('blur', () => {});
check('元素级 blur 不受影响（输入框正常）', () => [(input.__l || []).length === beforeInput + 1]);

check('requestFullscreen 不改真实状态', () => {
  A.doc.documentElement.requestFullscreen();
  return [!!A.doc.fullscreenElement, String(A.doc.fullscreenElement)];
});
check('exitFullscreen 后仍“在全屏”', () => [!!A.doc.fullscreenElement]);

check('contextmenu 的 preventDefault 失效', () => {
  const e = new FakeEvent('contextmenu');
  e.preventDefault();
  return e.defaultPrevented === false;
});
check('普通 click 的 preventDefault 正常', () => {
  const e = new FakeEvent('click');
  e.preventDefault();
  return e.defaultPrevented === true;
});
check('F12 preventDefault 失效', () => {
  const e = new FakeEvent('keydown', { key: 'F12', ctrlKey: false, shiftKey: false });
  e.preventDefault();
  return e.defaultPrevented === false;
});
check('普通按键 preventDefault 正常', () => {
  const e = new FakeEvent('keydown', { key: 'a' });
  e.preventDefault();
  return e.defaultPrevented === true;
});

check('console.log 被无效化（防 getter 陷阱）', () => {
  const n = A.calls.log;
  A.win.console.log('x');
  return [A.calls.log === n, `calls ${n}->${A.calls.log}`];
});
check('toString 伪装成 native（页面所在 realm 视角）', () => {
  const s = vm.runInContext('Function.prototype.toString.call(document.hasFocus)', A.ctx);
  return [s.includes('[native code]'), s];
});
check('__DFG_HOOK__.state() 可用', () => {
  const st = A.win.__DFG_HOOK__.state();
  return [st.armed === true && st.blocked.visibilitychange >= 1, JSON.stringify(st.blocked)];
});

check('关掉开关后恢复原生行为', () => {
  A.doc.dispatchEvent(new FakeCustomEvent('dfg:config', { detail: { armed: false, cfg: {} } }));
  return [A.doc.hidden === true && A.doc.visibilityState === 'hidden'];
});

console.log('== 未启用站点 example.com ==');
const B = build('example.com', null);
check('默认不武装：hidden 保持原生', () => B.doc.hidden === true);
check('默认不武装：blur 监听正常注册', () => {
  B.win.addEventListener('blur', () => {});
  return (B.win.__l || []).some((it) => it[0] === 'blur');
});
check('默认不武装：outerWidth 透传原生', () => [B.win.outerWidth === 1500, String(B.win.outerWidth)]);

console.log('== 明确关闭的站点（sessionStorage 提示 off） ==');
const C = build('disabled.example', 'off');
check('off 提示下不武装', () => C.doc.hidden === true && C.doc.visibilityState === 'hidden');

console.log(`\n结果：通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
