/* DFG 弹窗逻辑：读写 chrome.storage.local，并通知当前标签页刷新配置 */
(function () {
  'use strict';

  var MODULES = [
    { key: 'visibility',   name: '可见性', desc: 'hidden / visibilityState / hasFocus 恒为“可见”' },
    { key: 'focusEvents',  name: '窗口焦点', desc: '拦截窗口级 blur / focus（切窗口不报警）' },
    { key: 'fullscreen',   name: '全屏状态', desc: 'fullscreenElement 恒非空，exitFullscreen 无效' },
    { key: 'fakeFullscreen', name: '假全屏', desc: '页面请求全屏时只做“标记”，真的不占满屏幕' },
    { key: 'mouse',        name: '鼠标离开', desc: '拦截文档级 mouseleave / mouseout' },
    { key: 'devtools',     name: '控制台检测', desc: '尺寸差值归零 + console 陷阱失效' },
    { key: 'leaveGuard',   name: '离开拦截', desc: '拦截 beforeunload / unload / pagehide' },
    { key: 'clipboard',    name: '右键与复制', desc: '解除页面对右键、复制、选中的禁用' },
    { key: 'shortcut',     name: 'F12 快捷键', desc: '解除 F12 / Ctrl+Shift+I 等按键封锁' },
    { key: 'hotkeys',      name: '按键监听拦截', desc: '拦掉页面在 document 捕获阶段监听 F5/F11/F12/Ctrl+R' },
    { key: 'blockEscape',  name: '吞掉 Escape', desc: '可选：页面拿不到 Escape 的默认阻止效果' },
    { key: 'workerTimers', name: '后台计时保活', desc: '可选：用 Worker 计时，后台标签页不被节流' },
    { key: 'rafGuard',     name: '后台动画保活', desc: '可选：切到后台时 rAF 继续跑，防“画面卡顿”判定' },
    { key: 'hud',          name: '状态灯', desc: '可选：页面右下角显示一个小标记' }
  ];

  var DEFAULT_CFG = {};
  MODULES.forEach(function (m) { DEFAULT_CFG[m.key] = (m.key !== 'blockEscape' && m.key !== 'workerTimers' && m.key !== 'hud'); });

  var DEFAULT_SITES = {};

  var store = { global: true, sites: {}, cfg: {} };
  var currentHost = '';
  var currentTabId = null;

  function $(id) { return document.getElementById(id); }

  function hostOf(url) {
    try { return String(new URL(url).host || '').toLowerCase(); } catch (e) { return ''; }
  }

  function normalize(s) {
    var out = {
      global: s.global !== false,
      sites: Object.assign({}, DEFAULT_SITES, s.sites || {}),
      cfg: Object.assign({}, DEFAULT_CFG, s.cfg || {})
    };
    return out;
  }

  function save(patch) {
    var next = Object.assign({}, store, patch);
    store = normalize(next);
    chrome.storage.local.set({ global: store.global, sites: store.sites, cfg: store.cfg }, function () {
      notifyTab();
      render();
    });
  }

  function notifyTab() {
    if (currentTabId === null) { return; }
    try {
      chrome.tabs.sendMessage(currentTabId, { type: 'dfg:refresh' }, function () {
        // 页面还没注入 agent（例如刚打开的新标签）时忽略错误
        void chrome.runtime.lastError;
      });
    } catch (e) {}
  }

  function render() {
    $('global').checked = !!store.global;

    var siteOn = Object.prototype.hasOwnProperty.call(store.sites, currentHost)
      ? !!store.sites[currentHost]
      : !!DEFAULT_SITES[currentHost];
    $('site').checked = !!store.global && siteOn;

    var armed = !!store.global && siteOn;
    $('dot').className = 'dot' + (armed ? ' on' : '');
    $('site-state').textContent = !store.global ? '总开关已关闭' : (siteOn ? '本站已启用' : '本站未启用');
    $('host').textContent = currentHost || '当前页面不支持（chrome:// 等）';
  }

  function buildGrid() {
    var grid = $('grid');
    grid.innerHTML = '';
    MODULES.forEach(function (m) {
      var row = document.createElement('div');
      row.className = 'row';

      var label = document.createElement('div');
      label.className = 'label';
      var b = document.createElement('b');
      b.textContent = m.name;
      var i = document.createElement('i');
      i.textContent = m.desc;
      label.appendChild(b);
      label.appendChild(i);

      var sw = document.createElement('label');
      sw.className = 'sw small';
      var input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = !!store.cfg[m.key];
      input.addEventListener('change', function () {
        var cfg = Object.assign({}, store.cfg);
        cfg[m.key] = input.checked;
        save({ cfg: cfg });
      });
      var span = document.createElement('span');
      sw.appendChild(input);
      sw.appendChild(span);

      row.appendChild(label);
      row.appendChild(sw);
      grid.appendChild(row);
    });
  }

  function boot() {
    chrome.storage.local.get(null, function (s) {
      store = normalize(s || {});

      chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
        var tab = tabs && tabs[0];
        currentTabId = tab ? tab.id : null;
        currentHost = hostOf(tab && tab.url);

        buildGrid();
        render();

        $('global').addEventListener('change', function () {
          save({ global: $('global').checked });
        });

        $('site').addEventListener('change', function () {
          var sites = Object.assign({}, store.sites);
          if (currentHost) { sites[currentHost] = $('site').checked; }
          save({ sites: sites });
        });

        $('reload').addEventListener('click', function () {
          notifyTab();
          if (currentTabId !== null) {
            try { chrome.tabs.reload(currentTabId); } catch (e) {}
          }
        });
      });
    });
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
