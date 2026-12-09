/* 编码守卫：仓库里的文本文件必须是「UTF-8 无 BOM、可被严格解码、不含替换字符」。
   背景：Windows 中文环境的 PowerShell 5.1 / 记事本默认按 GBK(936) 读写，
   用它们编辑 UTF-8 文件会写出双重编码的乱码；这里把它变成一条可执行检查。
   用法：node tools/encoding-check.js */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const TEXT_EXT = new Set(['.js', '.json', '.md', '.html', '.css', '.txt', '.yml', '.yaml', '.ps1']);
const TEXT_NAME = new Set(['.gitattributes', '.gitignore', 'LICENSE']);
const SKIP_DIR = new Set(['.git', 'node_modules']);

const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIR.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { walk(p); continue; }
    if (TEXT_EXT.has(path.extname(e.name)) || TEXT_NAME.has(e.name)) files.push(p);
  }
})(ROOT);

let bad = 0;
const BOM = [0xef, 0xbb, 0xbf];

/* 反向 GBK 表：Unicode → 双字节。Node 只有 GBK 解码器，这里把 0x81–0xFE × 0x40–0xFE
   全部解一遍反推出编码表（约 2.4 万次 decode，毫秒级）。 */
function buildGbkEncoder() {
  const dec = new TextDecoder('gbk', { fatal: true });
  const map = new Map();
  for (let b1 = 0x81; b1 <= 0xfe; b1++) {
    for (let b2 = 0x40; b2 <= 0xfe; b2++) {
      if (b2 === 0x7f) continue;
      try {
        const s = dec.decode(new Uint8Array([b1, b2]));
        if (s.length === 1 && !map.has(s)) map.set(s, [b1, b2]);
      } catch (e) { /* 未定义码位 */ }
    }
  }
  return map;
}

/* 「UTF-8 中文被按 GBK 读过再存回去」的判据：
   把文本按 GBK 编码回字节，如果这些字节又能读出一段完整中文，
   说明这段文本原本是 UTF-8 字节的 GBK 视图。
   注意必须用「宽容解码」：原始字节里丢一个就会破坏对齐，严格解码必然失败。 */
function looksDoubleEncoded(text, enc) {
  const bytes = [];
  let unmappable = 0;
  let nonAscii = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code < 0x80) { bytes.push(code); continue; }
    nonAscii++;
    const pair = enc.get(ch);
    if (!pair) { unmappable++; bytes.push(0x3f); continue; }
    bytes.push(pair[0], pair[1]);
  }
  if (nonAscii < 8) return false;
  if (unmappable / nonAscii > 0.2) return false;   // GBK 里根本没有的字太多 → 正常文本
  const back = new TextDecoder('utf-8').decode(new Uint8Array(bytes));
  const cjk = (back.match(/[\u4e00-\u9fff]/g) || []).length;
  const broken = (back.match(/\uFFFD/g) || []).length;
  return cjk >= 8 && broken <= Math.max(2, Math.floor(cjk * 0.15));
}

const gbkEnc = (() => {
  try { return buildGbkEncoder(); } catch (e) { return null; }
})();

console.log('== 编码检查 ==');

for (const f of files) {
  const rel = path.relative(ROOT, f).replace(/\\/g, '/');
  const buf = fs.readFileSync(f);
  const problems = [];

  if (buf.length >= 3 && buf[0] === BOM[0] && buf[1] === BOM[1] && buf[2] === BOM[2]) {
    problems.push('含 UTF-8 BOM');
  }

  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (e) {
    problems.push('不是合法 UTF-8（' + e.message + '）');
  }

  if (text) {
    if (text.includes('\uFFFD')) problems.push('含替换字符 U+FFFD');
    if (/\r\n/.test(text) && path.extname(f) === '.js') problems.push('JS 文件里出现 CRLF');
    /* Windows PowerShell 5.1 把没有 BOM 的 .ps1 按 ANSI 解析：中文注释会被读成乱码，
       严重时直接让脚本解析失败（tools/update.ps1 就踩过一次，版本号读不出来）。
       所以 .ps1 一律只允许 ASCII。 */
    if (path.extname(f) === '.ps1' && /[^\x00-\x7F]/.test(text)) {
      problems.push('PowerShell 脚本必须纯 ASCII（PS 5.1 按 ANSI 解析 .ps1）');
    }
    if (gbkEnc && looksDoubleEncoded(text, gbkEnc)) {
      problems.push('疑似 GBK 双重编码乱码（把中文按 GBK 读进去再存成了 UTF-8）');
    }
  }

  if (problems.length) {
    bad++;
    console.log('  \u2717 ' + rel + '  →  ' + problems.join('；'));
  }
}

if (!bad) {
  console.log('  \u2713 ' + files.length + ' 个文本文件：UTF-8 无 BOM、严格可解码');
  console.log('\n结果：全部通过');
  process.exit(0);
}
console.log('\n结果：' + bad + ' 个文件有问题（用 VS Code 以 UTF-8 另存即可修复）');
process.exit(1);
