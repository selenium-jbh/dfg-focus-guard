/* 统一解析本机 Chrome 路径：Program Files / Program Files (x86) / LOCALAPPDATA 都试一遍。
   Windows 上 Chrome 经常是 per-user 安装（LOCALAPPDATA），只查 Program Files 会 ENOENT。
   也可用环境变量 DFG_CHROME 覆盖。 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

module.exports = function findChrome() {
  if (process.env.DFG_CHROME) { return process.env.DFG_CHROME; }
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const la = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    la ? path.join(la, 'Google', 'Chrome', 'Application', 'chrome.exe') : ''
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.existsSync(c)) { return c; } } catch (e) {}
  }
  return candidates[0] || 'chrome.exe';
};
