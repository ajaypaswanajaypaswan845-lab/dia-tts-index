/**
 * Zero-dependency reference backend for Multi-Client Star Sync (REST + SSE + Delta Cursor).
 * Run: node server/star_sync_example.mjs
 * Production: swap in-memory Maps with PostgreSQL (user_id, audio_id PK) + Redis Pub/Sub.
 */
import http from 'node:http';

const PORT = Number(process.env.PORT || 8080);
let seq = 0;
const userStars = new Map();       // user_id -> Set<audio_id>
const starCounts = new Map();      // audio_id -> number
const eventLog = [];               // ring buffer of recent { seq, audio_id, user_id, starred, star_count }
const MAX_LOG = 5000;
const sseClients = new Set();

function broadcast(ev) {
  const frame = `id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`;
  for (const res of sseClients) {
    try { res.write(frame); } catch { sseClients.delete(res); }
  }
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/api/stars/snapshot') {
    const uid = url.searchParams.get('user_id') || 'anon';
    const mine = Array.from(userStars.get(uid) || []);
    const counts = Object.fromEntries(starCounts.entries());
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ seq, my_starred_ids: mine, star_counts: counts }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/stars/delta') {
    const since = Number(url.searchParams.get('since_seq') || 0);
    if (eventLog.length > 0 && since < eventLog[0].seq - 1) {
      res.writeHead(410, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'cursor_expired_use_snapshot' }));
      return;
    }
    const events = eventLog.filter((e) => e.seq > since);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ seq, events }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/stars/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });
    res.write(': connected\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/stars/mutate') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const { user_id = 'anon', audio_id, starred } = JSON.parse(body);
        if (!userStars.has(user_id)) userStars.set(user_id, new Set());
        const set = userStars.get(user_id);
        const had = set.has(audio_id);
        let count = starCounts.get(audio_id) || 0;

        if (starred && !had) { set.add(audio_id); count += 1; }
        else if (!starred && had) { set.delete(audio_id); count = Math.max(0, count - 1); }

        if (count > 0) starCounts.set(audio_id, count);
        else starCounts.delete(audio_id);

        const ev = { seq: ++seq, audio_id, user_id, starred: set.has(audio_id), star_count: count };
        eventLog.push(ev);
        if (eventLog.length > MAX_LOG) eventLog.shift();
        broadcast(ev);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(ev));
      } catch {
        res.writeHead(400); res.end('Bad JSON');
      }
    });
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, () => {
  console.log(`[star-sync] Listening on http://localhost:${PORT} (REST + SSE)`);
});
