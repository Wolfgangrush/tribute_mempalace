import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Module = require('node:module');

function loadConfigWithSafeStorage(encryptionAvailable) {
  const configPath = require.resolve('../electron/config.cjs');
  delete require.cache[configPath];

  const fakeSafeStorage = {
    isEncryptionAvailable: () => encryptionAvailable,
    encryptString: (str) => Buffer.from(`ENC:${str}`, 'utf8'),
    decryptString: (buf) => {
      const s = buf.toString('utf8');
      if (!s.startsWith('ENC:')) throw new Error('Invalid encrypted payload');
      return s.slice(4);
    },
  };

  const origLoad = Module._load;
  Module._load = function (request) {
    if (request === 'electron') {
      return { safeStorage: fakeSafeStorage };
    }
    return origLoad.apply(this, arguments);
  };
  try {
    return require(configPath);
  } finally {
    Module._load = origLoad;
  }
}

test('writeApiKeys encrypts via safeStorage when available', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mempalace-cfg-enc-'));
  try {
    const cfg = loadConfigWithSafeStorage(true);
    cfg.init(tmpDir);

    const res = cfg.writeApiKeys({ anthropic: 'sk-ant-secret' });
    assert.equal(res.ok, true);

    const raw = fs.readFileSync(path.join(tmpDir, 'api-keys.bin'), 'utf8');
    assert.ok(raw.startsWith('ENC:'));
    assert.deepEqual(cfg.readApiKeys(), { anthropic: 'sk-ant-secret' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('writeApiKeys refuses to write plaintext when safeStorage encryption is unavailable', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mempalace-cfg-noenc-'));
  try {
    const cfg = loadConfigWithSafeStorage(false);
    cfg.init(tmpDir);

    const res = cfg.writeApiKeys({ anthropic: 'sk-ant-secret' });
    assert.equal(res.ok, false);
    assert.match(res.error, /Keychain/i);
    assert.equal(fs.existsSync(path.join(tmpDir, 'api-keys.bin')), false);

    // Also refuses to read an unencrypted file if encryption is unavailable
    fs.writeFileSync(path.join(tmpDir, 'api-keys.bin'), JSON.stringify({ anthropic: 'plain' }), 'utf8');
    assert.deepEqual(cfg.readApiKeys(), {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readConfig and updateConfig persist fields', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mempalace-cfg-json-'));
  try {
    const cfg = loadConfigWithSafeStorage(true);
    cfg.init(tmpDir);

    const initial = cfg.readConfig();
    assert.equal(initial.palacePath, null);
    assert.equal(initial.setupComplete, false);

    cfg.updateConfig({ palacePath: '/tmp/palace', setupComplete: true });
    const updated = cfg.readConfig();
    assert.equal(updated.palacePath, '/tmp/palace');
    assert.equal(updated.setupComplete, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
