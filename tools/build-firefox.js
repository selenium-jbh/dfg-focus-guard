/* 从 Chrome 版构建 Firefox 版（MV3，Firefox 128+）。
 *
 * 同一份 src/hook.js、src/agent.js、ui/popup.* 逐字节复用 —— 两个浏览器跑的是同一套逻辑，
 * 差异只落在 manifest 上：
 *   · 去掉 Chrome 专有的 minimum_chrome_version
 *   · 加 browser_specific_settings.gecko（id / strict_min_version / 数据收集声明）
 *   · 加 host_permissions（Firefox MV3 的 host 权限必须显式声明）
 *   · 保留 content_scripts 的 world: "MAIN"（Firefox 128 起支持；hook 必须和页面同 realm）
 *
 * 用法：
 *   node tools/build-firefox.js
 *   node tools/build-firefox.js --out=../dfg-focus-guard-1.2.2-firefox --xpi=../dfg-focus-guard-1.2.2-firefox.xpi
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');
const argv = {};
for (const a of process.argv.slice(2)) {
  const m = /^--([^=]+)=(.*)$/.exec(a);
  if (m) argv[m[1]] = m[2];
}

const OUT = path.resolve(ROOT, argv.out || path.join('dist', 'firefox'));
const XPI = argv.xpi ? path.resolve(ROOT, argv.xpi) : path.resolve(ROOT, 'dist', 'dfg-focus-guard-firefox.xpi');
const GEO_ID = argv.id || 'dfg-focus-guard@toys.local';
const MIN_FF = argv['min-firefox'] || '128.0';

const log = (s) => console.log(s);
let bad = 0;
function fail(msg) { bad++; console.error('  \u2717 ' + msg); }
function ok(msg) { console.log('  \u2713 ' + msg); }

/* ------------------------------------------------------------------ */
/* 1. 派生 Firefox manifest                                            */
/* ------------------------------------------------------------------ */
function buildManifest() {
  const chrome = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const ff = JSON.parse(JSON.stringify(chrome));

  delete ff.minimum_chrome_version;
  delete ff.update_url;

  ff.browser_specific_settings = {
    gecko: {
      id: GEO_ID,
      strict_min_version: MIN_FF,
      /* Firefox 140+ / AMO：声明不收集任何数据（本扩展全部处理都在本地） */
      data_collection_permissions: { required: ['none'] }
    }
  };

  /* Firefox MV3：content script 的 host 权限要显式写 here，file:// 还要用户在
     about:addons → 权限 里手动打开“访问文件网址”。 */
  ff.host_permissions = ['http://*/*', 'https://*/*', 'file:///*'];

  /* 工具栏按钮图标：Chrome 版没写 default_icon（用通用图标），Firefox 里补上 */
  if (ff.action && ff.icons) { ff.action.default_icon = Object.assign({}, ff.icons); }

  /* 需要 MAIN world 的那一条要显式声明 Firefox 版本；这里只做自检，不改内容 */
  const cs = ff.content_scripts || [];

  /* Firefox 不支持 match_origin_as_fallback（blob:/data: 子帧）；删掉避免 lint 报未知键。
     about:blank / srcdoc 仍由 match_about_blank 覆盖。 */
  for (const c of cs) { delete c.match_origin_as_fallback; }

  const main = cs.find((c) => String(c.world || '').toUpperCase() === 'MAIN');
  if (!main) { fail('content_scripts 里找不到 world: MAIN 的 hook'); }
  if (!cs.every((c) => c.run_at === 'document_start')) { fail('有 content script 不在 document_start'); }
  if (!cs.some((c) => c.match_about_blank)) { fail('about:blank 子帧未覆盖'); }
  return ff;
}

/* ------------------------------------------------------------------ */
/* 2. 复制运行时文件（不含 tests / tools，保持扩展包干净）               */
/* ------------------------------------------------------------------ */
const COPY = [
  'icons/16.png', 'icons/32.png', 'icons/48.png', 'icons/128.png',
  'src/hook.js', 'src/agent.js',
  'ui/popup.html', 'ui/popup.css', 'ui/popup.js',
  'LICENSE'
];

