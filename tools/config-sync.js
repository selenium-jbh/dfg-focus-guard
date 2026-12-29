/* 一致性校验：hook / agent / popup 三处的模块键名、顺序、默认值必须完全一致。
   这三份表是手写的（扩展没有打包器，同时要给 MAIN world、ISOLATED world、弹窗用），
   历史上最容易在这里漂移 —— 一旦顺序不同，位图配置就会错位。
   用法：node tools/config-sync.js */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let bad = 0;
function ok(name, extra) { console.log('  \u2713 ' + name + (extra ? '  [' + extra + ']' : '')); }
function no(name, extra) { bad++; console.log('  \u2717 ' + name + (extra ? '  [' + extra + ']' : '')); }

function block(src, start) {
  const i = src.indexOf(start);
  if (i < 0) return '';
  let depth = 0, j = i + start.length - 1;
  for (; j < src.length; j++) {
    const c = src[j];
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') { depth--; if (depth === 0) { j++; break; } }
  }
  return src.slice(i, j);
}

const hook = read('src/hook.js');
const agent = read('src/agent.js');
const popup = read('ui/popup.js');

/* hook: var KEYS = [...] */
const hookKeysSrc = block(hook, 'var KEYS = [');
const hookKeys = (hookKeysSrc.match(/'([a-zA-Z]+)'/g) || []).map((s) => s.slice(1, -1));

/* hook: var DEFAULTS = {...} */
const hookDefaultsSrc = block(hook, 'var DEFAULTS = {');
const hookDefaults = {};
(hookDefaultsSrc.match(/([a-zA-Z]+)\s*:\s*(true|false)/g) || []).forEach((kv) => {
  const m = /([a-zA-Z]+)\s*:\s*(true|false)/.exec(kv);
  hookDefaults[m[1]] = m[2] === 'true';
});

/* agent: var KEYS = [...]（真正用于位图打包的数组） */
const agentKeysSrc = block(agent, 'var KEYS = [');
const agentKeys = (agentKeysSrc.match(/'([a-zA-Z]+)'/g) || []).map((s) => s.slice(1, -1));

/* agent: var DEFAULT_CFG = {...} */
const agentCfgSrc = block(agent, 'var DEFAULT_CFG = {');
const agentCfg = {};
const agentOrder = [];
(agentCfgSrc.match(/([a-zA-Z]+)\s*:\s*(true|false)/g) || []).forEach((kv) => {
  const m = /([a-zA-Z]+)\s*:\s*(true|false)/.exec(kv);
  agentCfg[m[1]] = m[2] === 'true';
  agentOrder.push(m[1]);
});

/* popup: MODULES = [ { key: 'x', ... } ] */
const popupModSrc = block(popup, 'var MODULES = [');
const popupKeys = (popupModSrc.match(/key:\s*'([a-zA-Z]+)'/g) || []).map((s) => /'([a-zA-Z]+)'/.exec(s)[1]);

/* popup: DEFAULT_OFF = { a: 1, b: 1 } */
const offSrc = block(popup, 'var DEFAULT_OFF = {');
const offKeys = new Set((offSrc.match(/([a-zA-Z]+)\s*:\s*1/g) || []).map((s) => /([a-zA-Z]+)/.exec(s)[1]));

console.log('== 模块键名与顺序 ==');
const sameOrder = (a, b) => a.length === b.length && a.every((k, i) => k === b[i]);
if (sameOrder(hookKeys, agentOrder)) ok('hook.KEYS == agent.DEFAULT_CFG', hookKeys.length + ' 项');
else no('hook.KEYS != agent.DEFAULT_CFG', hookKeys.join(',') + ' vs ' + agentOrder.join(','));
if (sameOrder(hookKeys, agentKeys)) ok('hook.KEYS == agent.KEYS（位图打包顺序）', agentKeys.length + ' 项');
else no('hook.KEYS != agent.KEYS（位图打包顺序）', hookKeys.join(',') + ' vs ' + agentKeys.join(','));
if (sameOrder(hookKeys, popupKeys)) ok('hook.KEYS == popup.MODULES', popupKeys.length + ' 项');
else no('hook.KEYS != popup.MODULES', hookKeys.join(',') + ' vs ' + popupKeys.join(','));

console.log('== 默认值 ==');
let dOk = true;
for (const k of hookKeys) {
  if (hookDefaults[k] !== agentCfg[k]) { dOk = false; no('默认值不一致: ' + k, 'hook=' + hookDefaults[k] + ' agent=' + agentCfg[k]); }
}
if (dOk) ok('hook.DEFAULTS == agent.DEFAULT_CFG');

let oOk = true;
for (const k of hookKeys) {
  const shouldOff = agentCfg[k] === false;
  if (offKeys.has(k) !== shouldOff) { oOk = false; no('popup.DEFAULT_OFF 与默认值不符: ' + k, 'off=' + offKeys.has(k) + ' default=' + agentCfg[k]); }
}
if (oOk) ok('popup.DEFAULT_OFF 与 agent 默认值一致', offKeys.size + ' 项默认关闭');

console.log('== 版本号 ==');
const manifest = JSON.parse(read('manifest.json'));
const pkg = JSON.parse(read('package.json'));
if (manifest.version === pkg.version) ok('manifest.version == package.version', manifest.version);
else no('manifest.version != package.version', manifest.version + ' vs ' + pkg.version);

/* 文档漂移是 1.4.6 之前真实发生过的事（README 还写着 16 位位图 / 15 项 agent / v1.4.4），
   这里把最容易漂的几处（模块数、位宽、版本示例）钉在 manifest/KEYS 上。 */
