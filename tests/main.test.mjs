import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Module = require('node:module');
const realChildProcess = require('node:child_process');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mempalace-main-'));
const ipcHandlers = new Map();

const mockState = {
  spawnImpl: null,
  sentMails: [],
  imapMessages: [],
  imapSeenUids: [],
  nextMsgId: 1,
};

const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (str) => Buffer.from(`ENC:${str}`, 'utf8'),
  decryptString: (buf) => {
    const s = buf.toString('utf8');
    if (!s.startsWith('ENC:')) throw new Error('Invalid encrypted payload');
    return s.slice(4);
  },
};

const fakeElectron = {
  app: {
    getPath: (name) => (name === 'userData' ? tmpDir : tmpDir),
    whenReady: () => ({ then: () => {} }),
    on: () => {},
    quit: () => {},
  },
  BrowserWindow: class FakeBrowserWindow {
    static getAllWindows() { return []; }
  },
  ipcMain: {
    handle: (ch, fn) => ipcHandlers.set(ch, fn),
  },
  Notification: class FakeNotification {
    show() {}
  },
  safeStorage: fakeSafeStorage,
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  shell: { openPath: () => {} },
};

class FakeImapFlow {
  async connect() {}
  async logout() {}
  async getMailboxLock() { return { release() {} }; }
  async search() {
    return mockState.imapMessages
      .filter((m) => !mockState.imapSeenUids.includes(m.uid))
      .map((m) => m.uid);
  }
  async fetchOne(uid) {
    return mockState.imapMessages.find((m) => m.uid === uid) || null;
  }
  async messageFlagsAdd(uid) {
    mockState.imapSeenUids.push(uid);
  }
}

const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') return fakeElectron;
  if (request === 'node:child_process' || request === 'child_process') {
    return {
      ...realChildProcess,
      spawn: (...args) => (mockState.spawnImpl ? mockState.spawnImpl(...args) : realChildProcess.spawn(...args)),
    };
  }
  if (request === 'nodemailer') {
    return {
      createTransport: () => ({
        sendMail: async (mail) => {
          const messageId = `<msg-${mockState.nextMsgId++}@mempalace.test>`;
          mockState.sentMails.push({ ...mail, messageId });
          return { messageId };
        },
      }),
    };
  }
  if (request === 'imapflow') return { ImapFlow: FakeImapFlow };
  if (request === 'mailparser') {
    return {
      simpleParser: async (source) => source,
    };
  }
  return origLoad.apply(this, arguments);
};

const config = require('../electron/config.cjs');
config.init(tmpDir);
const main = require('../electron/main.cjs');

