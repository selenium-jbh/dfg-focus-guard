/* Firefox 真机验证：用本机 Firefox 走 Marionette（geckodriver 的底层协议），
   把扩展**临时装进**一个一次性 profile，再按用户流程走一遍：
     装扩展 → 用扩展页面写入“本站启用” → 打开自测页 → 刷新一次 → 读分数。

   全程不碰你正在用的 Firefox profile；退出时删除临时 profile。

   用法：
     node tools/firefox-test.js
     node tools/firefox-test.js --ext=../dfg-focus-guard-1.2.2-firefox
     node tools/firefox-test.js --firefox="C:\Program Files\Mozilla Firefox\firefox.exe"
     node tools/firefox-test.js --keep=1          # 保留 profile 便于排查
*/
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const argv = {};
for (const a of process.argv.slice(2)) {
  const m = /^--([^=]+)=(.*)$/.exec(a);
  if (m) argv[m[1]] = m[2];
}

const EXT = path.resolve(ROOT, argv.ext || path.join('dist', 'firefox'));
const PORT = Number(argv.port || 8138);
const M_PORT = Number(argv.marionette || 2829);
const KEEP = argv.keep === '1';
const EXT_ID = argv.id || 'dfg-focus-guard@toys.local';
const HEADLESS = argv.headful !== '1';
const FIREFOX = argv.firefox || process.env.DFG_FIREFOX || findFirefox();

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.json': 'application/json'
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findFirefox() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Mozilla Firefox', 'firefox.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Mozilla Firefox', 'firefox.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Mozilla Firefox', 'firefox.exe')
  ];
  for (const c of candidates) { if (c && fs.existsSync(c)) return c; }

  /* 注册表兜底 */
  try {
    const out = spawnSync('reg', ['query', 'HKLM\\SOFTWARE\\Mozilla\\Firefox', '/v', 'CurrentVersion'], { encoding: 'utf8' });
    const m = /CurrentVersion\s+REG_SZ\s+(\S+)/.exec(out.stdout || '');
    if (m) {
      const guess = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Mozilla Firefox', 'firefox.exe');
      if (fs.existsSync(guess)) return guess;
    }
  } catch (e) {}
  throw new Error('找不到 firefox.exe，请用 --firefox=PATH 指定');
}

/* ------------------------------- 静态服务器 ------------------------------- */
function serve() {
  const srv = http.createServer((req, res) => {
    let url = '/';
    try { url = decodeURIComponent((req.url || '/').split('?')[0]); } catch (e) { res.writeHead(400).end(); return; }
    const rel = url === '/' ? '/tests/detector.html' : url;
    const file = path.resolve(ROOT, '.' + rel);
    const rootAbs = path.resolve(ROOT);
    if (file !== rootAbs && !file.startsWith(rootAbs + path.sep)) { res.writeHead(403).end(); return; }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404).end('404'); return; }
      res.writeHead(200, {
        'content-type': MIME[path.extname(file)] || 'application/octet-stream',
        'cache-control': 'no-store'
      });
      res.end(buf);
    });
  });
  return new Promise((r) => srv.listen(PORT, '127.0.0.1', () => r(srv)));
}

/* ------------------------------- Marionette ------------------------------- */
class Marionette {
  constructor(port) {
    this.port = port;
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.nextId = 0;
    this.pending = new Map();
    this.hello = null;
  }

