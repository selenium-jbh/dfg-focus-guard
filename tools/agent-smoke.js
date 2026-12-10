/* Agent 单测：在 Node 里用一个假 chrome.storage / localStorage 跑 src/agent.js，
   验证 marker 清理、v3 状态、通配符匹配与配置热更新。 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '..', 'src', 'agent.js');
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

const MARKER_XOR = [0x6d, 0x1f, 0x93, 0x2a, 0xa7];

function xorPack(bytes) {
  let out = 'dg';
  bytes.forEach((b, i) => {
    out += ('0' + ((b ^ MARKER_XOR[i % MARKER_XOR.length]) & 0xff).toString(16)).slice(-2);
  });
  return out;
}

function packV3(cfg, armed) {
  const groups = [0, 0, 0];
  KEYS.forEach((k, i) => { if (cfg[k]) groups[i >> 3] |= (1 << (i & 7)); });
  const bytes = [3, armed ? 1 : 0, groups[0] & 0xff, groups[1] & 0xff, groups[2] & 0xff];
  let sum = 0;
  for (const b of bytes) sum = (sum * 31 + b) & 0xff;
  bytes.push(sum);
  return xorPack(bytes);
}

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
  return xorPack(bytes);
}

function packLegacy(cfg, armed) {
  let s = armed ? '1' : '0';
  for (const k of KEYS) s += cfg[k] ? '1' : '0';
  return s + '|a1b2c3d4';
}

function makeStorage() {
  const m = new Map();
  return {
    get length() { return m.size; },
    key(i) { const k = Array.from(m.keys())[i]; return k === undefined ? null : k; },
    getItem(k) { const v = m.get(String(k)); return v === undefined ? null : v; },
    setItem(k, v) { m.set(String(k), String(v)); },
    removeItem(k) { m.delete(String(k)); },
    _m: m
  };
}

function run(opts) {
  opts = opts || {};
  const local = makeStorage();
  const session = makeStorage();
  const store = {
    global: true,
    sites: {},
    cfg: {},
    mkey: 'k1234abcd'
  };
  if (opts.store) Object.assign(store, opts.store);
  if (opts.local) Object.keys(opts.local).forEach((k) => local.setItem(k, opts.local[k]));
  if (opts.session) Object.keys(opts.session).forEach((k) => session.setItem(k, opts.session[k]));

  const events = [];
  const msgListeners = [];
  const changeListeners = [];
  const doc = {
    defaultView: {},
    addEventListener: function () {},
    dispatchEvent: function (ev) { events.push(ev); }
  };
  const win = { addEventListener: function () {}, document: doc };
  const chrome = {
    storage: {
      local: {
        get: function (k, cb) { cb(JSON.parse(JSON.stringify(store))); },
        set: function (o, cb) {
          Object.assign(store, o);
          changeListeners.forEach(function (fn) { try { fn(o, 'local'); } catch (e) {} });
          if (cb) { cb(); }
        }
      },
      onChanged: { addListener: function (fn) { changeListeners.push(fn); } }
    },
    runtime: { lastError: null, onMessage: { addListener: function (fn) { msgListeners.push(fn); } } }
  };

  const sandbox = {
    window: win,
    document: doc,
    localStorage: local,
    sessionStorage: session,
    location: { host: opts.host || 'enabled.example', protocol: opts.protocol || 'https:' },
    chrome: chrome,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    crypto: require('node:crypto').webcrypto,
    Uint8Array: Uint8Array,
    console: console
  };
  vm.runInContext(code, vm.createContext(sandbox), { filename: 'agent.js' });

  return {
    store: store,
    local: local,
    session: session,
    events: events,
    setCfg: function (cfg) { chrome.storage.local.set({ cfg: cfg }); },
    status: function () {
      let reply = null;
      msgListeners.forEach(function (fn) {
        try { fn({ type: 'dfg:status' }, null, function (r) { reply = r; }); } catch (e) {}
      });
      return reply;
    }
  };
}

let pass = 0, fail = 0;
function check(name, fn) {
  let ok = false, extra = '';
  try {
    const r = fn();
    if (Array.isArray(r)) { ok = !!r[0]; extra = r[1] === undefined ? '' : String(r[1]); }
    else { ok = !!r; }
  } catch (e) { extra = e.message; }
  if (ok) { pass++; console.log('  ✓ ' + name + (extra ? '  [' + extra + ']' : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  [' + extra + ']' : '')); }
}

console.log('== Agent: marker 清理 / 状态 / 通配符 ==');

const stale = packV3(BASE_CFG, false);
const current = packV3(BASE_CFG, true);
const R1 = run({
  store: { sites: { 'enabled.example': true }, mkey: 'k1234abcd' },
  local: {
    kdeadbeef: stale,
    k1234abcd: current,
    __vs: packLegacy(BASE_CFG, true),
    stalekey: '0' + '0'.repeat(16),
    k99999999: 'hello'
  },
  session: { kfeedface: stale }
});
check('清理 stale / legacy / session marker', () => [
  R1.local.getItem('kdeadbeef') === null &&
  R1.local.getItem('__vs') === null &&
  R1.session.getItem('kfeedface') === null
]);
check('保留页面自己的非 marker 数据', () => [
  R1.local.getItem('stalekey') === '0' + '0'.repeat(16) &&
  R1.local.getItem('k99999999') === 'hello'
]);
check('当前 mkey 被写成 v3', () => {
  const v = R1.local.getItem('k1234abcd');
  return [/^dg[0-9a-f]{12}$/.test(String(v)), v];
});
check('dfg:status 能识别 v3 marker', () => {
  const st = R1.status();
  return [!!st && st.markerArmed === true && st.marker === 14 && st.armed === false, st && JSON.stringify(st)];
});

/* 回归（1.4.4 曾无条件删除 __vs / __dfh）：页面拿这两个名字存自己的数据时不能被清掉 */
const R1b = run({
  store: { sites: { 'enabled.example': true }, mkey: 'k1234abcd' },
  local: { __vs: 'page-owned-value', __dfh: '12', k1234abcd: packV3(BASE_CFG, true) }
});
check('页面自有的 __vs / __dfh 不被清理', () => [
  R1b.local.getItem('__vs') === 'page-owned-value' && R1b.local.getItem('__dfh') === '12',
  R1b.local.getItem('__vs') + ' / ' + R1b.local.getItem('__dfh')
]);