test.after(() => {
  main.resetPhase2StateForTest();
  Module._load = origLoad;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('parseEmailDirective parses valid directives and enforces word boundaries', () => {
  assert.deepEqual(main.parseEmailDirective('done'), { type: 'complete', firstLine: 'done' });
  assert.equal(main.parseEmailDirective('donezo'), null);
  assert.deepEqual(main.parseEmailDirective('> quoted\nOn Mon wrote:\n---\nrefresh'), {
    type: 'refresh',
    firstLine: 'refresh',
  });
  assert.deepEqual(main.parseEmailDirective('snooze 2d'), {
    type: 'snooze',
    amount: 2,
    unit: 'd',
    firstLine: 'snooze 2d',
  });
  assert.deepEqual(main.parseEmailDirective('delete'), {
    type: 'delete-unconfirmed',
    firstLine: 'delete',
  });
  assert.deepEqual(main.parseEmailDirective('delete confirm'), {
    type: 'delete',
    firstLine: 'delete confirm',
    confirmed: true,
  });
  assert.deepEqual(main.parseEmailDirective('yes delete'), {
    type: 'delete',
    firstLine: 'yes delete',
    confirmed: true,
  });
});

test('safeFilename sanitizes unsafe characters and caps length', () => {
  assert.equal(main.safeFilename('../../etc/passwd?a=1'), '.._.._etc_passwd_a_1');
  assert.equal(main.safeFilename('a'.repeat(120)).length, 80);
});

test('isCustomWrapper inspects only first 4KB and detects wrapper scripts', () => {
  const wrapperPath = path.join(tmpDir, 'wrapper.sh');
  fs.writeFileSync(wrapperPath, '#!/bin/sh\nexport MEMPALACE_HOME=/tmp\nexec real "$@"\n');
  assert.equal(main.isCustomWrapper(wrapperPath), true);

  const largeBinaryPath = path.join(tmpDir, 'big-bin');
  const buf = Buffer.alloc(65536, 0x00);
  buf.write('ELF', 0);
  fs.writeFileSync(largeBinaryPath, buf);
  assert.equal(main.isCustomWrapper(largeBinaryPath), false);

  assert.equal(main.isCustomWrapper(path.join(tmpDir, 'missing')), false);
});

test('maybeNotify guards null or destroyed mainWindow', () => {
  main.setMainWindowForTest(null);
  assert.doesNotThrow(() => main.maybeNotify('done'));

  main.setMainWindowForTest({
    isDestroyed: () => true,
    isFocused: () => { throw new Error('Object has been destroyed'); },
  });
  assert.doesNotThrow(() => main.maybeNotify('error'));
  main.setMainWindowForTest(null);
});

test('claudeCliEnv and claudeCliArgs share API key injection and permission flags', async () => {
  const res = await ipcHandlers.get('apikeys:set')(null, { anthropic: 'sk-ant-123' });
  assert.equal(res.ok, true);

  const env = main.claudeCliEnv();
  assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-123');

  const args = main.claudeCliArgs();
  assert.ok(args.includes('--print'));
  const pmIdx = args.indexOf('--permission-mode');
  assert.notEqual(pmIdx, -1);
  assert.equal(args[pmIdx + 1], 'bypassPermissions');
  assert.ok(args.includes('--append-system-prompt'));
});

test('email:clear-creds removes flag file and stops Phase 2 polling', async () => {
  await ipcHandlers.get('email:save-creds')(null, { user: 'owner@gmail.com', password: 'app-password' });
  const toggleRes = await ipcHandlers.get('email:phase2-toggle')(null, true);
  assert.equal(toggleRes.enabled, true);
  assert.equal(main.getPollingActiveForTest(), true);
  assert.equal(fs.existsSync(path.join(tmpDir, 'email-phase2-enabled.flag')), true);

  const clearRes = await ipcHandlers.get('email:clear-creds')();
  assert.equal(clearRes.ok, true);
  assert.equal(fs.existsSync(path.join(tmpDir, 'email-creds.bin')), false);
  assert.equal(fs.existsSync(path.join(tmpDir, 'email-phase2-enabled.flag')), false);
  assert.equal(main.getPollingActiveForTest(), false);
});

test('pollInbox rejects untrusted senders, skips outbound self-emails, and accepts authenticated replies', async () => {
  main.resetPhase2StateForTest();
  mockState.sentMails = [];
  mockState.imapMessages = [];
  mockState.imapSeenUids = [];

  await ipcHandlers.get('email:save-creds')(null, { user: 'owner@gmail.com', password: 'app-password' });
  await ipcHandlers.get('apikeys:set')(null, { anthropic: 'sk-ant-phase2' });

  const spawnCalls = [];
  mockState.spawnImpl = (cmd, args, opts) => {
    spawnCalls.push({ cmd, args, opts });
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdin = { write: () => {}, end: () => {} };
    proc.kill = () => {};
    queueMicrotask(() => {
      proc.stdout.emit('data', Buffer.from('Updated drawer\n'));
      proc.emit('close', 0);
    });
    return proc;
  };

  try {
    // Send outbound panel email to self
    const sendRes = await ipcHandlers.get('email:send')(null, {
      to: '',
      subject: 'Task Board',
      body: 'Update pending items',
      isMarkdown: false,
      panelKey: 'Task Board',
    });
    assert.equal(sendRes.ok, true);
    assert.equal(mockState.sentMails.length, 1);
    const outbound = mockState.sentMails[0];
    assert.equal(outbound.subject, '[mempalace panel:task-board] Task Board');
    assert.equal(outbound.headers['X-MemPalace-Outbound'], '1');

    const token = main.getOrCreatePhase2Token();

    mockState.imapMessages = [
      // 1. Outbound self-email echoed back to INBOX (must be skipped, F-05)
      {
        uid: 101,
        envelope: { subject: outbound.subject, from: [{ address: 'owner@gmail.com' }], messageId: outbound.messageId },
        source: {
          messageId: outbound.messageId,
          headers: new Map([['x-mempalace-outbound', '1']]),
          from: { value: [{ address: 'owner@gmail.com' }] },
          text: outbound.text,
        },
      },
      // 2. External attacker even if guessing subject/body (must be rejected, F-01)
      {
        uid: 102,
        envelope: { subject: '[mempalace panel:task-board] hijack', from: [{ address: 'evil@attacker.com' }] },
        source: {
          messageId: '<evil@attacker.com>',
          headers: new Map([['in-reply-to', outbound.messageId], ['x-mempalace-token', token]]),
          from: { value: [{ address: 'evil@attacker.com' }] },
          text: 'done',
        },
      },
      // 3. Spoofed From without valid reply reference or token (must be rejected, F-01)
      {
        uid: 103,
        envelope: { subject: '[mempalace panel:task-board] spoof', from: [{ address: 'owner@gmail.com' }] },
        source: {
          messageId: '<spoof@attacker.com>',
          headers: new Map(),
          from: { value: [{ address: 'owner@gmail.com' }] },
          text: 'done',
        },
      },
      // 4. Ack mail (must be marked seen and skipped, F-12)
      {
        uid: 104,
        envelope: { subject: '[mempalace ack:task-board] ✅ complete', from: [{ address: 'owner@gmail.com' }] },
        source: {
          messageId: '<ack-1@mempalace.test>',
          headers: new Map(),
          from: { value: [{ address: 'owner@gmail.com' }] },
          text: 'done',
        },
      },
      // 5. Genuine reply from owner referencing sent Message-ID (must execute, F-01 & F-04)
      {
        uid: 105,
        envelope: { subject: 'Re: [mempalace panel:task-board] Task Board', from: [{ address: 'owner@gmail.com' }] },
        source: {
          messageId: '<reply-1@gmail.com>',
          headers: new Map([['in-reply-to', outbound.messageId]]),
          from: { value: [{ address: 'owner@gmail.com' }] },
          text: 'done',
        },
      },
    ];

    const pollRes = await main.pollInbox();
    assert.equal(pollRes.ok, true);
    assert.equal(pollRes.processed, 1);
    assert.equal(spawnCalls.length, 1);
    assert.ok(spawnCalls[0].args.includes('--permission-mode'));
    assert.ok(spawnCalls[0].args.includes('bypassPermissions'));
    assert.equal(spawnCalls[0].opts.env.ANTHROPIC_API_KEY, 'sk-ant-phase2');
    assert.deepEqual(mockState.imapSeenUids.sort((a, b) => a - b), [101, 102, 103, 104, 105]);
  } finally {
    mockState.spawnImpl = null;
  }
});

test('config:abort-install prevents fallback pip3 installs', async () => {
  const spawnCalls = [];
  mockState.spawnImpl = (cmd, args) => {
    spawnCalls.push({ cmd, args });
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {
      queueMicrotask(() => proc.emit('close', null));
    };
    return proc;
  };

  try {
    const palaceDir = path.join(tmpDir, 'wizard-palace');
    const installPromise = ipcHandlers.get('config:install-mempalace')(null, palaceDir);
    await new Promise((r) => setTimeout(r, 10));
    const abortRes = await ipcHandlers.get('config:abort-install')();
    assert.equal(abortRes.ok, true);
    assert.equal(abortRes.aborted, true);

    const installRes = await installPromise;
    assert.equal(installRes.ok, false);
    assert.equal(installRes.aborted, true);
    assert.equal(spawnCalls.length, 1);
  } finally {
    mockState.spawnImpl = null;
  }
});