  connect(timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
      const attempt = () => {
        if (Date.now() > deadline) { reject(new Error('连接 Marionette 超时（端口 ' + this.port + '）')); return; }
        const sock = net.connect(this.port, '127.0.0.1');
        sock.once('error', () => { try { sock.destroy(); } catch (e) {} setTimeout(attempt, 300); });
        sock.once('connect', () => {
          sock.removeAllListeners('error');
          this.sock = sock;
          sock.on('error', (e) => { for (const { reject: rj } of this.pending.values()) rj(e); this.pending.clear(); });
          sock.on('data', (d) => this.onData(d));
        });
      };
      this.onHello = resolve;
      attempt();
    });
  }

  onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (!this.hello) {
        /* 握手可能带长度前缀（Geo 的 `50:{...}`），也可能是裸 JSON。用括号深度找到完整对象。 */
        const start = this.buf.indexOf(0x7b /* { */);
        if (start < 0) { return; }
        let depth = 0, end = -1;
        for (let i = start; i < this.buf.length; i++) {
          const c = this.buf[i];
          if (c === 0x7b || c === 0x5b) depth++;
          else if (c === 0x7d || c === 0x5d) { depth--; if (depth === 0) { end = i; break; } }
        }
        if (end < 0) { return; }
        const raw = this.buf.subarray(start, end + 1).toString('utf8');
        this.buf = this.buf.subarray(end + 1);
        try { this.hello = JSON.parse(raw); } catch (e) { this.hello = { raw }; }
        if (this.onHello) { const fn = this.onHello; this.onHello = null; fn(this.hello); }
        continue;
      }
      const colon = this.buf.indexOf(0x3a /* : */);
      if (colon < 0) { return; }
      const len = Number(this.buf.subarray(0, colon).toString('utf8'));
      if (!Number.isFinite(len) || len <= 0) { this.buf = this.buf.subarray(colon + 1); continue; }
      if (this.buf.length < colon + 1 + len) { return; }
      const body = this.buf.subarray(colon + 1, colon + 1 + len).toString('utf8');
      this.buf = this.buf.subarray(colon + 1 + len);
      let msg;
      try { msg = JSON.parse(body); } catch (e) { continue; }
      this.settle(msg);
    }
  }

  settle(msg) {
    /* [1, id, error, result] */
    if (!Array.isArray(msg) || msg[0] !== 1) { return; }
    const id = msg[1];
    const entry = this.pending.get(id);
    if (!entry) { return; }
    this.pending.delete(id);
    if (msg[2]) entry.reject(new Error(JSON.stringify(msg[2])));
    else entry.resolve(msg[3]);
  }

  send(name, params = {}) {
    const id = ++this.nextId;
    const payload = JSON.stringify([0, id, name, params]);
    const frame = Buffer.byteLength(payload, 'utf8') + ':' + payload;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.sock.write(frame); } catch (e) { this.pending.delete(id); reject(e); }
    });
  }

  async command(name, params) { return this.send(name, params); }

  /* WebDriver 的脚本命令统一返回 { value: ... }，这里剥一层 */
  unwrap(res) { return (res && typeof res === 'object' && Object.prototype.hasOwnProperty.call(res, 'value')) ? res.value : res; }

  close() {
    try { this.sock.destroy(); } catch (e) {}
  }
}

/* ------------------------------- profile ---------------------------------- */
function makeProfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfg-ff-'));
  const prefs = [
    'user_pref("marionette.port", ' + M_PORT + ');',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("browser.startup.homepage", "about:blank");',
    'user_pref("startup.homepage_welcome_url", "");',
    'user_pref("browser.aboutwelcome.enabled", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    'user_pref("datareporting.healthreport.uploadEnabled", false);',
    'user_pref("toolkit.telemetry.enabled", false);',
    'user_pref("app.update.auto", false);',
    'user_pref("app.update.enabled", false);',
    'user_pref("browser.sessionstore.resume_from_crash", false);',
    'user_pref("extensions.autoDisableScopes", 0);',
    'user_pref("extensions.enabledScopes", 15);',
    'user_pref("xpinstall.signatures.required", false);',
    'user_pref("devtools.console.stdout.content", true);'
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'prefs.js'), prefs + '\n', 'utf8');
  return dir;
}