console.log('== 文档一致性 ==');
const readmeDoc = read('README.md');
const readmeEnDoc = read('README.en.md');
const installDoc = read('docs/install-without-flag.md');
const modM = readmeDoc.match(/(\d+)\s*个模块可单独开关/);
if (modM && Number(modM[1]) === hookKeys.length) ok('README 模块数 = KEYS.length', hookKeys.length);
else no('README 模块数与 KEYS.length 不一致', (modM ? modM[1] : '?') + ' vs ' + hookKeys.length);
const bitsM = readmeDoc.match(/武装位 \+ (\d+) 位模块位图/);
if (bitsM && Number(bitsM[1]) === hookKeys.length) ok('README 位图位宽 = KEYS.length', hookKeys.length);
else no('README 位图位宽与 KEYS.length 不一致', (bitsM ? bitsM[1] : '?') + ' vs ' + hookKeys.length);
const popupVerM = readmeDoc.match(/底部显示 `v([0-9.]+)`/);
if (popupVerM && popupVerM[1] === manifest.version) ok('README 弹窗版本示例 = manifest.version', manifest.version);
else no('README 弹窗版本示例过期', (popupVerM ? popupVerM[1] : '?') + ' vs ' + manifest.version);
const instVerM = installDoc.match(/DFG 焦点守护 ([0-9.]+)\*\*/);
if (instVerM && instVerM[1] === manifest.version) ok('install 文档版本 = manifest.version', manifest.version);
else no('install 文档版本过期', (instVerM ? instVerM[1] : '?') + ' vs ' + manifest.version);
if (readmeEnDoc.indexOf(hookKeys.length + ' individually switchable modules') >= 0 && readmeEnDoc.indexOf(hookKeys.length + '-bit module map') >= 0) ok('README.en 模块数与位宽 = KEYS.length', hookKeys.length);
else no('README.en 模块数/位宽与 KEYS.length 不一致', hookKeys.length);

console.log('== manifest 关键项 ==');
if (manifest.manifest_version === 3) ok('manifest_version = 3');
else no('manifest_version 不是 3');
const cs = manifest.content_scripts || [];
const main = cs.find((c) => (c.world || '').toUpperCase() === 'MAIN');
if (main && main.run_at === 'document_start' && main.all_frames) ok('hook 在 MAIN world / document_start / all_frames');
else no('hook 的 content_scripts 配置不符合预期');
if (cs.every((c) => c.run_at === 'document_start')) ok('所有 content script 都在 document_start');
else no('有 content script 不在 document_start');
if (cs.some((c) => c.match_about_blank)) ok('about:blank / srcdoc 子帧已覆盖（match_about_blank）');
else no('about:blank 子帧没覆盖');
if (main && main.match_origin_as_fallback) ok('blob:/data: 子帧已覆盖（match_origin_as_fallback）');
else no('blob:/data: 子帧没覆盖（缺 match_origin_as_fallback）');

/* marker 是 hook 与 agent 唯一共享的二进制格式：两边必须逐位一致，
   否则写进去的读不出来，表现为“站点静默不武装”。 */
console.log('== marker 格式 ==');
const pick = (src, re) => { const m = src.match(re); return m ? m[1] : null; };
const hookMag = pick(hook, /var MARKER_MAGIC = '([^']+)'/);
const agentMag = pick(agent, /var MARKER_MAGIC = '([^']+)'/);
if (hookMag && hookMag === agentMag) ok('MARKER_MAGIC 一致', hookMag);
else no('MARKER_MAGIC 不一致', (hookMag || '?') + ' vs ' + (agentMag || '?'));

const hookVer = pick(hook, /var MARKER_V = (\d+)/);
const agentVer = pick(agent, /var MARKER_V = (\d+)/);
if (hookVer && hookVer === agentVer) ok('MARKER_V 一致', hookVer);
else no('MARKER_V 不一致', (hookVer || '?') + ' vs ' + (agentVer || '?'));

const pickXor = (src) => {
  const m = src.match(/var MARKER_XOR = \[([^\]]+)\]/);
  return m ? m[1].replace(/\s+/g, '') : null;
};
const hookXor = pickXor(hook), agentXor = pickXor(agent);
if (hookXor && hookXor === agentXor) ok('MARKER_XOR 一致');
else no('MARKER_XOR 不一致', (hookXor || '?') + ' vs ' + (agentXor || '?'));

const pickKeyRe = (src) => {
  const m = src.match(/var MARKER_KEY_RE = \/([^\/\n]+)\//);
  return m ? m[1] : null;
};
const hookKeyRe = pickKeyRe(hook), agentKeyRe = pickKeyRe(agent);
if (hookKeyRe && hookKeyRe === agentKeyRe) ok('MARKER_KEY_RE 一致', hookKeyRe);
else no('MARKER_KEY_RE 不一致', (hookKeyRe || '?') + ' vs ' + (agentKeyRe || '?'));

const legacyBits = (src) => /bitsLen < 8 \|\| bitsLen > KEYS\.length/.test(src) ? 'ok' : null;
const hookBits = legacyBits(hook), agentBits = legacyBits(agent);
if (hookBits && agentBits) ok('legacy 明文位长（8–17）一致');
else no('legacy 明文位长不一致', (hookBits || '?') + ' vs ' + (agentBits || '?'));


console.log(bad ? '\n结果：' + bad + ' 项不一致' : '\n结果：全部一致');
process.exit(bad ? 1 : 0);
