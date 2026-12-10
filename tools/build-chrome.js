/* 打包 Chrome 版：把当前源码收成一个干净的 zip（路径分隔符统一为 /）。
 *
 * 和 build-firefox.js 的区别：Chrome 版不需要改 manifest，只是把该发的东西打进去。
 * 默认只打运行时文件（与 Release 里的包一致）；`--with-dev=1` 会把 tests/ tools/ 一起带上，
 * 方便解压后直接跑自测。两种情况都跳过 .git、node_modules、dist、临时 profile。
 *
 * 用法：
 *   node tools/build-chrome.js
 *   node tools/build-chrome.js --out=../dfg-focus-guard-1.3.0-chrome.zip
 *   node tools/build-chrome.js --with-dev=1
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

const OUT = path.resolve(ROOT, argv.out || path.join('dist', 'dfg-focus-guard-chrome.zip'));
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.acl-recovery', '.dfg-test-ext']);
const SKIP_FILES = new Set(['.DS_Store']);

const log = (s) => console.log(s);

/* ---------------------------- 收集文件 ---------------------------- */
function walk(dir, base, out) {
  for (const name of fs.readdirSync(dir).sort()) {
    const abs = path.join(dir, name);
    const rel = base ? base + '/' + name : name;
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name) || name.indexOf('.dfg-test-ext') === 0) continue;
      walk(abs, rel, out);
    } else if (!SKIP_FILES.has(name)) {
      out.push({ abs, rel, size: st.size });
    }
  }
  return out;
}

/* ---------------------------- 最小 ZIP ---------------------------- */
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

function writeZip(files, zipPath) {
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
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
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
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(stamp.time, 12);
    central.writeUInt16LE(stamp.date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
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
}

/* ---------------------------- 主流程 ---------------------------- */
/* 默认只打“运行时文件”，与 GitHub Release 里的包保持一致；
   要把 tests/ tools/ 一起打进去，用 --with-dev=1。 */
const RUNTIME = [
  'manifest.json', 'README.md', 'README.en.md', 'LICENSE', 'CHANGELOG.md',
  'src/hook.js', 'src/agent.js',
  'ui/popup.html', 'ui/popup.css', 'ui/popup.js',
  'icons/16.png', 'icons/32.png', 'icons/48.png', 'icons/128.png'
];

function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  if (manifest.manifest_version !== 3) { throw new Error('manifest_version 不是 3'); }
  if ('browser_specific_settings' in manifest) {
    throw new Error('这是 Firefox 版 manifest，Chrome 包应当用仓库根目录的 manifest.json');
  }

  const withDev = argv['with-dev'] === '1';
  const files = withDev
    ? walk(ROOT, '', [])
    : RUNTIME.map((rel) => {
      const abs = path.join(ROOT, rel);
      if (!fs.existsSync(abs)) { throw new Error('缺少 ' + rel); }
      return { abs, rel, size: fs.statSync(abs).size };
    });

  const must = ['manifest.json', 'src/hook.js', 'src/agent.js', 'ui/popup.html', 'ui/popup.js', 'ui/popup.css'];
  for (const m of must) {
    if (!files.some((f) => f.rel === m)) throw new Error('缺少 ' + m);
  }

  writeZip(files, OUT);
  const bytes = fs.statSync(OUT).size;

  log('== 打包 Chrome 版 ==');
  log('  \u2713 ' + files.length + ' 个文件，' + bytes + ' 字节' + (withDev ? '（含 tests/tools）' : '（仅运行时）'));
  log('  \u2713 manifest ' + manifest.version + '（MV' + manifest.manifest_version + '）');
  log('  \u2713 输出: ' + OUT);
  log('\n用法：解压后 chrome://extensions → 开发者模式 → 加载已解压的扩展程序');
}

main();