function copyFile(rel) {
  const from = path.join(ROOT, rel);
  const to = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

function writeReadme(manifest) {
  const text = `# DFG 焦点守护 · Firefox 版

由 \`tools/build-firefox.js\` 从 Chrome 版（${manifest.version}）生成。
运行逻辑与 Chrome 版**逐字节相同**（\`src/hook.js\`、\`src/agent.js\`、\`ui/\` 原样复用），
只有 manifest 按 Firefox 的要求改写。

- 最低版本：Firefox ${MIN_FF}（依赖 \`content_scripts.world: "MAIN"\`）
- 扩展 ID：\`${manifest.browser_specific_settings.gecko.id}\`
- 权限：storage、tabs、全站 host（http/https/file）

## 安装

### 临时加载（开发/自用，重启浏览器后失效）
1. 打开 \`about:debugging#/runtime/this-firefox\`
2. 点 **临时载入附加组件**，选中本目录里的 \`manifest.json\`
3. 打开目标站点 → 点工具栏图标 → 打开 **本站启用** → 刷新页面

### 打包成 xpi
构建产物位于 \`dist/dfg-focus-guard-firefox.xpi\`（可用 \`--xpi=<路径>\` 改名/改目录）。
正式版 Firefox 只接受签名过的 xpi：把 xpi 提交到 addons.mozilla.org 做 unlisted 签名，
或使用 Firefox Developer Edition / Nightly 并设置
\`about:config\` → \`xpinstall.signatures.required = false\`。

## 与 Chrome 版的差异

| 项 | Chrome | Firefox |
| --- | --- | --- |
| manifest | \`minimum_chrome_version\` | \`browser_specific_settings.gecko\` |
| 主世界注入 | \`world: "MAIN"\` | 同一写法，Firefox 128+ 支持 |
| 扩展 API | \`chrome.*\` | 沿用 \`chrome.*\`（Firefox 自带兼容层） |
| file:// | 在扩展详情里打开“允许访问文件网址” | about:addons → 权限 → 打开“访问文件网址” |
| 安装 | 加载已解压的扩展程序 | about:debugging 临时载入 / 签名 xpi |

## 已知限制

- 真实的全屏（F11 / 浏览器原生全屏按钮）不会被伪造；假全屏只改页面看到的 API 与事件。
- 纯 CSS \`:fullscreen\` 规则依赖浏览器真实状态，假全屏下不完全一致（与 Chrome 版相同）。
- \`file://\` 页面未授权文件访问时，content script 不会注入，弹窗会显示“未注入”。

## 自检

\`\`\`bash
node tools/config-sync.js                                   # 三处模块键名/默认值一致性
node tools/hook-smoke.js                                    # Node 假 DOM 单测（79 项）
node tools/agent-smoke.js                                   # agent 单测（15 项）
node tools/popup-smoke.js                                    # 弹窗单测（10 项）
node tools/firefox-test.js --ext=dist/firefox
npx web-ext lint --source-dir dist/firefox
\`\`\`

\`firefox-test.js\` 只用本机 Firefox + Marionette（不需要 geckodriver），临时 profile 用完即删。
\`web-ext lint\` 在当前配置下是 **0 error / 2 warning**：两条都是「\`strict_min_version\` 128
早于 Firefox 140 引入 \`data_collection_permissions\`」的提示，不是错误；桌面 Firefox 140+
不会再提示。想把下限抬到 140 用 \`--min-firefox=140.0\` 重新构建即可。
`;
  fs.writeFileSync(path.join(OUT, 'README.firefox.md'), text, 'utf8');
}

/* ------------------------------------------------------------------ */
/* 3. 最小 ZIP 写入器（xpi 就是 zip；路径分隔符必须是 /）               */
/* ------------------------------------------------------------------ */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0 ^ -1;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xFF];
  return (c ^ -1) >>> 0;
}

function dosTime(d) {
  const time = ((d.getHours() & 0x1F) << 11) | ((d.getMinutes() & 0x3F) << 5) | ((d.getSeconds() / 2) & 0x1F);
  const date = (((d.getFullYear() - 1980) & 0x7F) << 9) | (((d.getMonth() + 1) & 0x0F) << 5) | (d.getDate() & 0x1F);
  return { time, date };
}

function walk(dir, base, out) {
  for (const name of fs.readdirSync(dir).sort()) {
    const abs = path.join(dir, name);
    const rel = base ? base + '/' + name : name;
    const st = fs.statSync(abs);
    if (st.isDirectory()) walk(abs, rel, out);
    else out.push({ abs, rel });
  }
  return out;
}

function writeZip(dir, zipPath) {
  const files = walk(dir, '', []);
  const stamp = dosTime(new Date());
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const f of files) {
    const data = fs.readFileSync(f.abs);
    const comp = zlib.deflateRawSync(data, { level: 9 });
    const name = Buffer.from(f.rel, 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);       // version needed
    local.writeUInt16LE(0x0800, 6);   // UTF-8 名字
    local.writeUInt16LE(8, 8);        // deflate
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);     // version made by
    central.writeUInt16LE(20, 6);     // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(stamp.time, 12);
    central.writeUInt16LE(stamp.date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);     // extra
    central.writeUInt16LE(0, 32);     // comment
    central.writeUInt16LE(0, 34);     // disk
    central.writeUInt16LE(0, 36);     // internal attrs
    central.writeUInt32LE(0, 38);     // external attrs
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + comp.length;
  }

  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  fs.writeFileSync(zipPath, Buffer.concat([...locals, cd, eocd]));
  return { count: files.length, bytes: fs.statSync(zipPath).size };
}

/* ------------------------------------------------------------------ */
/* 4. 主流程                                                           */
/* ------------------------------------------------------------------ */
function main() {
  log('== 构建 Firefox 版 ==');
  const manifest = buildManifest();
  if (bad) { process.exit(1); }
  ok('manifest 转换完成（gecko id=' + GEO_ID + ', min=' + MIN_FF + '）');

  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  for (const rel of COPY) {
    if (!fs.existsSync(path.join(ROOT, rel))) { fail('缺少文件 ' + rel); continue; }
    copyFile(rel);
  }
  if (bad) { process.exit(1); }
  ok('运行时文件已复制（' + COPY.length + ' 个）');

  writeReadme(manifest);
  ok('README.firefox.md 已生成');

  /* 自检：manifest 里不该出现 Chrome 专有键，且必须能解析 */
  const outManifest = JSON.parse(fs.readFileSync(path.join(OUT, 'manifest.json'), 'utf8'));
  if ('minimum_chrome_version' in outManifest) { fail('Firefox manifest 仍有 minimum_chrome_version'); }
  if (outManifest.manifest_version !== 3) { fail('manifest_version 不是 3'); }
  if (!outManifest.browser_specific_settings) { fail('缺少 browser_specific_settings'); }
  if (bad) { process.exit(1); }
  ok('产物自检通过');

  const zip = writeZip(OUT, XPI);
  ok('xpi: ' + path.relative(ROOT, XPI) + '（' + zip.count + ' 个文件，' + zip.bytes + ' 字节）');
  log('\n输出目录: ' + OUT);
  log('输出 xpi : ' + XPI);
}

main();
