/* 弹窗单测：用最小假 DOM / chrome 跑 ui/popup.js，验证通配符基础域名的
   默认值、可编辑、写入 sites、精确站点优先级。 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '..', 'ui', 'popup.js');
const code = fs.readFileSync(SRC, 'utf8');

class El {
  constructor(tag, doc) {
    this.tagName = tag;
    this._doc = doc;
    this.children = [];
    this.id = '';
    this.className = '';
    this.textContent = '';
    this.checked = false;
    this.value = '';
    this.disabled = false;
    this.type = '';
    this.href = '';
    this.style = {};
    this._listeners = {};
  }
  appendChild(c) {
    this.children.push(c);
    if (c && c.id && this._doc) { this._doc.elements.set(c.id, c); }
    return c;
  }
  addEventListener(type, fn) {
    (this._listeners[type] = this._listeners[type] || []).push(fn);
  }
  fire(type, ev) {
    (this._listeners[type] || []).forEach((fn) => fn.call(this, ev || { target: this }));
  }
  set innerHTML(v) { if (v === '') { this.children = []; } }
  get innerHTML() { return ''; }
}

function makeDoc() {
  const elements = new Map();
  const dom = {};
  const doc = {
    elements: elements,
    createElement: function (tag) { return new El(tag, doc); },
    getElementById: function (id) { return elements.get(id) || null; },
    addEventListener: function (type, fn) {
      (dom[type] = dom[type] || []).push(fn);
    },
    _fire: function (type) { (dom[type] || []).forEach(function (fn) { fn(); }); }
  };
  ['global', 'file-auto', 'site', 'wildcard', 'wildcard-base', 'wildcard-hint',
   'host', 'site-state', 'tab-state', 'dot', 'grid', 'reload', 'ver', 'check-update']
    .forEach(function (id) {
      var el = new El('div', doc);
      el.id = id;
      elements.set(id, el);
    });
  return doc;
}

function runPopup(tabUrl) {
  const doc = makeDoc();
  const store = { global: true, sites: {}, cfg: {}, fileAuto: true };
  const tabs = { reloaded: [], sent: [] };
  const chrome = {
    runtime: { getManifest: function () { return { version: '1.4.4' }; }, lastError: null },
    storage: {
      local: {
        get: function (k, cb) { cb(JSON.parse(JSON.stringify(store))); },
        set: function (o, cb) { Object.assign(store, o); if (cb) { cb(); } }
      }
    },
    tabs: {
      query: function (q, cb) { cb([{ id: 7, url: tabUrl }]); },
      sendMessage: function (id, msg, opts, cb) {
        tabs.sent.push({ id: id, msg: msg, opts: opts });
        if (cb) { cb({ ok: true, armed: true }); }
      },
      reload: function (id) { tabs.reloaded.push(id); }
    }
  };
  const ctx = {
    document: doc, chrome: chrome, URL: URL, console: console,
    setTimeout: setTimeout, Object: Object, JSON: JSON, Array: Array,
    String: String, Number: Number, Boolean: Boolean, Math: Math
  };
  vm.runInContext(code, vm.createContext(ctx), { filename: 'popup.js' });
  doc._fire('DOMContentLoaded');
  return { doc: doc, store: store, tabs: tabs };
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

console.log('== Popup: 通配符基础域名 ==');

const R1 = runPopup('http://sub.example.com:8080/');
const in1 = R1.doc.getElementById('wildcard-base');
check('默认基础域名按 SLD 猜（sub.example.com → example.com）', () => [
  in1.value === 'example.com', in1.value
]);
check('默认不勾选通配符', () => [R1.doc.getElementById('wildcard').checked === false]);
in1.value = 'foo.github.io';
in1.fire('change');
check('输入自定义基础域名后 hint 更新', () => {
  const hint = R1.doc.getElementById('wildcard-hint').textContent;
  return [hint.indexOf('*.foo.github.io') >= 0, hint];
});
R1.doc.getElementById('wildcard').checked = true;
R1.doc.getElementById('wildcard').fire('change');
check('自定义域名写入 sites，而不是默认 *.example.com', () => {
  const s = R1.store.sites;
  return [
    s['*.foo.github.io'] === true && !s['*.example.com'] && s['sub.example.com:8080'] === true,
    JSON.stringify(s)
  ];
});
check('保存后刷新当前标签', () => [R1.tabs.reloaded.indexOf(7) >= 0, R1.tabs.reloaded.join(',')]);
check('保存后精确站点开关为开', () => [R1.doc.getElementById('site').checked === true]);

const R2 = runPopup('http://foo.github.io/');
const in2 = R2.doc.getElementById('wildcard-base');
check('foo.github.io 默认猜成 github.io（已知启发式）', () => [
  in2.value === 'github.io', in2.value
]);
in2.value = 'foo.github.io';
in2.fire('change');
R2.doc.getElementById('wildcard').checked = true;
R2.doc.getElementById('wildcard').fire('change');
check('自定义 *.foo.github.io 后输入框/开关保持一致', () => {
  const i = R2.doc.getElementById('wildcard-base');
  const w = R2.doc.getElementById('wildcard');
  return [i.value === 'foo.github.io' && w.checked === true, i.value + ' / ' + w.checked];
});
const site2 = R2.doc.getElementById('site');
site2.checked = false;
site2.fire('change');
check('精确站点关掉后 siteOn=false，通配仍开', () => [
  R2.store.sites['foo.github.io'] === false && R2.store.sites['*.foo.github.io'] === true &&
  R2.doc.getElementById('site').checked === false,
  JSON.stringify(R2.store.sites)
]);

const R3 = runPopup('http://www.educoder.net/');
check('educoder.net 默认基础域名', () => [
  R3.doc.getElementById('wildcard-base').value === 'educoder.net',
  R3.doc.getElementById('wildcard-base').value
]);

console.log('\n结果：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
