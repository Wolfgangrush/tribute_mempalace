export const MAX_DROP_BYTES = 50 * 1024 * 1024; // 50 MB cap (matches main.cjs)

export function looksRich(text) {
  if (!text) return false;
  if (text.length > 180) return true;
  if (/^#{1,6}\s/m.test(text)) return true;
  if (/^\|.+\|/m.test(text)) return true;
  if (/^[-*]\s/m.test(text) && text.split('\n').length > 4) return true;
  return false;
}

export function stripEmojis(str) {
  return String(str).replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}]/gu, '').trim();
}

export function titleCase(str) {
  return str.replace(/\b\w/g, (c) => c.toUpperCase());
}

export function truncate(str, n) {
  return str.length > n ? str.slice(0, n - 1) + '…' : str;
}

export function normalizeKey(str, fallback = 'panel') {
  const normalized = stripEmojis(str)
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return normalized || fallback;
}

export function extractPanelIdentity(content) {
  const src = String(content || '');
  const directive = src.match(/<!--\s*(?:canvas|panel):([\w\s-]+)\s*-->/i);
  if (directive) {
    const k = normalizeKey(directive[1], 'panel');
    return { key: k, title: titleCase(k.replace(/-/g, ' ')) };
  }
  const h1 = src.match(/^#\s+(.+?)\s*$/m);
  if (h1) return { key: normalizeKey(stripEmojis(h1[1]), 'panel'), title: truncate(h1[1], 38) };
  const h2 = src.match(/^##\s+(.+?)\s*$/m);
  if (h2) return { key: normalizeKey(stripEmojis(h2[1]), 'panel'), title: truncate(h2[1], 38) };
  const h3 = src.match(/^###\s+(.+?)\s*$/m);
  if (h3) return { key: normalizeKey(stripEmojis(h3[1]), 'panel'), title: truncate(h3[1], 38) };
  const firstLine = src.split('\n').map((l) => l.trim()).filter(Boolean)[0] || 'Untitled';
  const cleaned = firstLine.replace(/^[#*\->_\s]+/, '');
  return { key: normalizeKey(cleaned, 'panel'), title: truncate(cleaned || 'Untitled', 38) };
}

export function upsertPanel(panels, content, createId) {
  const { key, title } = extractPanelIdentity(content);
  const current = Array.isArray(panels) ? panels : [];
  const existing = current.find((p) => p.key === key);
  const now = new Date();
  if (existing) {
    return {
      assignedId: existing.id,
      panels: current.map((p) =>
        p.id === existing.id ? { ...p, content, updatedAt: now, title } : p
      ),
    };
  }
  const assignedId = createId();
  const newPanel = {
    id: assignedId,
    key,
    title,
    content,
    createdAt: now,
    updatedAt: now,
    pinned: false,
  };
  return {
    assignedId,
    panels: [...current, newPanel],
  };
}

export function arrayBufferToBase64(arrayBuf) {
  const u8 = arrayBuf instanceof Uint8Array ? arrayBuf : new Uint8Array(arrayBuf);
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < u8.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export function registerTaskDispatch(subagents, taskToToolUseMap, pendingToolUseIds, { tool_use_id, subagent_type, description }) {
  if (!tool_use_id) return subagents;
  const alreadyMapped = Object.values(taskToToolUseMap).includes(tool_use_id);
  if (!alreadyMapped && !pendingToolUseIds.includes(tool_use_id)) {
    pendingToolUseIds.push(tool_use_id);
  }
  return {
    ...subagents,
    [tool_use_id]: subagents[tool_use_id] || {
      id: tool_use_id,
      type: subagent_type || 'agent',
      description: description || '',
      status: 'running',
      progress: '',
    },
  };
}

export function applySubagentTaskStarted(subagents, taskToToolUseMap, pendingToolUseIds, msg) {
  const taskId = msg?.task_id;
  let key = msg?.tool_use_id || (taskId ? taskToToolUseMap[taskId] : null);
  if (key) {
    const idx = pendingToolUseIds.indexOf(key);
    if (idx !== -1) pendingToolUseIds.splice(idx, 1);
  } else if (pendingToolUseIds.length > 0) {
    key = pendingToolUseIds.shift();
  } else {
    key = taskId;
  }
  if (!key) return subagents;
  if (taskId) taskToToolUseMap[taskId] = key;
  const prev = subagents[key] || {};
  return {
    ...subagents,
    [key]: {
      ...prev,
      id: key,
      task_id: taskId,
      type: msg?.task_type || prev.type || 'agent',
      description: msg?.description || prev.description || '',
      status: 'running',
      progress: prev.progress || '',
    },
  };
}

export function applySubagentTaskProgress(subagents, taskToToolUseMap, msg) {
  const key = msg?.tool_use_id || taskToToolUseMap[msg?.task_id] || msg?.task_id;
  if (!key) return subagents;
  const prev = subagents[key] || { id: key };
  return {
    ...subagents,
    [key]: { ...prev, progress: msg?.description || '' },
  };
}

export function applySubagentTaskUpdated(subagents, taskToToolUseMap, msg) {
  const key = msg?.tool_use_id || taskToToolUseMap[msg?.task_id] || msg?.task_id;
  if (!key) return subagents;
  const prev = subagents[key] || { id: key };
  return {
    ...subagents,
    [key]: { ...prev, ...msg, id: key },
  };
}

export function applySubagentToolResult(subagents, pendingToolUseIds, toolUseId, isError) {
  if (!toolUseId) return subagents;
  const idx = pendingToolUseIds.indexOf(toolUseId);
  if (idx !== -1) pendingToolUseIds.splice(idx, 1);
  if (!subagents[toolUseId]) return subagents;
  return {
    ...subagents,
    [toolUseId]: {
      ...subagents[toolUseId],
      status: isError ? 'error' : 'completed',
    },
  };
}

export function formatAuthBadge(cliStatus, apiKeys) {
  if (!cliStatus?.installed) return '🔴 Claude CLI missing';
  if (apiKeys?.anthropic) return '🟢 Claude CLI · API key';
  if (cliStatus?.loggedIn) return '🟢 Claude CLI · OAuth';
  return '🟡 Claude CLI · not logged in';
}

export function createTerminalWriteBuffer() {
  let readyTermId = null;
  let queue = [];
  return {
    enqueueOrWrite(text, writeFn) {
      if (!text) return;
      if (readyTermId) {
        writeFn(readyTermId, text);
      } else {
        queue.push(text);
      }
    },
    markReady(termId, writeFn) {
      readyTermId = termId;
      const items = queue;
      queue = [];
      for (const text of items) {
        writeFn(termId, text);
      }
    },
    reset() {
      readyTermId = null;
      queue = [];
    },
  };
}
