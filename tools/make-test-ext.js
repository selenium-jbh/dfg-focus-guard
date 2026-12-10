/* 开发用：复制一份扩展并把本地自测服务器加入白名单（只用于端到端验证）
   用法：node tools/make-test-ext.js <源目录> <目标目录> [host:port]
   目标目录若落在源目录里，会自动改写到系统临时目录（否则 cpSync 会拒绝自嵌套复制） */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const src = process.argv[2];
const dstArg = process.argv[3];
const host = process.argv[4] || '127.0.0.1:8123';

if (!src || !dstArg) {
  console.error('用法：node tools/make-test-ext.js <源目录> <目标目录> [host:port]');
  process.exit(2);
}

const srcAbs = path.resolve(src);
let dst = path.resolve(dstArg);

if (dst === srcAbs || dst.startsWith(srcAbs + path.sep)) {
  // 放到源目录的**同级**目录（不用系统临时目录：非 ASCII 用户名路径下 cpSync 会 EIO）
  dst = path.join(path.dirname(srcAbs), '.dfg-test-ext-' + Date.now());
  console.log('目标目录在源目录内部，改用同级目录:', dst);
}

fs.rmSync(dst, { recursive: true, force: true });
fs.cpSync(srcAbs, dst, { recursive: true });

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

// agent 侧：把测试站点设为默认启用，并打开调试接口（e2e 要读 __DFG_HOOK__.state()）
patch('src/agent.js', 'var DEFAULT_SITES = {};', `var DEFAULT_SITES = { '${host}': true };`);
patch('src/agent.js', 'exposeApi: false', 'exposeApi: true');
// hook 侧：测试副本默认武装（真实版本依赖 agent 写入的 marker）
patch('src/hook.js', 'var ARMED = false;', 'var ARMED = true;');
patch('src/hook.js', 'exposeApi: false', 'exposeApi: true');

console.log('完成:', dst);
