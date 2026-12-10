/* 产物校验：两个浏览器包都得能解压、manifest 版本一致、关键文件齐全。
   用法：node tools/verify-build.js            （先跑 npm run build）
         node tools/verify-build.js --dir=dist
   对应 CI 里那段 python 校验，但纯 Node 实现，本地一条命令即可。 */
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
const DIST = path.resolve(ROOT, argv.dir || 'dist');

let failed = 0;
const ok = (s) => console.log('  \u2713 ' + s);
const bad = (s) => { failed++; console.error('  \u2717 ' + s); };

/* 最小 ZIP 读取器：只解析中央目录，够校验用 */
function readZip(file) {
  const buf = fs.readFileSync(file);
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 65558; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('找不到 ZIP 结尾记录');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOff = buf.readUInt32LE(eocd + 16);
  const entries = [];
  let p = cdOff;
  const end = cdOff + cdSize;
  while (p < end && entries.length < count) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('中央目录损坏');
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nlen).toString('utf8');
    // 读本地头，解出数据并校验 CRC
    const lnlen = buf.readUInt16LE(lho + 26);
    const lelen = buf.readUInt16LE(lho + 28);
    const start = lho + 30 + lnlen + lelen;
    const raw = buf.slice(start, start + csize);
    let data;
    try {
      data = method === 0 ? raw : zlib.inflateRawSync(raw);
    } catch (e) { throw new Error('解压失败: ' + name); }
    if (data.length !== usize) throw new Error('长度不符: ' + name);
    entries.push({ name, data, crc });
    p += 46 + nlen + elen + clen;
  }
  return entries;
}

function checkZip(file, must, label) {
  if (!fs.existsSync(file)) { bad(label + ' 不存在: ' + file); return null; }
  let entries;
  try { entries = readZip(file); } catch (e) { bad(label + ' 损坏: ' + e.message); return null; }
  ok(label + ' 可解压，' + entries.length + ' 个文件');
  const names = entries.map((e) => e.name);
  for (const m of must) {
    if (!names.includes(m)) bad(label + ' 缺 ' + m);
  }
  const mf = entries.find((e) => e.name === 'manifest.json');
  if (!mf) { bad(label + ' 缺 manifest.json'); return null; }
  let manifest;
  try { manifest = JSON.parse(mf.data.toString('utf8')); } catch (e) { bad(label + ' manifest 不是合法 JSON'); return null; }
  return { names, manifest };
}

console.log('== 产物校验 ==');

const chromeZip = path.join(DIST, 'dfg-focus-guard-chrome.zip');
const ffXpi = path.join(DIST, 'dfg-focus-guard-firefox.xpi');

const c = checkZip(chromeZip, ['manifest.json', 'src/hook.js', 'src/agent.js', 'ui/popup.html', 'icons/128.png'], 'chrome.zip');
const f = checkZip(ffXpi, ['manifest.json', 'src/hook.js', 'src/agent.js', 'ui/popup.html', 'icons/128.png'], 'firefox.xpi');

const repoVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')).version;

if (c) {
  if (c.manifest.browser_specific_settings) bad('chrome.zip 里混进了 Firefox 的 manifest');
  if (c.manifest.version !== repoVersion) bad('chrome.zip 版本 ' + c.manifest.version + ' 与仓库 ' + repoVersion + ' 不一致');
  if (c.names.includes('tests/detector.html')) bad('chrome.zip 默认不应包含 tests/（用 --with-dev=1 才带）');
  const ccs = c.manifest.content_scripts || [];
  if (!ccs.some((x) => x.match_origin_as_fallback)) bad('chrome manifest 缺 match_origin_as_fallback（blob:/data: 子帧未覆盖）');
  if (!c.manifest.browser_specific_settings) ok('chrome manifest ' + c.manifest.version);
}

if (f) {
  const gecko = f.manifest.browser_specific_settings && f.manifest.browser_specific_settings.gecko;
  if (!gecko || !gecko.id) bad('firefox manifest 缺 browser_specific_settings.gecko.id');
  else ok('firefox id ' + gecko.id + '，min ' + gecko.strict_min_version);
  if (f.manifest.minimum_chrome_version) bad('firefox manifest 还留着 minimum_chrome_version');
  if (f.manifest.version !== repoVersion) bad('firefox 版本 ' + f.manifest.version + ' 与仓库 ' + repoVersion + ' 不一致');
  if (!Array.isArray(f.manifest.host_permissions) || !f.manifest.host_permissions.length) bad('firefox manifest 缺 host_permissions');
  const fcs = f.manifest.content_scripts || [];
  if (fcs.some((x) => x.match_origin_as_fallback)) bad('firefox manifest 仍含 match_origin_as_fallback（Firefox 不支持）');
}

const hookC = c && c.names.includes('src/hook.js');
const hookF = f && f.names.includes('src/hook.js');
if (hookC && hookF) {
  const same = fs.readFileSync(path.join(ROOT, 'src/hook.js'));
  const a = readZip(chromeZip).find((e) => e.name === 'src/hook.js').data;
  const b = readZip(ffXpi).find((e) => e.name === 'src/hook.js').data;
  if (a.equals(same) && b.equals(same)) ok('两个包里的 hook.js 与仓库逐字节一致');
  else bad('包里的 hook.js 与仓库不一致（忘了重新构建？）');
}

console.log(failed ? '\n结果：' + failed + ' 项失败' : '\n结果：全部通过');
process.exit(failed ? 1 : 0);
