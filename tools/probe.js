/* 真机探针：用 CDP 把 hook.js 注入到真实 Chrome 的 document_start，
   再打开 tests/probe.html 记录“页面能看到什么”。用于对比 v1.1 / v2 的检测面。

   用法：
     node tools/probe.js --hook=src/hook.js                    # 兼容旧 key：hook 按值形状认领 marker
     node tools/probe.js --hook=old/hook.js --legacy=1          # 老协议 marker __dfh=on
     node tools/probe.js --nohook=1                             # 原生基线（不注入任何东西）
     可选：--headless=1  --port=9411  --cdp=9444  --bits=1111111111011010
*/
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const findChrome = require('./chrome-path.js');

const ROOT = path.join(__dirname, '..');

const argv = {};
for (const a of process.argv.slice(2)) {
  const m = /^--([^=]+)=(.*)$/.exec(a);
  if (m) argv[m[1]] = m[2];
}

const HOOK_FILE = path.resolve(ROOT, argv.hook || 'src/hook.js');
const LEGACY = argv.legacy === '1';
const BITS = argv.bits || '1111111111011010';
const TOKEN = argv.token || 'a1b2c3d4';
const PORT = Number(argv.port || 9411);
const CDP_PORT = Number(argv.cdp || 9444);
const HEADLESS = argv.headless === '1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.json': 'application/json'
};

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function serve() {
  const srv = http.createServer((req, res) => {
    let url = '/';
    try { url = decodeURIComponent((req.url || '/').split('?')[0]); } catch (e) { res.writeHead(400).end(); return; }
    const rel = url === '/' ? '/tests/probe.html' : url;
    const file = path.resolve(ROOT, '.' + rel);
    const rootAbs = path.resolve(ROOT);
    if (file !== rootAbs && !file.startsWith(rootAbs + path.sep)) { res.writeHead(403).end(); return; }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('404'); return; }
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(buf);
    });
  });
  return new Promise((r) => srv.listen(PORT, '127.0.0.1', () => r(srv)));
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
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
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    this.ws.send(JSON.stringify(payload));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('CDP 超时 ' + method)); }
      }, 20000);
    });
  }
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener('open', () => resolve(new CDP(ws)));
    ws.addEventListener('error', () => reject(new Error('ws 连接失败')));
  });
}

async function waitVersion(port, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/json/version');
      if (r.ok) return await r.json();
    } catch (e) {}
    await sleep(200);
  }
  throw new Error('CDP 端口没起来');
}

async function evalJs(cdp, sessionId, expression) {
  const r = await cdp.send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, allowUnsafeEvalBlockedByCSP: true
  }, sessionId);
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text);
  }
  return r.result.value;
}

const CHROME = findChrome();

