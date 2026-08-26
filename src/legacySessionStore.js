'use strict';
/** Windows Kiro 0.12.x / legacy chat storage compatibility (read-only). */
const fs = require('fs');
const path = require('path');

const LEGACY_ROOT = path.join(
  process.env.APPDATA || '',
  'Kiro', 'User', 'globalStorage', 'kiro.kiroagent', 'workspace-sessions'
);

const STABLE_READ_ATTEMPTS = 3;
const STABLE_READ_DELAY_MS = 8;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

function pause(ms) {
  // Legacy 文件很小；只在检测到半写/解析失败时短暂等待，避免把临时状态当成空数据。
  Atomics.wait(sleepCell, 0, 0, ms);
}

function stableJson(file) {
  for (let attempt = 0; attempt < STABLE_READ_ATTEMPTS; attempt++) {
    try {
      const before = fs.statSync(file);
      const raw = fs.readFileSync(file, 'utf8');
      const after = fs.statSync(file);
      if (before.mtimeMs !== after.mtimeMs || before.size !== after.size || raw.length === 0) {
        if (attempt + 1 < STABLE_READ_ATTEMPTS) pause(STABLE_READ_DELAY_MS);
        continue;
      }
      const data = JSON.parse(raw);
      // workspace-sessions 的完整文件必须带 sessionId；合法但不完整的中间态也不能缓存。
      if (!data || typeof data !== 'object' || !data.sessionId) throw new Error('missing sessionId');
      return { data, stat: after };
    } catch (_) {
      if (attempt + 1 < STABLE_READ_ATTEMPTS) pause(STABLE_READ_DELAY_MS);
    }
  }
  return null;
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => {
    if (!part) return '';
    if (typeof part === 'string') return part;
    return typeof part.text === 'string' ? part.text : '';
  }).filter(Boolean).join('');
}

class LegacySessionStore {
  constructor(log) {
    this.log = log || (() => {});
    this.isLegacy = true;
    this.cursors = new Map();
    this.fileCache = new Map();
    this.summaryCache = new Map();
    this.jsonCache = new Map();
    this.missingScans = new Map();
    this.readWarnings = new Set();
  }

  get root() { return LEGACY_ROOT; }
  exists() { return !!process.env.APPDATA && fs.existsSync(LEGACY_ROOT); }

  _read(file) {
    const fresh = stableJson(file);
    if (fresh) {
      this.jsonCache.set(file, fresh);
      this.readWarnings.delete(file);
      return { ...fresh, stale: false };
    }
    const cached = this.jsonCache.get(file);
    if (cached) {
      if (!this.readWarnings.has(file)) {
        this.readWarnings.add(file);
        this.log(`[legacy] ${path.basename(file)} 暂时不可稳定读取，继续使用上次有效内容`);
      }
      return { ...cached, stale: true };
    }
    return null;
  }