/* 1.1 时代把开关写成 on/off，这类遗留仍要清掉 */
const R1c = run({
  store: { sites: { 'enabled.example': true }, mkey: 'k1234abcd' },
  local: { __vs: 'on', __dfh: 'off', k1234abcd: packV3(BASE_CFG, true) }
});
check('1.1 时代的 on/off 遗留会被清掉', () => [
  R1c.local.getItem('__vs') === null && R1c.local.getItem('__dfh') === null
]);

const R2 = run({
  store: { sites: { 'enabled.example': true }, mkey: 'k1234abcd' },
  local: { k1234abcd: current }
});
check('启动时已武装：status.armed = true', () => {
  const st = R2.status();
  return [!!st && st.armed === true && st.markerArmed === true, st && JSON.stringify(st)];
});

const R3 = run({
  store: { global: false, sites: { 'enabled.example': true }, mkey: 'k1234abcd' },
  local: { k1234abcd: current, kdeadbeef: stale, stalekey: 'x' },
  session: { kfeedface: stale }
});
check('未启用站点删掉所有 marker（保留非 marker 数据）', () => [
  R3.local.getItem('k1234abcd') === null &&
  R3.local.getItem('kdeadbeef') === null &&
  R3.session.getItem('kfeedface') === null &&
  R3.local.getItem('stalekey') === 'x'
]);

const R4 = run({
  store: { sites: { 'enabled.example': true }, mkey: 'k1234abcd' },
  local: { k1234abcd: packV2(BASE_CFG, true) }
});
check('v2 marker 升级成 v3，且不触发 dv:s', () => [
  (function () { const v = R4.local.getItem('k1234abcd'); return /^dg[0-9a-f]{12}$/.test(String(v)); })(),
  'events ' + R4.events.length
]);
check('v2 → v3 同配置不广播', () => [R4.events.length === 0, 'events ' + R4.events.length]);

const R5 = run({
  store: { sites: { 'enabled.example': true }, mkey: 'k1234abcd' },
  local: { k1234abcd: packLegacy(BASE_CFG, true) }
});
check('旧明文 marker 升级成 v3', () => {
  const v = R5.local.getItem('k1234abcd');
  return [/^dg[0-9a-f]{12}$/.test(String(v)), v];
});

const R6 = run({
  store: { sites: { 'enabled.example': true }, mkey: 'k1234abcd', cfg: {} },
  local: { k1234abcd: current }
});
R6.setCfg({ devtools: false });
check('配置变化触发一次 dv:s', () => {
  return [R6.events.length === 1 && R6.events[0].type === 'dv:s', 'events ' + R6.events.length];
});
check('配置变化后 marker 更新', () => {
  const v = R6.local.getItem('k1234abcd');
  return [v !== current && /^dg[0-9a-f]{12}$/.test(String(v)), v];
});

const R7 = run({
  store: { sites: { '*.example.com': true }, mkey: 'k1234abcd' },
  host: 'sub.example.com'
});
check('通配符命中子域并武装', () => {
  const st = R7.status();
  return [st.markerArmed === true, st && JSON.stringify(st)];
});
const R8 = run({
  store: { sites: { 'sub.example.com': false, '*.example.com': true }, mkey: 'k1234abcd' },
  host: 'sub.example.com'
});
check('精确 false 压过通配 true', () => {
  const st = R8.status();
  return [R8.local.getItem('k1234abcd') === null && st.markerArmed === false, st && JSON.stringify(st)];
});
const R9 = run({
  store: { sites: { '*.example.com': true }, mkey: 'k1234abcd' },
  host: 'sub.example.com:8080'
});
check('通配符忽略端口', () => {
  const st = R9.status();
  return [st.markerArmed === true, st && JSON.stringify(st)];
});
const R10 = run({
  store: { sites: { '*.example.com': true }, mkey: 'k1234abcd' },
  host: 'badexample.com'
});
check('通配符不误伤 badexample.com', () => {
  const st = R10.status();
  return [st.markerArmed === false, st && JSON.stringify(st)];
});

console.log('\n结果：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
