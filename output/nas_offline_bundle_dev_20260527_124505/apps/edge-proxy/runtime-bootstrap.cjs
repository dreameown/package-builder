const fs = require('fs');
const path = require('path');
const util = require('util');

function readPackageType() {
  try {
    const pkgPath = path.join(__dirname, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return pkg.type || '(unset)';
  } catch (err) {
    return `(unreadable: ${err && err.message ? err.message : err})`;
  }
}

function dumpError(kind, err) {
  console.error(`[runtime-bootstrap] ${kind}`);
  console.error(`[runtime-bootstrap] node=${process.version} platform=${process.platform} arch=${process.arch}`);
  console.error(`[runtime-bootstrap] cwd=${process.cwd()}`);
  console.error(`[runtime-bootstrap] dirname=${__dirname}`);
  console.error(`[runtime-bootstrap] package.type=${readPackageType()}`);
  console.error(`[runtime-bootstrap] NODE_OPTIONS=${process.env.NODE_OPTIONS || ''}`);
  console.error(`[runtime-bootstrap] error.name=${err && err.name ? err.name : ''}`);
  console.error(`[runtime-bootstrap] error.message=${err && err.message ? err.message : err}`);
  console.error(`[runtime-bootstrap] error.stack=${err && err.stack ? err.stack : util.inspect(err, { depth: 8 })}`);
  if (err && err.cause) {
    console.error(`[runtime-bootstrap] error.cause=${util.inspect(err.cause, { depth: 8 })}`);
  }
}

process.on('uncaughtException', err => {
  dumpError('uncaughtException', err);
  process.exit(1);
});

process.on('unhandledRejection', err => {
  dumpError('unhandledRejection', err);
  process.exit(1);
});

try {
  require('./index.js');
} catch (err) {
  dumpError('startup require failed', err);
  process.exit(1);
}
