/* 真安装验证：把扩展**真正装进**一个全新的一次性 profile，然后按用户流程走一遍：
   设站点开关 → 打开自测页 → 刷新 → 点页面自己的全屏按钮 → 冻结 → 真实按键 → 读分数。

   安装方式自动选择（两台机器/两个版本的 Chrome 都能跑）：
     1. Chrome 128+ 优先走 CDP `Extensions.loadUnpacked`。
     2. Chrome ≤127 或 CDP 接口不可用时，退回 `--load-extension=PATH`（137+ 已移除该参数）。
   若两种都不可用（例如 ≥137 但 CDP 接口被禁用），会明确报错而不是假装成功。

   用法：
     node tools/install-test.js
     node tools/install-test.js --chrome="C:\path\to\chrome.exe"
     node tools/install-test.js --force-flag=1     # 强制走 --load-extension（验证回退分支）
   全程不碰你正在用的 Chrome profile。
*/
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const findChrome = require('./chrome-path.js');

const ROOT = path.join(__dirname, '..');
const argv = {};
for (const a of process.argv.slice(2)) {
  const m = /^--([^=]+)=(.*)$/.exec(a);
  if (m) argv[m[1]] = m[2];
}

const EXT = path.resolve(ROOT, argv.ext || '.');
const PORT = Number(argv.port || 8137);
const CDP_PORT = Number(argv.cdp || 9471);
const KEEP = argv.keep === '1';
const FORCE_FLAG = argv['force-flag'] === '1';
const CHROME = argv.chrome || findChrome();

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.json': 'application/json'
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(buf);
    });
  });
  return new Promise((r) => srv.listen(PORT, '127.0.0.1', () => r(srv)));
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const p = { id, method, params };
    if (sessionId) p.sessionId = sessionId;
    this.ws.send(JSON.stringify(p));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('CDP 超时 ' + method)); }
      }, 20000);
    });
  }
}

const connect = (url) => new Promise((resolve, reject) => {
  const ws = new WebSocket(url);
  ws.addEventListener('open', () => resolve(new CDP(ws)));
  ws.addEventListener('error', () => reject(new Error('ws 连接失败')));
});

async function waitVersion(port, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const r = await fetch('http://127.0.0.1:' + port + '/json/version'); if (r.ok) return await r.json(); } catch (e) {}
    await sleep(200);
  }
  throw new Error('CDP 端口没起来');
}

async function evalJs(cdp, sid, expr) {
  const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sid);
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text);
  }
  return r.result.value;
}

async function openTab(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  if (url && url !== 'about:blank') await cdp.send('Page.navigate', { url }, sessionId);
  return { targetId, sessionId };
}

function killTree(child) {
  if (!child) { return; }
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGKILL');
    }
  } catch (e) {
    try { child.kill(); } catch (e2) {}
  }
}

async function launch(profile, extraArgs) {
  const args = [
    '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-features=Translate',
    '--remote-debugging-port=' + CDP_PORT, '--remote-allow-origins=*',
    '--enable-unsafe-extension-debugging',
    '--window-size=1280,900', '--window-position=-3200,-3200',
    ...extraArgs,
    'about:blank'
  ];
  const child = spawn(CHROME, args, { stdio: 'ignore' });
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const ver = await waitVersion(CDP_PORT, 25000);
      const cdp = await connect(ver.webSocketDebuggerUrl);
      return { child, cdp, version: ver.Browser };
    } catch (e) {
      lastErr = e;
      await sleep(600);
    }
  }
  killTree(child);
  throw new Error('浏览器没起来: ' + (lastErr && lastErr.message));
}

// 走 CDP：Chrome ≥ 128
async function installViaCdp(cdp) {
  try {
    const r = await cdp.send('Extensions.loadUnpacked', { path: EXT });
    return r && r.id ? { id: r.id, mode: 'cdp' } : null;
  } catch (e) {
    return { error: e.message };
  }
}

