/* 开发用：复制一份扩展并把本地自测服务器加入白名单（只用于端到端验证）
   用法：node dev/make-test-ext.js <源目录> <目标目录> [host:port] */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const src = process.argv[2];
const dst = process.argv[3];
const host = process.argv[4] || '127.0.0.1:8123';

if (!src || !dst) {
  console.error('用法：node tools/make-test-ext.js <源目录> <目标目录> [host:port]');
  process.exit(2);
}

fs.rmSync(dst, { recursive: true, force: true });
fs.cpSync(src, dst, { recursive: true });

function patch(rel, from, to) {
  const fp = path.join(dst, rel);
  const before = fs.readFileSync(fp, 'utf8');
  if (!before.includes(from)) {
    console.error('补丁锚点不存在，脚本需要更新:', rel, '::', from);
    process.exit(3);
  }
  const after = before.split(from).join(to);
  fs.writeFileSync(fp, after, 'utf8');
  const buf = fs.readFileSync(fp);
  console.log(rel, '已打补丁', 'BOM:', buf[0] === 0xef);
}

// agent 侧：把测试站点设为默认启用
patch('src/agent.js', 'var DEFAULT_SITES = {};', `var DEFAULT_SITES = { '${host}': true };`);
// hook 侧：测试副本默认武装（真实版本依赖 sessionStorage 里 agent 写下的判断）
patch('src/hook.js', 'ARMED = hint === \'on\';', 'ARMED = hint !== \'off\';');

// 自测页也复制一份到副本里，方便直接加载
fs.mkdirSync(path.join(dst, 'tests'), { recursive: true });
fs.copyFileSync(path.join(src, 'tests', 'detector.html'), path.join(dst, 'tests', 'detector.html'));
console.log('完成:', dst);
