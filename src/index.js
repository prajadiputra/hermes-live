import express from 'express';
import cors from 'cors';
import { getSessions, getSummary } from './db.js';

const app = express();
const PORT = process.env.PORT || 9002;
const BIND_HOST = process.env.BIND_HOST || '127.0.0.1';

app.use(cors({ origin: process.env.CORS_ORIGIN || '*', credentials: true }));
app.use(express.json());

app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
  next();
});

app.get('/api/hermes/sessions', (req, res) => {
  const limit = Math.min(parseInt(req.query.limit || '30', 10), 100);
  const sessions = getSessions(limit);
  res.json({ timestamp: new Date().toISOString(), count: sessions.length, sessions });
});

app.get('/api/hermes/status', (req, res) => {
  const limit = Math.min(parseInt(req.query.limit || '30', 10), 100);
  const sessions = getSessions(limit);
  const summary = getSummary(limit);
  const active = sessions.filter(s => ['thinking', 'tool_running', 'starting'].includes(s.status));
  res.json({ timestamp: new Date().toISOString(), summary, active_sessions: active, sessions });
});

app.get('/api/hermes/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.get('/', (req, res) => {
  res.json({
    service: 'hermes-live',
    version: '1.0.0',
    status: 'ok',
    endpoints: ['/api/hermes/sessions', '/api/hermes/status', '/api/hermes/health'],
  });
});

app.use((req, res) => res.status(404).json({ error: 'Not found', path: req.path }));
app.use((err, req, res, next) => {
  console.error('[ERROR]', err.message);
  res.status(500).json({ error: err.message });
});

const server = app.listen(PORT, BIND_HOST, () => {
  console.log(`[SERVER] hermes-live on ${BIND_HOST}:${PORT}`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') { console.error(`[SERVER] Port ${PORT} in use.`); process.exit(1); }
});

let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[SHUTDOWN] ${signal}`);
  server.close(() => process.exit(0));
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('unhandledRejection', (r) => console.error('[PROCESS] Unhandled Rejection:', r));
process.on('uncaughtException', (e) => console.error('[PROCESS] Uncaught:', e.message));