// 走命令行参数：Chrome ≤ 136，从 chrome://extensions 读出 ID
async function installViaFlag(cdp) {
  const page = await openTab(cdp, 'chrome://extensions');
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    try {
      const info = await evalJs(cdp, page.sessionId, `(() => {
        const mgr = document.querySelector('extensions-manager');
        if (!mgr || !mgr.shadowRoot) return null;
        const list = mgr.shadowRoot.querySelector('extensions-item-list');
        if (!list || !list.shadowRoot) return null;
        const items = Array.from(list.shadowRoot.querySelectorAll('extensions-item'));
        const out = items.map((i) => {
          const n = i.shadowRoot && i.shadowRoot.querySelector('#name');
          const tg = i.shadowRoot && i.shadowRoot.querySelector('#enableToggle');
          return { id: i.getAttribute('id'), name: n ? n.textContent.trim() : '?', enabled: tg ? !!tg.checked : null };
        });
        return out.length ? out : null;
      })()`);
      if (info && info.length) {
        const hit = info.find((x) => /DFG|焦点/.test(x.name)) || info[0];
        return { id: hit.id, mode: 'flag', items: info };
      }
    } catch (e) {}
    await sleep(300);
  }
  return null;
}

(async () => {
  const srv = await serve();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dfg-install-'));
  fs.rmSync(profile, { recursive: true, force: true });

  const out = { ext: EXT, chrome: CHROME, profile, browser: null };
  let child = null;
  let cdp = null;

  try {
    /* 1. 第一次启动：先试 CDP 安装 */
    let browser = await launch(profile, []);
    child = browser.child;
    cdp = browser.cdp;
    out.browser = browser.version;

    let installed = null;
    if (!FORCE_FLAG) {
      installed = await installViaCdp(cdp);
      if (installed && installed.error) { out.cdpInstallError = installed.error; installed = null; }
    } else {
      out.cdpInstallError = '跳过（--force-flag=1）';
    }

    /* 2. 回退：用 --load-extension 重新启动 */
    if (!installed || !installed.id) {
      try { cdp.ws.close(); } catch (e) {}
      killTree(child);
      child = null;
      await sleep(1200);

      browser = await launch(profile, [
        '--load-extension=' + EXT,
        '--disable-extensions-except=' + EXT
      ]);
      child = browser.child;
      cdp = browser.cdp;

      installed = await installViaFlag(cdp);
      if (!installed) {
        out.ok = false;
        out.error = '两种安装方式都失败：本机 Chrome 既没有 CDP Extensions 接口（需 ≥126），' +
          '也不支持 --load-extension（137+ 已移除）。请手动在 chrome://extensions 里加载已解压。';
        return;
      }
    }

    out.installMode = installed.mode;
    out.extId = installed.id;
    if (installed.items) { out.extensionList = installed.items; }

    /* 3. 用扩展自己的页面写 storage，等价于用户在弹窗里点开关 */
    const popup = await openTab(cdp, 'chrome-extension://' + out.extId + '/ui/popup.html');
    await sleep(700);
    out.popup = await evalJs(cdp, popup.sessionId, `({
      title: document.title,
      host: (document.getElementById('host')||{}).textContent,
      hasChromeStorage: !!(window.chrome && chrome.storage && chrome.storage.local),
      hasTabs: !!(chrome.tabs && chrome.tabs.query)
    })`);

    await evalJs(cdp, popup.sessionId, `new Promise((resolve) => {
      chrome.storage.local.set({
        global: true,
        sites: { '127.0.0.1:${PORT}': true },
        cfg: {},
        fileAuto: true
      }, () => resolve(true));
    })`);

    /* 4. 打开自测页并刷新一次（第二次加载 → 零时差武装） */
    const url = 'http://127.0.0.1:' + PORT + '/tests/detector.html';
    const page = await openTab(cdp, url);
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const st = await evalJs(cdp, page.sessionId, '({r:document.readyState,h:location.href})');
      if (st && st.r === 'complete' && st.h === url) break;
      await sleep(150);
    }
    await sleep(900);
    await cdp.send('Page.reload', {}, page.sessionId);
    await sleep(1800);

    out.firstLoad = await evalJs(cdp, page.sessionId, `({
      score: (document.getElementById('score')||{}).textContent,
      hidden: document.hidden,
      vis: document.visibilityState,
      hookApi: typeof window.__DFG_HOOK__,
      storageKeys: (() => { const k=[]; try { for (let i=0;i<sessionStorage.length;i++) k.push(sessionStorage.key(i)); } catch(e){} return k; })()
    })`);

    /* 5. 点页面自己的“请求全屏” */
    await evalJs(cdp, page.sessionId, "document.getElementById('btn-fs').click(); true");
    await sleep(500);
    out.afterFullscreenClick = await evalJs(cdp, page.sessionId, `({
      score: (document.getElementById('score')||{}).textContent,
      fullscreenElement: !!document.fullscreenElement,
      matchesFullscreen: document.documentElement.matches(':fullscreen'),
      inner: window.innerWidth + 'x' + window.innerHeight,
      screen: screen.width + 'x' + screen.height
    })`);

    /* 6. 冻结页面 */
    await cdp.send('Page.setWebLifecycleState', { state: 'frozen' }, page.sessionId);
    await sleep(600);
    out.frozen = await evalJs(cdp, page.sessionId, '({hidden: document.hidden, vis: document.visibilityState})');
    try { await cdp.send('Page.setWebLifecycleState', { state: 'active' }, page.sessionId); } catch (e) {}
    await sleep(400);

    /* 7. 真实按键被吞、合成按键送达 */
    await evalJs(cdp, page.sessionId,
      "window.__K = 0; document.addEventListener('keydown', function(){ window.__K++; }, true); true");
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown', windowsVirtualKeyCode: 123, nativeVirtualKeyCode: 123, key: 'F12', code: 'F12'
    }, page.sessionId);
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp', windowsVirtualKeyCode: 123, nativeVirtualKeyCode: 123, key: 'F12', code: 'F12'
    }, page.sessionId);
    await sleep(400);
    const afterTrusted = await evalJs(cdp, page.sessionId, 'window.__K');
    await evalJs(cdp, page.sessionId,
      "document.dispatchEvent(new KeyboardEvent('keydown', {key:'F12', bubbles:true, cancelable:true})); true");
    await sleep(200);
    const afterSynthetic = await evalJs(cdp, page.sessionId, 'window.__K');
    out.keyFilter = {
      afterTrustedKeydown: afterTrusted,
      afterSyntheticKeydown: afterSynthetic,
      trustedSwallowed: afterTrusted === 0,
      syntheticDelivered: afterSynthetic === afterTrusted + 1
    };

    out.checks = await evalJs(cdp, page.sessionId, `(() => {
      const ul = document.getElementById('list');
      if (!ul) return null;
      return Array.from(ul.querySelectorAll('li')).map((li) => {
        const n = li.querySelector('.name'), v = li.querySelector('.val');
        return (li.className === 'ok' ? 'PASS ' : 'FAIL ') + (n ? n.textContent : '') + (v ? '  [' + v.textContent + ']' : '');
      });
    })()`);

    out.ok = true;
  } catch (e) {
    out.ok = false;
    out.error = e.message;
  } finally {
    try { if (cdp) cdp.ws.close(); } catch (e) {}
    killTree(child);
    srv.close();
    console.log(JSON.stringify(out, null, 2));
    await sleep(500);
    if (!KEEP) {
      for (let i = 0; i < 6; i++) {
        try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch (e) { await sleep(500); }
      }
    }
    process.exit(out.ok ? 0 : 1);
  }
})();
