import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DROP_BYTES,
  looksRich,
  normalizeKey,
  extractPanelIdentity,
  upsertPanel,
  arrayBufferToBase64,
  registerTaskDispatch,
  applySubagentTaskStarted,
  applySubagentTaskProgress,
  applySubagentTaskUpdated,
  applySubagentToolResult,
  formatAuthBadge,
  createTerminalWriteBuffer,
} from '../src/helpers.mjs';

test('looksRich detects long replies and markdown structure', () => {
  assert.equal(looksRich('short reply'), false);
  assert.equal(looksRich('a'.repeat(181)), true);
  assert.equal(looksRich('# Heading'), true);
  assert.equal(looksRich('| col1 | col2 |'), true);
  assert.equal(looksRich('- a\n- b\n- c\n- d\n- e'), true);
});

test('extractPanelIdentity normalizes canvas directives and handles emoji-only headings', () => {
  const dir = extractPanelIdentity('<!-- canvas:Court Dates -->\nBody');
  assert.equal(dir.key, 'court-dates');
  assert.match(dir.key, /^[a-z0-9_-]+$/);
  assert.equal(dir.title, 'Court Dates');

  const emojiOnly = extractPanelIdentity('# 📋\nSome details');
  assert.equal(emojiOnly.key, 'panel');
  assert.ok(emojiOnly.key.length > 0);

  const heading = extractPanelIdentity('# 📋 Task Board\n- item');
  assert.equal(heading.key, 'task-board');
  assert.equal(normalizeKey('  ---Hello World!---  '), 'hello-world');
});

test('upsertPanel returns non-null ID synchronously and updates existing panels by key', () => {
  let seq = 0;
  const createId = () => `p_${++seq}`;

  const first = upsertPanel([], '# 📋 Task Board\n- one', createId);
  assert.equal(first.assignedId, 'p_1');
  assert.equal(first.panels.length, 1);
  assert.equal(first.panels[0].id, 'p_1');

  const second = upsertPanel(first.panels, '# 📋 Task Board\n- two', createId);
  assert.equal(second.assignedId, 'p_1');
  assert.equal(second.panels.length, 1);
  assert.match(second.panels[0].content, /- two/);
});

test('arrayBufferToBase64 encodes large buffers without stack overflow', () => {
  const size = 300_000;
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = i & 0xff;

  const b64 = arrayBufferToBase64(bytes.buffer);
  const decoded = Buffer.from(b64, 'base64');
  assert.equal(decoded.length, size);
  assert.equal(decoded[0], 0);
  assert.equal(decoded[255], 255);
  assert.equal(decoded[size - 1], (size - 1) & 0xff);
  assert.equal(MAX_DROP_BYTES, 50 * 1024 * 1024);
});

test('subagent tracking correlates task_id with tool_use_id and completes on tool_result', () => {
  const taskToToolUseMap = {};
  const pendingIds = [];
  let subagents = {};

  subagents = registerTaskDispatch(subagents, taskToToolUseMap, pendingIds, {
    tool_use_id: 'toolu_123',
    subagent_type: 'mp-spar',
    description: 'Check argument',
  });
  assert.equal(subagents.toolu_123.status, 'running');

  subagents = applySubagentTaskStarted(subagents, taskToToolUseMap, pendingIds, {
    task_id: 'task_999',
    task_type: 'mp-spar',
    description: 'Check argument',
  });
  assert.equal(taskToToolUseMap.task_999, 'toolu_123');
  assert.equal(subagents.toolu_123.status, 'running');

  subagents = applySubagentTaskProgress(subagents, taskToToolUseMap, {
    task_id: 'task_999',
    description: 'Reading drawer',
  });
  assert.equal(subagents.toolu_123.progress, 'Reading drawer');

  subagents = applySubagentTaskUpdated(subagents, taskToToolUseMap, {
    task_id: 'task_999',
    extra: 'info',
  });
  assert.equal(subagents.toolu_123.extra, 'info');

  subagents = applySubagentToolResult(subagents, pendingIds, 'toolu_other', false);
  assert.equal(subagents.toolu_other, undefined);

  subagents = applySubagentToolResult(subagents, pendingIds, 'toolu_123', false);
  assert.equal(subagents.toolu_123.status, 'completed');

  subagents = applySubagentToolResult(subagents, pendingIds, 'toolu_123', true);
  assert.equal(subagents.toolu_123.status, 'error');
});

test('formatAuthBadge reflects CLI and API key state accurately', () => {
  assert.equal(formatAuthBadge({ installed: false, loggedIn: false }, {}), '🔴 Claude CLI missing');
  assert.equal(formatAuthBadge({ installed: true, loggedIn: false }, { anthropic: 'sk-ant' }), '🟢 Claude CLI · API key');
  assert.equal(formatAuthBadge({ installed: true, loggedIn: true }, {}), '🟢 Claude CLI · OAuth');
  assert.equal(formatAuthBadge({ installed: true, loggedIn: false }, {}), '🟡 Claude CLI · not logged in');
});

test('createTerminalWriteBuffer queues writes until terminal is ready', () => {
  const buf = createTerminalWriteBuffer();
  const sent = [];
  const writeFn = (id, data) => sent.push([id, data]);

  buf.enqueueOrWrite('claude login\n', writeFn);
  assert.equal(sent.length, 0);

  buf.markReady('term-1001', writeFn);
  assert.deepEqual(sent, [['term-1001', 'claude login\n']]);

  buf.enqueueOrWrite('ls\n', writeFn);
  assert.deepEqual(sent, [
    ['term-1001', 'claude login\n'],
    ['term-1001', 'ls\n'],
  ]);

  buf.reset();
  buf.enqueueOrWrite('pwd\n', writeFn);
  assert.equal(sent.length, 2);
});
