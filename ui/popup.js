/* DFG 弹窗逻辑：读写 chrome.storage.local，并通知当前标签页刷新配置 */
(function () {
  'use strict';

  // 顺序/键名必须与 src/hook.js 的 KEYS 一致（tools/config-sync.js 校验）
  var MODULES = [
    { key: 'visibility',    name: '可见性', desc: 'hidden / visibilityState / hasFocus 恒为“可见”' },
    { key: 'focusEvents',   name: '窗口焦点', desc: '拦截窗口级 blur / focus（切窗口不报警）' },
    { key: 'fullscreen',    name: '全屏状态', desc: 'fullscreenElement 恒非空，exitFullscreen 无效' },
    { key: 'fakeFullscreen', name: '假全屏', desc: '页面请求全屏时只做“标记”，真的不占满屏幕' },
    { key: 'mouse',         name: '鼠标离开', desc: '只在指针真的离开文档时拦截文档级离开事件' },
    { key: 'devtools',      name: '控制台检测', desc: '尺寸差值归零 + console 陷阱失效' },
    { key: 'leaveGuard',    name: '离开拦截', desc: '拦截 beforeunload / unload / pagehide' },
    { key: 'clipboard',     name: '右键与复制', desc: '解除页面对右键、复制、选中的禁用' },
    { key: 'shortcut',      name: 'F12 快捷键', desc: '解除 F12 / Ctrl+Shift+I 等按键封锁' },
    { key: 'hotkeys',       name: '按键监听拦截', desc: '拦掉页面在 document 捕获阶段监听 F5/F11/F12/Ctrl+R' },
    { key: 'blockEscape',   name: '吞掉 Escape', desc: '可选：页面拿不到 Escape 的默认阻止效果' },
    { key: 'workerTimers',  name: '后台计时保活', desc: '仅后台用 Worker，前台保持原生；CSP 拒绝时自动回退' },
    { key: 'rafGuard',      name: '后台动画保活', desc: '切到后台时 rAF 继续跑，防“画面卡顿”判定' },
    { key: 'hud',           name: '状态灯', desc: '页面右下角显示一个小标记' },
    { key: 'pointerLock',   name: '指针锁定', desc: 'pointerLockElement 恒非空，锁定不会因切窗口丢失' },
    { key: 'exposeApi',     name: '调试接口', desc: '暴露 window.__DFG_HOOK__（默认关，开了更容易被检测到）' },
    { key: 'fsEvent',       name: '合成全屏事件', desc: '假全屏后补发 fullscreenchange；个别页面会据此跳转，可关' }
  ];

  var DEFAULT_CFG = {};
  var DEFAULT_OFF = { blockEscape: 1, hud: 1, exposeApi: 1 };
  MODULES.forEach(function (m) { DEFAULT_CFG[m.key] = !DEFAULT_OFF[m.key]; });

  var DEFAULT_SITES = {};

  var store = { global: true, sites: {}, cfg: {}, fileAuto: true };
  var currentHost = '';
  var currentTabId = null;
  var currentIsFile = false;

  function $(id) { return document.getElementById(id); }

  /* 弹窗底部：显示当前版本 + 指向 Releases 页的“检查更新”。
     侧载扩展不会自动更新，这里只做提示，不联网查询。 */
  var REPO = 'selenium-jbh/dfg-focus-guard';

  function renderVersion() {
    try {
      var el = $('ver');
      if (el) { el.textContent = 'v' + chrome.runtime.getManifest().version; }
      var a = $('check-update');
      if (a) { a.href = 'https://github.com/' + REPO + '/releases'; }
    } catch (e) {}
  }

  function hostOf(url) {
    try {
      var u = new URL(url);
      // 只有 http/https/file 页面才有“本站”概念；扩展页/设置页没有
      if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'file:') { return ''; }
      return String(u.host || '').toLowerCase();
    } catch (e) { return ''; }
  }

  function normalize(s) {
    return {
      global: s.global !== false,
      sites: Object.assign({}, DEFAULT_SITES, s.sites || {}),
      cfg: Object.assign({}, DEFAULT_CFG, s.cfg || {}),
      fileAuto: s.fileAuto !== false
    };
  }

  function save(patch, reload) {
    var next = Object.assign({}, store, patch);
    store = normalize(next);
    chrome.storage.local.set({
      global: store.global,
      sites: store.sites,
      cfg: store.cfg,
      fileAuto: store.fileAuto
    }, function () {
      notifyTab(function () {
        if (reload) { reloadTab(); }
        render();
      });
    });
  }

  function reloadTab() {
    if (currentTabId === null) { return; }
    try { chrome.tabs.reload(currentTabId); } catch (e) {}
  }

  function notifyTab(done) {
    function finish() { if (done) { try { done(); } catch (e) {} } }
    if (currentTabId === null) { finish(); return; }
    try {
      /* 只发给顶层 frame：marker 写在顶层 origin 的 localStorage 里。
         等 agent 回复（marker 已写入）再刷新，避免刷新早于写入。 */
      chrome.tabs.sendMessage(currentTabId, { type: 'dfg:refresh' }, { frameId: 0 }, function () {
        void chrome.runtime.lastError;
        finish();
      });
    } catch (e) { finish(); }
  }

  /* 通配符站点：`*.educoder.net` 同时覆盖主域与所有子域。
     很多考试平台的实训/答题内容在子域 iframe 里跑，只启用主域等于裸奔。 */
  var SLD = { co: 1, com: 1, net: 1, org: 1, gov: 1, edu: 1, ac: 1 };

  function wildcardKey() {
    if (!currentHost) { return ''; }
    var name = currentHost.split(':')[0].toLowerCase();
    if (!name || /^\d+\.\d+\.\d+\.\d+$/.test(name) || name === 'localhost' || name.indexOf('.') < 0) { return ''; }
    var parts = name.split('.');
    var take = 2;
    if (parts.length >= 3) {
      var sld = parts[parts.length - 2];
      if (SLD[sld] && parts[parts.length - 1].length <= 3) { take = 3; }
    }
    if (parts.length < take) { return ''; }
    return '*.' + parts.slice(-take).join('.');
  }

  function hostname() {
    var h = currentHost || '';
    var i = h.indexOf(':');
    return (i < 0 ? h : h.substring(0, i)).toLowerCase();
  }

  function wildcardMatches(key, name) {
    if (!name || typeof key !== 'string' || key.length < 3) { return false; }
    if (key.charAt(0) !== '*' || key.charAt(1) !== '.') { return false; }
    var base = key.substring(2).toLowerCase();
    if (!base) { return false; }
    return name === base || (name.length > base.length + 1 &&
      name.slice(-(base.length + 1)) === '.' + base);
  }

  /* UI 上展示/编辑的是“当前 host 实际命中的那条通配项”：
     优先最具体的一条；只看 true，false 项交给精确站点开关处理。 */
  function storedWildcardKey() {
    var name = hostname();
    if (!name) { return ''; }
    var best = '';
    for (var k in store.sites) {
      if (!Object.prototype.hasOwnProperty.call(store.sites, k)) { continue; }
      if (!store.sites[k] || !wildcardMatches(k, name)) { continue; }
      if (!best || k.length > best.length) { best = k; }
    }
    return best;
  }

  function normalizeBase(s) {
    s = String(s || '').trim().toLowerCase().replace(/^\*\./, '').replace(/\.+$/, '');
    if (!s || s.length > 253 || !/^[a-z0-9][a-z0-9.-]*$/.test(s) || s.indexOf('..') >= 0) { return ''; }
    return s;
  }

  function defaultWildcardBase() {
    var wk = wildcardKey();
    return wk ? wk.substring(2) : '';
  }

  function siteOn() {
    if (!currentHost) { return false; }
    if (Object.prototype.hasOwnProperty.call(store.sites, currentHost)) {
      return !!store.sites[currentHost];
    }
    var name = hostname();
    for (var k in store.sites) {
      if (!Object.prototype.hasOwnProperty.call(store.sites, k)) { continue; }
      if (store.sites[k] && wildcardMatches(k, name)) { return true; }
    }
    return !!DEFAULT_SITES[currentHost];
  }

  function render() {
    $('global').checked = !!store.global;
    $('file-auto').checked = !!store.fileAuto;

    var on = siteOn();
    var armed = !!store.global && on;
    $('site').checked = on;
    $('dot').className = 'dot' + (armed ? ' on' : '');
    $('site-state').textContent = !store.global ? '总开关已关闭' : (on ? '本站已启用' : '本站未启用');
    $('host').textContent = currentHost ||
      (currentIsFile ? 'file://（由下方「文件页面自动启用」控制）' : '当前页面不支持（chrome:// 等）');

    var wk = storedWildcardKey();
    var wcBase = wk ? wk.substring(2) : defaultWildcardBase();
    var wcEl = $('wildcard');
    var wcInput = $('wildcard-base');
    if (wcInput) {
      wcInput.disabled = !currentHost;
      wcInput.value = wcBase || '';
    }
    if (wcEl) {
      wcEl.disabled = !currentHost;
      wcEl.checked = !!(wk && store.sites[wk]);
    }
    var wcHint = $('wildcard-hint');
    if (wcHint) {
      wcHint.textContent = wcBase ? ('含所有子域 *.' + wcBase) : '含所有子域（当前页面不适用）';
    }

    MODULES.forEach(function (m) {
      var el = $('m-' + m.key);
      if (el) { el.checked = !!store.cfg[m.key]; }
    });
  }

  function probeTab() {
    var el = $('tab-state');
    if (currentTabId === null) { el.textContent = '—'; return; }
    el.textContent = '读取中…';
    try {
      chrome.tabs.sendMessage(currentTabId, { type: 'dfg:status' }, { frameId: 0 }, function (res) {
        if (chrome.runtime.lastError || !res) {
          el.textContent = '未注入（刷新一次页面）';
          el.className = 'muted warn';
          return;
        }
        el.textContent = res.armed ? '当前标签已被接管' : '当前标签未接管';
        el.className = 'muted' + (res.armed ? ' ok' : '');
      });
    } catch (e) {
      el.textContent = '—';
    }
  }

  function buildGrid() {
    var grid = $('grid');
    var tip = $('desc-tip');
    function showTip(text) {
      if (!tip) { return; }
      tip.textContent = text || '悬停查看说明';
      tip.title = text || '';
    }
    grid.innerHTML = '';
    MODULES.forEach(function (m) {
      var row = document.createElement('div');
      row.className = 'row';
      row.title = m.name + '：' + m.desc;

      var name = document.createElement('span');
      name.className = 'name';
      name.textContent = m.name;

      var sw = document.createElement('label');
      sw.className = 'sw small';
      var input = document.createElement('input');
      input.type = 'checkbox';
      input.id = 'm-' + m.key;
      input.checked = !!store.cfg[m.key];
      input.addEventListener('change', function () {
        var cfg = Object.assign({}, store.cfg);
        cfg[m.key] = input.checked;
        save({ cfg: cfg });
      });
      input.addEventListener('focus', function () { showTip(m.desc); });
      input.addEventListener('blur', function () { showTip(''); });
      row.addEventListener('mouseenter', function () { showTip(m.desc); });
      row.addEventListener('mouseleave', function () { showTip(''); });
      var span = document.createElement('span');
      sw.appendChild(input);
      sw.appendChild(span);

      row.appendChild(name);
      row.appendChild(sw);
      grid.appendChild(row);
    });
  }

  function boot() {
    renderVersion();
    chrome.storage.local.get(null, function (s) {
      store = normalize(s || {});

      chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
        var tab = tabs && tabs[0];
        currentTabId = tab ? tab.id : null;
        currentHost = hostOf(tab && tab.url);
        currentIsFile = !!(tab && /^file:/i.test(String(tab.url || '')));

        buildGrid();
        render();
        probeTab();

        $('global').addEventListener('change', function () {
          save({ global: $('global').checked }, true);
        });

        $('file-auto').addEventListener('change', function () {
          save({ fileAuto: $('file-auto').checked }, currentIsFile);
        });

        $('site').addEventListener('change', function () {
          var sites = Object.assign({}, store.sites);
          if (currentHost) { sites[currentHost] = $('site').checked; }
          save({ sites: sites }, true);
        });

        function applyWildcard(on) {
          var input = $('wildcard-base');
          var base = normalizeBase(input ? input.value : '');
          if (!base) {
            if ($('wildcard')) { $('wildcard').checked = false; }
            render();
            return;
          }
          var newKey = '*.' + base;
          var sites = Object.assign({}, store.sites);
          var oldKey = storedWildcardKey();
          if (oldKey && oldKey !== newKey) { sites[oldKey] = false; }
          sites[newKey] = !!on;
          /* 主域/当前 host 跟着改，避免“精确项关了、通配项开着”这种自相矛盾的状态 */
          if (currentHost) { sites[currentHost] = !!on; }
          save({ sites: sites }, true);
        }

        $('wildcard').addEventListener('change', function () {
          applyWildcard($('wildcard').checked);
        });

        $('wildcard-base').addEventListener('change', function () {
          var base = normalizeBase(this.value);
          if ($('wildcard').checked) { applyWildcard(true); return; }
          var hint = $('wildcard-hint');
          if (hint) {
            hint.textContent = base ? ('含所有子域 *.' + base) : '通配符基础域名无效';
          }
        });

        $('reload').addEventListener('click', function () {
          notifyTab(function () { reloadTab(); });
        });
      });
    });
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
