import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'fs';

const HERMES_HOME = process.env.HERMES_HOME || '/root/.hermes';
const DB_PATH = `${HERMES_HOME}/state.db`;
const now = () => Date.now() / 1000;
const IDLE_THRESHOLD = 600; // 10 min

if (!existsSync(DB_PATH)) {
  console.error(`[FATAL] state.db not found: ${DB_PATH}`);
  process.exit(1);
}

const db = new DatabaseSync(DB_PATH, { readOnly: true });

function getTitle(s) {
  if (s.title) return s.title;
  if (s.display_name) return s.display_name;
  const row = db.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'user' AND content != '' ORDER BY id LIMIT 1").get(s.id);
  if (!row) return '(no title)';
  // Skip JSON garbage (MCP init messages)
  const raw = row.content;
  if (raw.startsWith('{') && raw.includes('"method"')) return '(mcp init)';
  return raw.slice(0, 80);
}

function getLastMessage(sessionId) {
  const row = db.prepare('SELECT role, content, tool_calls, tool_name, timestamp, finish_reason FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT 1').get(sessionId);
  if (!row) return null;
  return {
    role: row.role,
    content: (row.content || '').slice(0, 300),
    tool_calls: row.tool_calls,
    tool_name: row.tool_name,
    timestamp: row.timestamp,
    finish_reason: row.finish_reason || null,
  };
}

function deriveStatus(s, last) {
  if (s.ended_at) return 'finished';
  if (!last) return 'idle';
  // MCP/API init sessions are background noise — always idle
  if (s.source === 'api_server') return 'idle';
  const idleSecs = now() - last.timestamp;
  if (idleSecs > IDLE_THRESHOLD) return 'idle';
  if (last.role === 'user') return 'starting';
  if (last.role === 'assistant' && !last.finish_reason) return 'thinking';
  if (last.role === 'assistant' && last.finish_reason === 'tool_calls') return 'tool_running';
  // Tool returned; assistant is processing the result.
  if (last.role === 'tool') return 'thinking';
  // assistant with finish_reason=stop → model done, waiting for user = idle
  if (last.role === 'assistant' && last.finish_reason === 'stop') return 'idle';
  return 'thinking';
}

function deriveActivity(s, last, status) {
  if (status === 'finished') return `completed ${s.end_reason || ''}`.trim();
  if (status === 'idle') return last ? `idle since ${Math.round((now() - last.timestamp) / 60)}m` : 'idle';
  if (status === 'starting') return 'waiting for model response';
  if (!last || !last.role) return 'no activity';
  // tool_running — extract tool name from tool_calls JSON or tool_name
  if (status === 'tool_running') {
    if (last.role === 'assistant' && last.tool_calls) {
      try {
        const calls = JSON.parse(last.tool_calls);
        const name = calls[0]?.function?.name || calls[0]?.name || 'tool';
        const args = calls[0]?.function?.arguments || '';
        try { const parsed = JSON.parse(args); const cmd = parsed.command || parsed.code || parsed.path || ''; return `${name}: ${String(cmd).slice(0, 80)}`; } catch {}
        return `${name}`;
      } catch {}
    }
    if (last.role === 'tool' && last.tool_name) return `${last.tool_name}: ${(last.content || '').slice(0, 80)}`;
    return 'executing tool';
  }
  // thinking — show reasoning or content snippet
  if (status === 'thinking') return (last.content || 'generating response').slice(0, 80);
  return 'active';
}

export function getSessions(limit = 30) {
  // Only active sessions — `ended_at IS NULL` means still running
  // Sort by last activity (latest message timestamp), not session creation
  const rows = db.prepare(
    `SELECT s.id, s.source, s.model, s.title, s.display_name, s.started_at, s.ended_at, s.end_reason, s.message_count, s.tool_call_count, s.input_tokens, s.output_tokens, s.cwd,
            (SELECT MAX(m.timestamp) FROM messages m WHERE m.session_id = s.id) AS last_activity
     FROM sessions s
     WHERE s.ended_at IS NULL
     ORDER BY last_activity DESC
     LIMIT ?`
  ).all(limit);

  return rows.map(s => {
    const last = getLastMessage(s.id);
    const status = deriveStatus(s, last);
    const lastTs = last ? last.timestamp : (s.last_activity || s.started_at);
    return {
      id: s.id,
      source: s.source,
      model: s.model,
      title: getTitle(s),
      status,
      activity: deriveActivity(s, last, status),
      end_reason: s.end_reason || null,
      started_at: s.started_at,
      last_activity_at: lastTs,
      idle_seconds: Math.round(now() - lastTs),
      message_count: s.message_count,
      tool_call_count: s.tool_call_count,
      input_tokens: s.input_tokens,
      output_tokens: s.output_tokens,
      cwd: s.cwd || null,
    };
  });
}

export function getSummary(limit = 30) {
  const sessions = getSessions(limit);
  const active = sessions.filter(s => ['thinking', 'tool_running', 'starting'].includes(s.status));
  const idle = sessions.filter(s => s.status === 'idle');
  const finished = sessions.filter(s => s.status === 'finished');
  const totalTokens = sessions.reduce((a, s) => a + (s.input_tokens || 0) + (s.output_tokens || 0), 0);
  return {
    total_scanned: sessions.length,
    active: active.length,
    idle: idle.length,
    finished: finished.length,
    total_tokens: totalTokens,
    by_source: sessions.reduce((acc, s) => { acc[s.source] = (acc[s.source] || 0) + 1; return acc; }, {}),
  };
}