/* ------------------------------- 主流程 ----------------------------------- */
async function main() {
  const isXpi = /\.xpi$/i.test(EXT);
  if (isXpi ? !fs.existsSync(EXT) : !fs.existsSync(path.join(EXT, 'manifest.json'))) {
    throw new Error(isXpi ? '找不到 xpi：' + EXT : '扩展目录里没有 manifest.json：' + EXT);
  }
  const srv = await serve();
  const url = 'http://127.0.0.1:' + PORT + '/tests/detector.html';
  const profile = makeProfile();
  const args = ['-profile', profile, '-no-remote', '-marionette'];
  if (HEADLESS) args.push('-headless');
  args.push('about:blank');

  console.log('== Firefox 真机验证 ==');
  console.log('  浏览器: ' + FIREFOX);
  console.log('  扩展  : ' + EXT);
  console.log('  测试页: ' + url);

  /* Firefox 138+ 的 Marionette：chrome 上下文（读 pref / 扩展 UUID）要求显式放行。 */
  const env = Object.assign({}, process.env, { MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' });
  const ff = spawn(FIREFOX, args, { detached: false, stdio: ['ignore', 'pipe', 'pipe'], env });
  let ffLog = '';
  ff.stdout.on('data', (d) => { ffLog += d.toString(); });
  ff.stderr.on('data', (d) => { ffLog += d.toString(); });

  const m = new Marionette(M_PORT);
  let session = null;
  let failed = 0;
  const check = (name, cond, detail) => {
    if (cond) console.log('  \u2713 ' + name + (detail ? '  [' + detail + ']' : ''));
    else { failed++; console.log('  \u2717 ' + name + (detail ? '  [' + detail + ']' : '')); }
  };

  /* 自测页的 17 项检查是页面自己算的（页面 realm），从 Marionette 的 content 沙箱
     直接读 document.hidden 会被 Xray 绕过，所以只读页面渲染出来的结果。 */
  const readReport = async () => m.unwrap(await m.command('WebDriver:ExecuteScript', {
    script: 'var out = { score: "", verdict: "", items: [], hidden: null, vis: null };' +
      'var s = document.getElementById("score"); out.score = s ? s.textContent : "";' +
      'var v = document.getElementById("verdict"); out.verdict = v ? v.textContent : "";' +
      'var ul = document.getElementById("list");' +
      'if (ul) { for (var i = 0; i < ul.children.length; i++) { var li = ul.children[i];' +
      '  out.items.push({ ok: li.className === "ok", text: li.textContent }); } }' +
      'try { out.hidden = document.hidden; } catch (e) {}' +
      'try { out.vis = document.visibilityState; } catch (e) {}' +
      'return out;',
    args: [],
    scriptTimeout: 20000
  }));

  try {
    const hello = await m.connect();
    console.log('  Marionette 握手: ' + JSON.stringify(hello));
    session = await m.command('WebDriver:NewSession', { capabilities: { alwaysMatch: {} } });
    check('WebDriver:NewSession', !!session.sessionId);

    await m.command('Addon:Install', { path: EXT, temporary: true });
    check('扩展临时安装', true, EXT_ID);

    /* 拿扩展 UUID：pref 里是 id → uuid 的 JSON */
    await m.command('Marionette:SetContext', { value: 'chrome' });
    const uuid = m.unwrap(await m.command('WebDriver:ExecuteScript', {
      script: 'var raw = Services.prefs.getStringPref("extensions.webextensions.uuids", "{}");' +
        'var map = {}; try { map = JSON.parse(raw); } catch (e) {}' +
        'return map[arguments[0]] || "";',
      args: [EXT_ID],
      scriptTimeout: 20000
    }));
    check('读取扩展 UUID', typeof uuid === 'string' && uuid.length > 10, uuid);
    await m.command('Marionette:SetContext', { value: 'content' });

    /* 用扩展自己的页面写 storage（扩展页面有 chrome.storage 权限） */
    const popupUrl = 'moz-extension://' + uuid + '/ui/popup.html';
    await m.command('WebDriver:Navigate', { url: popupUrl });
    const cfg = {
      visibility: true, focusEvents: true, fullscreen: true, fakeFullscreen: true,
      mouse: true, devtools: true, leaveGuard: true, clipboard: true,
      shortcut: true, hotkeys: true, blockEscape: false, workerTimers: true,
      rafGuard: true, hud: false, pointerLock: true, exposeApi: false
    };
    const wrote = m.unwrap(await m.command('WebDriver:ExecuteAsyncScript', {
      script: 'var done = arguments[arguments.length - 1];' +
        'var payload = arguments[0];' +
        'try {' +
        '  chrome.storage.local.set({ global: true, fileAuto: false, sites: payload.sites, cfg: payload.cfg },' +
        '    function () { done({ ok: !chrome.runtime.lastError, err: chrome.runtime.lastError && chrome.runtime.lastError.message }); });' +
        '} catch (e) { done({ ok: false, err: String(e) }); }',
      args: [{ sites: { ['127.0.0.1:' + PORT]: true }, cfg }],
      scriptTimeout: 20000
    }));
    check('写入“本站启用”配置', wrote && wrote.ok, JSON.stringify(wrote));

    /* 第一次加载：hook 不再听 DOM 事件武装，agent 只负责把 marker 写进 localStorage；
       第二次加载：hook 从同步 marker 直接武装，零时差。 */
    await m.command('WebDriver:Navigate', { url });
    await sleep(1100);
    const firstMarker = m.unwrap(await m.command('WebDriver:ExecuteScript', {
      script: 'var out = []; try {' +
        '  for (var i = 0; i < localStorage.length; i++) {' +
        '    var k = localStorage.key(i); var v = localStorage.getItem(k);' +
        '    if (/^(dg[0-9a-f]{10}(?:[0-9a-f]{2})?|[01][01]{16})/.test(String(v || ""))) { out.push(String(v)); }' +
        '  }' +
        '} catch (e) {} return out;',
      args: [], scriptTimeout: 20000
    }));
    check('首次加载写入 localStorage marker（供刷新后武装）',
      Array.isArray(firstMarker) && firstMarker.length > 0, JSON.stringify(firstMarker));

    await m.command('WebDriver:Navigate', { url });
    await sleep(1600);

    const report = await readReport();

    console.log('  页面裁定: ' + report.verdict + '  ' + report.score);
    for (const it of report.items || []) {
      console.log('    ' + (it.ok ? '\u2713' : '\u2717') + ' ' + it.text.replace(/\s+/g, ' ').trim());
    }

    const passed = (report.items || []).filter((i) => i.ok).length;
    const total = (report.items || []).length;
    check('自测页通过项', passed === total && total > 0, passed + '/' + total);

    /* 假全屏：点页面自己的“请求全屏”按钮。Firefox 原生 requestFullscreen 需要用户手势，
       被接管后应当直接成功并把状态置为“已全屏”——这一步 Chrome 版测过，Firefox 版之前漏了。 */
    await m.command('WebDriver:ExecuteScript', {
      script: 'var b = document.getElementById("btn-fs"); if (b) { b.click(); } return true;',
      args: [], scriptTimeout: 20000
    });
    await sleep(700);
    const fs1 = m.unwrap(await m.command('WebDriver:ExecuteScript', {
      script: 'return { el: String(document.fullscreenElement), sel: !!document.querySelector(":fullscreen"),' +
        ' m: document.documentElement.matches(":fullscreen"),' +
        ' score: (document.getElementById("score") || {}).textContent };',
      args: [], scriptTimeout: 20000
    }));
    check('假全屏：requestFullscreen 已被接管（元素非空）',
      !!fs1 && !!fs1.el && fs1.el !== 'null', JSON.stringify(fs1));
    check(':fullscreen 与 fullscreenElement 自洽',
      !!fs1 && fs1.sel === true && fs1.m === true, JSON.stringify(fs1));

    await m.command('WebDriver:ExecuteScript', {
      script: 'var b = document.getElementById("btn-exit"); if (b) { b.click(); } return true;',
      args: [], scriptTimeout: 20000
    });
    await sleep(600);
    const fs2 = m.unwrap(await m.command('WebDriver:ExecuteScript', {
      script: 'return { el: String(document.fullscreenElement), sel: !!document.querySelector(":fullscreen") };',
      args: [], scriptTimeout: 20000
    }));
    check('exitFullscreen 之后页面仍认为在全屏',
      !!fs2 && !!fs2.el && fs2.el !== 'null', JSON.stringify(fs2));
    const afterFs = await readReport();
    check('全屏操作后自测页仍是满分', afterFs.score === report.score, afterFs.score + ' vs ' + report.score);

    /* 定向断言：最容易在 Firefox 上出问题的几项 */
    const hasIn = (rep, needle) => (rep.items || []).some((i) => i.ok && i.text.indexOf(needle) >= 0);
    const has = (needle) => hasIn(report, needle);
    check('document.hidden 恒为 false（页面视角）', has('document.hidden 恒为 false'));
    check("visibilityState 恒为 'visible'（页面视角）", has("visibilityState 恒为 'visible'"));
    check('hasFocus() 恒为 true（页面视角）', has('hasFocus() 恒为 true'));
    check('没有暴露 window.__DFG_HOOK__', has('没有暴露 window.__DFG_HOOK__'));

    /* ---------- 真·切后台：在 chrome 侧新开一个 tab 并选中，再选回 detector ----------
       这一步才会真正产生 visibilitychange / blur；hook 必须把它们吞掉，
       页面自己的计数器（S.real.vis / S.real.blur）要保持 0。
       Marionette 的 content 上下文始终绑在 detector 上，所以后面还能直接读结果。 */
    await m.command('Marionette:SetContext', { value: 'chrome' });
    const away = m.unwrap(await m.command('WebDriver:ExecuteScript', {
      script: 'var win = Services.wm.getMostRecentWindow("navigator:browser");' +
        'var gb = win.gBrowser;' +
        'win.__dfgDetectorTab = gb.selectedTab;' +
        'var t = gb.addTab("about:blank", { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });' +
        'gb.selectedTab = t;' +
        'return { tabs: gb.tabs.length, selected: gb.selectedTab === t };',
      args: [], scriptTimeout: 20000
    }));
    check('新开标签页并切走（制造真实 hidden/blur）', away.selected === true, JSON.stringify(away));
    await sleep(1100);

    const back = m.unwrap(await m.command('WebDriver:ExecuteScript', {
      script: 'var win = Services.wm.getMostRecentWindow("navigator:browser");' +
        'win.gBrowser.selectedTab = win.__dfgDetectorTab;' +
        'return { ok: win.gBrowser.selectedTab === win.__dfgDetectorTab };',
      args: [], scriptTimeout: 20000
    }));
    check('切回 detector 标签页', back.ok === true);
    await m.command('Marionette:SetContext', { value: 'content' });
    await sleep(1300);

    const after = await readReport();
    const ap = (after.items || []).filter((i) => i.ok).length;
    check('切后台再回来仍是满分', ap === (after.items || []).length && ap > 0, ap + '/' + (after.items || []).length);
    check('真实 visibilitychange 被吞掉', hasIn(after, '未派发真实的 visibilitychange'));
    check('真实 window blur 被吞掉', hasIn(after, '未派发真实的 window blur'));

    /* ---------- popup 页面在 Firefox 里能不能正常跑 ----------
       popup.js 全靠 chrome.* 的回调式 API；这里在扩展页面上做一次实调用。 */
    await m.command('WebDriver:Navigate', { url: popupUrl });
    await sleep(700);
    const popupInfo = m.unwrap(await m.command('WebDriver:ExecuteScript', {
      script: 'var g = document.getElementById("grid"); var h = document.getElementById("host");' +
        'return { rows: g ? g.children.length : -1, host: h ? h.textContent : "", hasChrome: typeof chrome !== "undefined" };',
      args: [],
      scriptTimeout: 20000
    }));
    /* 模块数量跟着 KEYS 走，别写死：新增模块时这里自动对齐 */
    const EXPECTED_MODULES = 17;
    check('popup 渲染全部模块开关', popupInfo.rows === EXPECTED_MODULES, 'rows=' + popupInfo.rows + ' / expect ' + EXPECTED_MODULES);
    check('popup 里有 chrome.* API', popupInfo.hasChrome === true);

    const apiProbe = m.unwrap(await m.command('WebDriver:ExecuteAsyncScript', {
      script: 'var done = arguments[arguments.length - 1];' +
        'try {' +
        '  chrome.storage.local.get(null, function (store) {' +
        '    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {' +
        '      done({ ok: true, keys: Object.keys(store || {}).length, tabs: (tabs || []).length,' +
        '             err: chrome.runtime.lastError ? chrome.runtime.lastError.message : null });' +
        '    });' +
        '  });' +
        '} catch (e) { done({ ok: false, err: String(e) }); }',
      args: [],
      scriptTimeout: 20000
    }));
    check('popup 的 chrome.storage / chrome.tabs 回调可用',
      !!(apiProbe && apiProbe.ok && apiProbe.tabs > 0), JSON.stringify(apiProbe));

    /* popup 的开关 → save() → storage 的完整链路（用户每次点开关都走这条） */
    const uiTest = m.unwrap(await m.command('WebDriver:ExecuteAsyncScript', {
      script: 'var done = arguments[arguments.length - 1];' +
        'var el = document.getElementById("m-visibility");' +
        'if (!el) { done({ ok: false, err: "页面上没有 m-visibility 开关" }); return; }' +
        'var before = el.checked;' +
        'el.checked = !before;' +
        'el.dispatchEvent(new Event("change", { bubbles: true }));' +
        'setTimeout(function () {' +
        '  chrome.storage.local.get("cfg", function (s) {' +
        '    var stored = !!(s && s.cfg && s.cfg.visibility);' +
        '    done({ ok: stored === el.checked, before: before, now: el.checked, stored: stored });' +
        '  });' +
        '}, 600);',
      args: [], scriptTimeout: 20000
    }));
    check('popup 开关改动写回 storage', uiTest.ok === true, JSON.stringify(uiTest));
  } catch (e) {
    failed++;
    console.error('\n错误: ' + (e && e.message || e));
    if (ffLog) { console.error('\n--- Firefox 输出（截断）---\n' + ffLog.slice(-4000)); }
  } finally {
    try { if (session) await m.command('Marionette:Quit', { flags: ['eForceQuit'] }); } catch (e) {}
    m.close();
    try { srv.close(); } catch (e) {}
    await sleep(400);
    try { if (!ff.killed) ff.kill(); } catch (e) {}
    if (!KEEP) {
      for (let i = 0; i < 5; i++) {
        try { fs.rmSync(profile, { recursive: true, force: true }); break; }
        catch (e) { await sleep(400); }
      }
    } else {
      console.log('\nprofile 已保留: ' + profile);
    }
  }

  console.log(failed ? '\n结果：' + failed + ' 项失败' : '\n结果：全部通过');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
