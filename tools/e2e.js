/* 开发用：真机 Chrome 端到端验证（CDP 驱动，不依赖任何第三方包）
   用法：
     node dev/e2e.js --ext=<扩展目录> --url=<测试页>            # 用 --load-extension 装载
     node dev/e2e.js --url=<测试页>                             # 不传 --ext，验证“外部安装是否生效”
*/
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CHROME = process.env.DFG_CHROME ||
  path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe');

const argv = {};
for (const a of process.argv.slice(2)) {
  const m = /^--([^=]+)=(.*)$/.exec(a);
  if (m) argv[m[1]] = m[2];
}

const URL_ = argv.url || 'http://127.0.0.1:8123/detector.html';
const EXT = argv.ext || '';
const PORT = Number(argv.port || 9333);
const KEEP = argv.keep === '1';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dfg-e2e-'));

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitVersion(timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (r.ok) return await r.json();
    } catch (e) {}
    await sleep(200);
  }
  throw new Error('CDP 端口没起来');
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
        if (msg.error) reject(new Error(msg.error.message + ' / ' + JSON.stringify(msg.error.data || '')));
        else resolve(msg.result);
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
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('CDP 超时: ' + method)); }
      }, 20000);
    });
  }
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener('open', () => resolve(new CDP(ws)));
    ws.addEventListener('error', (e) => reject(new Error('ws 连接失败')));
  });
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

// 直接把脚本丢进页面主世界执行，捕获任何异常（用于定位 content script 为什么没生效）
async function evalFile(cdp, sessionId, file) {
  const src = fs.readFileSync(file, 'utf8');
  const r = await cdp.send('Runtime.evaluate', {
    expression: src, returnByValue: true, awaitPromise: true, allowUnsafeEvalBlockedByCSP: true
  }, sessionId);
  return {
    threw: !!r.exceptionDetails,
    error: r.exceptionDetails
      ? ((r.exceptionDetails.exception && (r.exceptionDetails.exception.description || r.exceptionDetails.exception.value)) || r.exceptionDetails.text)
      : null
  };
}

async function openPage(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  if (url && url !== 'about:blank') {
    await cdp.send('Page.navigate', { url }, sessionId);
  }
  // 等到目标 URL 真正就绪（不是 about:blank 的 complete），整体限时 12 秒
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    try {
      const st = await evalJs(cdp, sessionId, '({ ready: document.readyState, href: location.href })');
      if (st && st.ready === 'complete' && st.href === url) { break; }
    } catch (e) {}
    await sleep(150);
  }
  await sleep(500);
  return { targetId, sessionId };
}