(async () => {
  const srv = await serve();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dfg-probe-'));
  const hookSrc = fs.readFileSync(HOOK_FILE, 'utf8');

  const marker = LEGACY
    ? "try{sessionStorage.setItem('__dfh','on')}catch(e){}"
    : "try{sessionStorage.setItem('__vs','1" + BITS + "|" + TOKEN + "')}catch(e){}";

  const args = [
    '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-features=Translate',
    '--remote-debugging-port=' + CDP_PORT, '--remote-allow-origins=*',
    '--window-size=1280,900', '--window-position=-3000,-3000',
    'about:blank'
  ];
  if (HEADLESS) args.unshift('--headless=new', '--disable-gpu');

  const child = spawn(CHROME, args, { stdio: 'ignore' });
  const out = {
    hook: path.relative(ROOT, HOOK_FILE),
    marker: LEGACY ? '__dfh' : '__vs',
    chrome: HEADLESS ? 'headless' : 'headful'
  };

  try {
    const ver = await waitVersion(CDP_PORT, 25000);
    out.browser = ver.Browser;
    const cdp = await connect(ver.webSocketDebuggerUrl);

    const PAGE = argv.page || 'tests/probe.html';
    const url = 'http://127.0.0.1:' + PORT + '/' + PAGE;
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    const agentSrc = fs.readFileSync(path.join(ROOT, 'src', 'agent.js'), 'utf8');
    const chromeStub = `
      (function(){
        var KEY='__dfg_store';
        function readAll(){ try { return JSON.parse(localStorage.getItem(KEY)||'{}'); } catch(e){ return {}; } }
        function writeAll(o){ try { localStorage.setItem(KEY, JSON.stringify(o)); } catch(e){} }
        var seeded = readAll();
        if (!seeded.sites) { seeded.sites = {}; seeded.sites[location.host] = true; writeAll(seeded); }
        window.chrome = {
          storage: {
            local: {
              get: function(k, cb){ var all=readAll(); setTimeout(function(){ cb(all); }, 0); },
              set: function(o, cb){ var all=readAll(); for (var k in o) all[k]=o[k]; writeAll(all); if(cb) setTimeout(cb,0); }
            },
            onChanged: { addListener: function(){} }
          },
          runtime: { lastError: null, onMessage: { addListener: function(){} } }
        };
      })();
    `;

    if (argv.nohook !== '1') {
      const src = argv.withagent === '1'
        ? hookSrc + '\n' + chromeStub + '\n' + agentSrc
        : marker + '\n' + hookSrc;
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: '/* DFG probe injection */\n' + src + '\n/* end */\n'
      }, sessionId);
    }
    await cdp.send('Page.navigate', { url }, sessionId);

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const st = await evalJs(cdp, sessionId, '({r:document.readyState,h:location.href,p:typeof window.__P})');
      if (st && st.r === 'complete' && st.h === url) break;
      await sleep(150);
    }
    await sleep(600);
    out.visible = await evalJs(cdp, sessionId, 'window.__P || null');
    out.score = await evalJs(cdp, sessionId, "(document.getElementById('score')||{}).textContent || null");
    out.checks = await evalJs(cdp, sessionId, `(() => {
      const ul = document.getElementById('list');
      if (!ul) return null;
      return Array.from(ul.querySelectorAll('li')).map((li) => {
        const n = li.querySelector('.name'), v = li.querySelector('.val');
        return (li.className === 'ok' ? 'PASS ' : 'FAIL ') + (n ? n.textContent : '') + (v ? '  [' + v.textContent + ']' : '');
      });
    })()`);

    /* 真机里没法可靠地“把标签页切到后台”（无头/离屏窗口不会翻转可见性），
       改用 CDP 的 lifecycle 冻结：原生页面会变成 hidden/frozen，被接管的页面应当无感。 */
    if (argv.freeze === '1') {
      await cdp.send('Page.setWebLifecycleState', { state: 'frozen' }, sessionId);
      await sleep(600);
      out.frozen = await evalJs(cdp, sessionId, `({
        hidden: document.hidden, vis: document.visibilityState,
        wasDiscarded: document.wasDiscarded,
        visHits: window.__P ? window.__P.probeVis : null
      })`);
      try { await cdp.send('Page.setWebLifecycleState', { state: 'active' }, sessionId); } catch (e) {}
      await sleep(400);
    }

    // 打开第二个标签并激活它：真实触发可见性 / 焦点变化
    const other = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const otherSess = await cdp.send('Target.attachToTarget', { targetId: other.targetId, flatten: true });
    await cdp.send('Page.enable', {}, otherSess.sessionId);
    await cdp.send('Target.activateTarget', { targetId: other.targetId });
    await sleep(2000);

    out.hidden = await evalJs(cdp, sessionId, `(() => {
      const P = window.__P || {};
      return {
        hiddenNow: document.hidden,
        visNow: document.visibilityState,
        focusNow: document.hasFocus(),
        timerMax: P.timer ? P.timer.max : null
      };
    })()`);

    await cdp.send('Target.activateTarget', { targetId });
    await sleep(800);
    out.after = await evalJs(cdp, sessionId, 'window.__DFG_AFTER__ && window.__DFG_AFTER__()');

    // 真实（isTrusted = true）按键：页面在 document 捕获阶段注册的 keydown 必须依然被吞
    if (argv.keys === '1') {
      const before = await evalJs(cdp, sessionId, 'window.__P ? window.__P.keyCapNow : null');
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 123, nativeVirtualKeyCode: 123, key: 'F12', code: 'F12' }, sessionId);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 123, nativeVirtualKeyCode: 123, key: 'F12', code: 'F12' }, sessionId);
      await sleep(300);
      const afterKey = await evalJs(cdp, sessionId, 'window.__P ? window.__P.keyCapNow : null');
      out.trustedKey = { before, after: afterKey, swallowed: before === afterKey };
    }

    if (argv.withagent === '1') {
      const snap = () => evalJs(cdp, sessionId, `(() => {
        const keys = [];
        try { for (let i=0;i<sessionStorage.length;i++) keys.push(sessionStorage.key(i)); } catch(e){}
        const hiddenAtStart = window.__P ? window.__P.hidden : undefined;
        return {
          hidden: document.hidden,
          vis: document.visibilityState,
          stateHiddenAtPageStart: hiddenAtStart,
          storageKeys: keys,
          apiGetItem: (() => { try { return keys.map(k => sessionStorage.getItem(k)).filter(Boolean).length; } catch(e){ return -1; } })(),
          hookGlobals: Object.getOwnPropertyNames(window).filter(k => /dfg|hook/i.test(k)).join(','),
          fsElement: !!document.fullscreenElement,
          fsMatches: document.documentElement.matches(':fullscreen'),
          inner: window.innerWidth + 'x' + window.innerHeight,
          screen: screen.width + 'x' + screen.height,
          fsHits: window.__P ? window.__P.fsHits : null,
          fsPropHits: window.__P ? window.__P.fsPropHits : null,
          probeVisProp: window.__P ? window.__P.probeVisProp : null
        };
      })()`);
      out.agentPass1 = await snap();
      await cdp.send('Page.reload', {}, sessionId);
      await sleep(1500);
      out.agentPass2 = await snap();
    }

    out.ok = true;
  } catch (e) {
    out.error = e.message;
  } finally {
    try { child.kill(); } catch (e) {}
    srv.close();
    console.log(JSON.stringify(out, null, 2));
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
    process.exit(out.ok ? 0 : 1);
  }
})();
