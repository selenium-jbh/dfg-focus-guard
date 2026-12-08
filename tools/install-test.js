/* 真安装验证：把扩展真正装进一个全新的临时 profile，然后按用户流程走一遍：
   设站点开关 → 打开自测页 → 刷新 → 点页面自己的全屏按钮 → 冻结/切标签 → 真实按键。
   全程不碰你正在用的 Chrome profile。

   安装方式自动选择：
     · Chrome 128+  → CDP `Extensions.loadUnpacked`（无需命令行参数）
     · Chrome ≤127  → 退回 `--load-extension` 启动参数（该 CDP 域不存在）
   用法：node tools/install-test.js  [--ext=.]  [--keep=1] */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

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

const CHROME = process.env.DFG_CHROME ||
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.json': 'application/json' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function serve() {
  const srv = http.createServer((req, res) => {
    const url = decodeURIComponent((req.url || '/').split('?')[0]);
    const file = path.join(ROOT, url === '/' ? '/tests/detector.html' : url);
    if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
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
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('CDP 超时 ' + method)); } }, 20000);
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

(async () => {
  const srv = await serve();
  const profile = path.join(path.dirname(ROOT), '.chrome-install-profile-' + Date.now());
  fs.rmSync(profile, { recursive: true, force: true });

  const out = { ext: EXT, profile, browser: null };
  let cdp = null;
  let child = null;

  function launch(extra) {
    const args = [
      '--user-data-dir=' + profile,
      '--no-first-run', '--no-default-browser-check', '--disable-features=Translate',
      '--remote-debugging-port=' + CDP_PORT, '--remote-allow-origins=*',
      '--enable-unsafe-extension-debugging',
      '--window-size=1280,900', '--window-position=-3200,-3200'
    ].concat(extra || [], ['about:blank']);
    return spawn(CHROME, args, { stdio: 'ignore' });
  }

  async function stop() {
    try { if (cdp) cdp.ws.close(); } catch (e) {}
    cdp = null;
    try { if (child) child.kill(); } catch (e) {}
    child = null;
    await sleep(1500);
  }

  // Chrome 127 及更早版本没有 Extensions 域，用 chrome://extensions 读回扩展 ID
  const LIST_ITEMS = `(() => {
    const mgr = document.querySelector('extensions-manager');
    if (!mgr || !mgr.shadowRoot) return [];
    const list = mgr.shadowRoot.querySelector('extensions-item-list');
    const items = list && list.shadowRoot ? Array.from(list.shadowRoot.querySelectorAll('extensions-item')) : [];
    return items.map((i) => {
      const n = i.shadowRoot && i.shadowRoot.querySelector('#name');
      return { id: i.getAttribute('id'), name: n ? n.textContent.trim() : '' };
    });
  })()`;

  try {
    /* 1. 优先走 CDP 原装（Chrome 128+），失败则退回 --load-extension 启动 */
    child = launch();
    let ver = await waitVersion(CDP_PORT, 25000);
    out.browser = ver.Browser;
    cdp = await connect(ver.webSocketDebuggerUrl);

    try {
      const r = await cdp.send('Extensions.loadUnpacked', { path: EXT });
      out.loaded = r;
      out.extId = r && r.id;
      out.installMethod = 'cdp:Extensions.loadUnpacked';
    } catch (e) {
      out.loadError = e.message;
    }

    if (!out.extId) {
      await stop();
      out.installMethod = 'cli:--load-extension';
      child = launch(['--load-extension=' + EXT]);
      ver = await waitVersion(CDP_PORT, 25000);
      cdp = await connect(ver.webSocketDebuggerUrl);
      const extTab = await openTab(cdp, 'chrome://extensions');
      await sleep(2200);
      const items = await evalJs(cdp, extTab.sessionId, LIST_ITEMS);
      out.extensions = items;
      const mine = (items || []).find((i) => String(i.name).indexOf('DFG') >= 0);
      if (!mine) throw new Error('--load-extension 启动后仍没找到扩展');
      out.extId = mine.id;
    }

    /* 2. 用扩展自己的页面写 storage，等价于用户在弹窗里点开关 */
    const popup = await openTab(cdp, 'chrome-extension://' + out.extId + '/ui/popup.html');
    await sleep(800);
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

    /* 3. 打开自测页（模拟用户：启用后刷新一次） */
    const url = 'http://127.0.0.1:' + PORT + '/tests/detector.html';
    const page = await openTab(cdp, url);
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const st = await evalJs(cdp, page.sessionId, '({r:document.readyState,h:location.href})');
      if (st && st.r === 'complete' && st.h === url) break;
      await sleep(150);
    }
    await sleep(800);
    await cdp.send('Page.reload', {}, page.sessionId);   // 第二次加载：零时差武装
    await sleep(1800);

    out.firstLoad = await evalJs(cdp, page.sessionId, `({
      score: (document.getElementById('score')||{}).textContent,
      hidden: document.hidden,
      vis: document.visibilityState,
      hookApi: typeof window.__DFG_HOOK__,
      storageKeys: (() => { const k=[]; try { for (let i=0;i<sessionStorage.length;i++) k.push(sessionStorage.key(i)); } catch(e){} return k; })()
    })`);

    /* 4. 点一下页面自己的“请求全屏”：假全屏必须真的骗过页面 */
    await evalJs(cdp, page.sessionId, "document.getElementById('btn-fs').click(); true");
    await sleep(500);
    out.afterFullscreenClick = await evalJs(cdp, page.sessionId, `({
      score: (document.getElementById('score')||{}).textContent,
      fullscreenElement: !!document.fullscreenElement,
      matchesFullscreen: document.documentElement.matches(':fullscreen'),
      inner: window.innerWidth + 'x' + window.innerHeight,
      screen: screen.width + 'x' + screen.height,
      realFullscreen: getComputedStyle(document.documentElement).getPropertyValue('background-color')
    })`);

    /* 5. 冻结页面：原生会变 hidden，被接管后应当无感 */
    await cdp.send('Page.setWebLifecycleState', { state: 'frozen' }, page.sessionId);
    await sleep(600);
    out.frozen = await evalJs(cdp, page.sessionId, '({hidden: document.hidden, vis: document.visibilityState})');
    try { await cdp.send('Page.setWebLifecycleState', { state: 'active' }, page.sessionId); } catch (e) {}
    await sleep(400);

    /* 6. 真实（trusted）按键被吞、页面自派发的合成按键照常送达 */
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
    try { if (child) child.kill(); } catch (e) {}
    srv.close();
    console.log(JSON.stringify(out, null, 2));
    await sleep(400);
    if (!KEEP) { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { console.log('profile 未删除:', profile); } }
    process.exit(out.ok ? 0 : 1);
  }
})();