(async () => {
  const watchdog = setTimeout(() => {
    console.log(JSON.stringify({ ok: false, error: 'watchdog 45s', stage: global.__stage || '?' }));
    process.exit(3);
  }, 45000);
  watchdog.unref && watchdog.unref();

  const logs = path.join(profile, 'chrome.log');
  const args = [
    `--user-data-dir=${argv.profile || profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,ChromeWhatsNewUI',
    `--remote-debugging-port=${PORT}`,
    '--remote-allow-origins=*',
    '--window-size=1280,900',
    '--enable-logging',
    '--v=1',
    `--log-file=${logs}`,
    'about:blank'
  ];
  if (EXT) {
    args.unshift(`--load-extension=${EXT}`);
    if (!argv.profile) { args.unshift(`--disable-extensions-except=${EXT}`); }
  }

  console.log('启动 Chrome:', CHROME);
  console.log('参数:', args.filter((a) => a.startsWith('--load') || a.startsWith('--disable-extensions')).join(' ') || '(无扩展参数)');
  const child = spawn(CHROME, args, { stdio: 'ignore', detached: false });

  let cdp;
  const out = { ok: false };
  try {
    const ver = await waitVersion(25000);
    out.browser = ver.Browser;
    global.__stage = 'version-ok';
    cdp = await connect(ver.webSocketDebuggerUrl);

    const page = await openPage(cdp, URL_);
    global.__stage = 'page-open';

    // 自签名证书：点掉“高级 → 继续前往”，这个决定会记进 profile，之后不再弹出
    if (argv.bypass === '1') {
      const st0 = await evalJs(cdp, page.sessionId, '({ href: location.href, proto: location.protocol })');
      if (st0 && String(st0.href).startsWith('chrome-error')) {
        out.certInterstitial = true;
        await evalJs(cdp, page.sessionId, `(() => {
          const reach = (root) => {
            if (!root) return null;
            const direct = root.querySelector && root.querySelector('#proceed-link');
            if (direct) return direct;
            const kids = root.querySelectorAll ? root.querySelectorAll('*') : [];
            for (const k of kids) { const r = reach(k.shadowRoot); if (r) return r; }
            return null;
          };
          const a = reach(document);
          if (!a) return 'no-link';
          a.click();
          return 'clicked';
        })()`);
        await sleep(3500);
        const st1 = await evalJs(cdp, page.sessionId, '({ href: location.href, title: document.title })');
        out.afterBypass = st1;
        // 重开一次同一个 URL（点“继续前往”后通常会自动跳转）
        if (String(st1.href).startsWith('chrome-error')) {
          await cdp.send('Page.navigate', { url: URL_ }, page.sessionId);
          await sleep(3500);
          out.afterBypass2 = await evalJs(cdp, page.sessionId, '({ href: location.href, title: document.title })');
        }
      }
    }

    const other = await openPage(cdp, 'about:blank');
    global.__stage = 'other-open';

    out.hook = await evalJs(cdp, page.sessionId,
      'typeof __DFG_HOOK__ === "object" ? __DFG_HOOK__.state() : "no-hook"');
    out.page = await evalJs(cdp, page.sessionId,
      '({ href: location.href, title: document.title, bodyHead: (document.body ? document.body.innerText : "").slice(0, 160), dfg: document.documentElement ? document.documentElement.getAttribute("data-dfg") : null })');
    if (argv.shot) {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, page.sessionId);
      fs.writeFileSync(argv.shot, Buffer.from(shot.data, 'base64'));
      out.shot = argv.shot;
    }
    if (argv.expr) {
      out.expr = await evalJs(cdp, page.sessionId, argv.expr);
    }
    if (argv.exprfile) {
      out.expr = await evalJs(cdp, page.sessionId, fs.readFileSync(argv.exprfile, 'utf8'));
    }
    if (argv.inject) {
      out.inject = await evalFile(cdp, page.sessionId, argv.inject);
      out.afterInject = await evalJs(cdp, page.sessionId,
        'typeof __DFG_HOOK__ === "object" ? __DFG_HOOK__.state() : "no-hook"');
    }
    if (argv.extpage === '1') {
      const ep = await openPage(cdp, 'chrome://extensions');
      out.extensions = await evalJs(cdp, ep.sessionId, `(() => {
        const mgr = document.querySelector('extensions-manager');
        if (!mgr || !mgr.shadowRoot) return 'no-manager';
        const list = mgr.shadowRoot.querySelector('extensions-item-list');
        const items = list && list.shadowRoot ? Array.from(list.shadowRoot.querySelectorAll('extensions-item')) : [];
        const names = items.map((i) => {
          const n = i.shadowRoot && i.shadowRoot.querySelector('#name');
          return n ? n.textContent.trim() : '?';
        });
        const ids = items.map((i) => i.getAttribute('id'));
        const detail = items.map((i) => {
          const q = (s) => (i.shadowRoot ? i.shadowRoot.querySelector(s) : null);
          const tg = q('#enableToggle');
          const warn = q('#warnings');
          const d = q('#description');
          return {
            id: i.getAttribute('id'),
            enabled: tg ? !!tg.checked : null,
            warn: warn ? warn.textContent.trim().slice(0, 160) : '',
            desc: d ? d.textContent.trim().slice(0, 60) : ''
          };
        });
        return { count: items.length, names: names, ids: ids, detail: detail,
                 text: (list && list.shadowRoot ? list.shadowRoot.textContent : '').replace(/\\s+/g, ' ').slice(0, 400) };
      })()`);
    }

    // 把当前标签切到后台：真实触发 visibilitychange / blur
    await cdp.send('Target.activateTarget', { targetId: other.targetId });
    await sleep(900);

    out.hiddenAfterSwitch = await evalJs(cdp, page.sessionId,
      '({ hidden: document.hidden, vis: document.visibilityState, focus: document.hasFocus(), dw: window.outerWidth - window.innerWidth, dh: window.outerHeight - window.innerHeight, score: (document.getElementById("score")||{}).textContent, verdict: (document.getElementById("verdict")||{}).textContent })');

    out.rows = await evalJs(cdp, page.sessionId,
      '(document.getElementById("list")||{innerText:""}).innerText');

    // 切回前台，确认恢复后依然正确
    await cdp.send('Target.activateTarget', { targetId: page.targetId });
    await sleep(600);
    out.backToFront = await evalJs(cdp, page.sessionId,
      '({ hidden: document.hidden, vis: document.visibilityState, score: (document.getElementById("score")||{}).textContent })');

    out.ok = true;
  } catch (e) {
    out.error = e.message;
  } finally {
    try { if (cdp) cdp.ws.close(); } catch (e) {}
    if (!KEEP) { try { child.kill(); } catch (e) {} }
    console.log(JSON.stringify(out, null, 2));
    if (!KEEP) {
      await sleep(400);
      try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
    }
    process.exit(out.ok ? 0 : 1);
  }
})();
