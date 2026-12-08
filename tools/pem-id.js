/* 开发用：从 PEM 私钥推导 Chrome 扩展 ID（SPKI DER → SHA256 → a-p） */
'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');

const pem = fs.readFileSync(process.argv[2]);
const key = crypto.createPublicKey(pem);
const der = key.export({ type: 'spki', format: 'der' });
const hex = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
const id = hex.replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
console.log(id);