  _files() {
    const out = [];
    if (!this.exists()) return { files: out, complete: false };
    let dirs = [];
    try { dirs = fs.readdirSync(LEGACY_ROOT, { withFileTypes: true }); } catch (_) {
      return { files: out, complete: false };
    }
    let complete = true;
    for (const entry of dirs) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(LEGACY_ROOT, entry.name);
      let names = [];
      try { names = fs.readdirSync(dir); } catch (_) {
        complete = false;
        continue;
      }
      for (const name of names) {
        if (/^[0-9a-f-]{36}\.json$/i.test(name)) out.push(path.join(dir, name));
      }
    }
    return { files: out, complete };
  }

  _refreshIndex() {
    const scan = this._files();
    const next = new Map();
    for (const file of scan.files) {
      next.set(path.basename(file, '.json'), file);
      this.missingScans.delete(file);
    }

    // 目录枚举失败或文件原子替换的短暂缺口不等于真实删除。失败扫描完全保留旧索引；
    // 完整扫描也要连续缺失三次才清理，以免一轮空洞把 last-known-good 和手机历史抹掉。
    for (const [sessionId, file] of this.fileCache) {
      if (next.has(sessionId)) continue;
      if (!scan.complete) {
        next.set(sessionId, file);
        continue;
      }
      const misses = (this.missingScans.get(file) || 0) + 1;
      if (misses < 3) {
        this.missingScans.set(file, misses);
        next.set(sessionId, file);
      } else {
        this.missingScans.delete(file);
      }
    }

    this.fileCache = next;
    const liveFiles = new Set(next.values());
    for (const cache of [this.summaryCache, this.jsonCache, this.cursors]) {
      for (const file of cache.keys()) {
        if (!liveFiles.has(file)) cache.delete(file);
      }
    }
    for (const file of this.readWarnings) {
      if (!liveFiles.has(file)) this.readWarnings.delete(file);
    }
    return next;
  }

  _find(sessionId) {
    if (!sessionId) return null;
    const cached = this.fileCache.get(sessionId);
    if (cached && fs.existsSync(cached)) return cached;
    return this._refreshIndex().get(sessionId) || null;
  }

  _summary(file) {
    const read = this._read(file);
    if (!read) return null;
    const { data, stat } = read;
    const cached = this.summaryCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.value;
    const workspace = data.workspacePath || data.workspaceDirectory || '';
    const running = data.active === true || data.isGatheringContext === true;
    const value = {
      sessionId: data.sessionId,
      file,
      title: data.title || '(未命名会话)',
      agentMode: data.sessionType || 'vibe',
      status: running ? 'in_progress' : 'idle',
      live: running ? 'running' : 'idle',
      modelId: data.selectedModel || data.defaultModelTitle || undefined,
      autopilot: String(data.autonomyMode || '').toLowerCase() === 'autopilot',
      workspacePaths: workspace ? [workspace] : [],
      workspaceName: workspace ? path.basename(workspace) : '(无工作区)',
      createdAt: stat.birthtimeMs || stat.mtimeMs,
      lastActiveAt: stat.mtimeMs,
      bytes: stat.size,
    };
    this.summaryCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value });
    return value;
  }

  listSessions() {
    const index = this._refreshIndex();
    const items = [...index.values()].map((file) => this._summary(file)).filter(Boolean);
    items.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    return items;
  }

  static executionIdOf(item) {
    if (!item || typeof item !== 'object') return null;
    return item.executionId ||
      (item.execution && item.execution.executionId) ||
      (item.message && item.message.executionId) || null;
  }

  executionIds(sessionId) {
    const file = this._find(sessionId);
    const read = file && this._read(file);
    const data = read && read.data;
    if (!data) return [];
    const ids = new Set();
    for (const item of Array.isArray(data.history) ? data.history : []) {
      const id = LegacySessionStore.executionIdOf(item);
      if (id) ids.add(String(id));
    }
    for (const id of [data.executionId, data.activeExecutionId]) {
      if (id) ids.add(String(id));
    }
    return [...ids];
  }

  static renderHistory(history) {
    const rows = Array.isArray(history) ? history : [];
    const out = [];
    for (let i = 0; i < rows.length; i++) {
      const item = rows[i];
      const message = item && item.message;
      if (!message || !message.role) continue;
      const text = contentText(message.content).trim();
      // Legacy Kiro stores placeholder assistant rows; real output comes from execution logs.
      if (!text || (message.role === 'assistant' && text === 'On it.')) continue;
      let executionId = LegacySessionStore.executionIdOf(item);
      // Some builds put the execution id only on the following assistant placeholder.
      if (!executionId && message.role !== 'assistant') {
        for (let j = i + 1; j < rows.length; j++) {
          const next = rows[j];
          if (next && next.message && next.message.role !== 'assistant') break;
          executionId = LegacySessionStore.executionIdOf(next);
          if (executionId) break;
        }
      }
      out.push({
        kind: 'message',
        role: message.role === 'assistant' ? 'assistant' : 'user',
        text,
        images: Array.isArray(message.content)
          ? message.content.filter((p) => p && p.type === 'image').length : 0,
        documents: Array.isArray(item.contextItems) ? item.contextItems.length : 0,
        ts: null,
        messageId: message.id,
        executionId: executionId || undefined,
      });
    }
    return out;
  }

  readHistory(sessionId, tailLimit = 400) {
    const file = this._find(sessionId);
    if (!file) return { sessionId, found: false, messages: [] };
    const read = this._read(file);
    if (!read) throw new Error('Windows Legacy 会话文件暂时不可稳定读取；已保留现有内容，请稍后重试。');
    const { data, stat, stale } = read;
    const history = Array.isArray(data.history) ? data.history : [];
    // 使用 last-known-good 时绝不推进游标，否则恢复读取后会永久跳过消息。
    if (!stale) this.cursors.set(file, { mtimeMs: stat.mtimeMs, count: history.length });
    let messages = LegacySessionStore.renderHistory(history);
    const truncated = messages.length > tailLimit;
    if (truncated) messages = messages.slice(-tailLimit);
    const workspace = data.workspacePath || data.workspaceDirectory || '';
    const running = data.active === true || data.isGatheringContext === true;
    return {
      sessionId: data.sessionId || sessionId,
      found: true,
      stale,
      title: data.title,
      agentMode: data.sessionType || 'vibe',
      status: running ? 'in_progress' : 'idle',
      live: running ? 'running' : 'idle',
      modelId: data.selectedModel || data.defaultModelTitle,
      workspacePaths: workspace ? [workspace] : [],
      truncated,
      messages,
    };
  }

  resolvedOutcomes() { return new Map(); }

  tail(sessionId) {
    const file = this._find(sessionId);
    if (!file) return { sessionId, messages: [] };
    const read = this._read(file);
    // 没有有效快照或当前只拿到半写文件时，不广播、不推进游标。
    if (!read || read.stale) return { sessionId, messages: [], stale: true };
    const { data, stat } = read;
    const history = Array.isArray(data.history) ? data.history : [];
    const prev = this.cursors.get(file);
    this.cursors.set(file, { mtimeMs: stat.mtimeMs, count: history.length });
    const running = data.active === true || data.isGatheringContext === true;
    if (!prev) {
      const full = this.readHistory(sessionId);
      return { ...full, reset: true };
    }
    if (prev.mtimeMs === stat.mtimeMs && prev.count === history.length) {
      return { sessionId, status: running ? 'in_progress' : 'idle', live: running ? 'running' : 'idle', messages: [] };
    }
    if (history.length < prev.count) {
      const full = this.readHistory(sessionId);
      return { ...full, reset: true };
    }
    return {
      sessionId,
      status: running ? 'in_progress' : 'idle',
      live: running ? 'running' : 'idle',
      messages: LegacySessionStore.renderHistory(history.slice(prev.count)),
    };
  }

  aggregateStatus(sessions) {
    const items = sessions || this.listSessions();
    const waiting = items.filter((s) => s.live === 'waiting').length;
    const running = items.filter((s) => s.live === 'running').length;
    return { state: waiting ? 'waiting' : running ? 'running' : 'idle', running, waiting };
  }
}

module.exports = { LegacySessionStore, LEGACY_ROOT };
