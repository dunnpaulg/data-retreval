@'
const http = require('http');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 4000;
const DB_PATH = path.join(__dirname, 'search_index.db');
const HTML_PATH = path.join(__dirname, 'document-search.html');

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA busy_timeout = 5000;');

function parseQuery(raw) {
  const exts = [];
  const folders = [];
  const tokens = raw.match(/"[^"]+"|\S+/g) || [];
  const ftsParts = [];

  for (const tok of tokens) {
    if (/^ext:/i.test(tok)) {
      tok.slice(4).split(',').map(s => s.trim().toLowerCase().replace(/^\./, '')).filter(Boolean).forEach(e => exts.push(e));
    } else if (/^in:/i.test(tok)) {
      const f = tok.slice(3).trim().replace(/^"|"$/g, '');
      if (f) folders.push(f);
    } else if (tok === 'OR' || tok === 'AND' || tok === 'NOT') {
      ftsParts.push(tok);
    } else if (tok.startsWith('-') && tok.length > 1) {
      const term = tok.slice(1).replace(/^\*+/, '');
      if (term) ftsParts.push('NOT ' + formatFtsTerm(term));
    } else {
      const cleaned = tok.replace(/^\*+/, '');
      if (cleaned && cleaned !== '*') ftsParts.push(formatFtsTerm(cleaned));
    }
  }

  return { ftsQuery: ftsParts.join(' '), exts, folders };
}

function formatFtsTerm(term) {
  if (term.startsWith('"') && term.endsWith('"')) return term;
  if (term.endsWith('*')) {
    const base = term.slice(0, -1);
    return base.includes('-') ? `"${base}"*` : `${base}*`;
  }
  return term.includes('-') ? `"${term}"` : term;
}

function runSearch(raw) {
  const t0 = Date.now();
  const { ftsQuery, exts, folders } = parseQuery(raw);
  if (!ftsQuery && !exts.length && !folders.length) {
    return { ms: Date.now() - t0, results: [] };
  }

  const where = [];
  const params = [];

  if (ftsQuery) {
    where.push('docs MATCH ?');
    params.push(ftsQuery);
  }
  if (exts.length) {
    where.push('(' + exts.map(() => 'LOWER(docs.path) LIKE ?').join(' OR ') + ')');
    exts.forEach(e => params.push('%.' + e));
  }
  if (folders.length) {
    folders.forEach(f => {
      where.push('LOWER(docs.path) LIKE ?');
      params.push('%' + f.toLowerCase() + '%');
    });
  }

  const sql = ftsQuery
    ? `SELECT docs.rowid AS id, docs.path, f.size, f.mtime,
              bm25(docs) AS rank,
              snippet(docs, 1, '[[H]]', '[[/H]]', ' ... ', 24) AS snippet
       FROM docs
       LEFT JOIN files f ON f.path = docs.path
       WHERE ${where.join(' AND ')}
       ORDER BY rank
       LIMIT 50`
    : `SELECT docs.rowid AS id, docs.path, f.size, f.mtime,
              0 AS rank,
              substr(docs.content, 1, 220) AS snippet
       FROM docs
       LEFT JOIN files f ON f.path = docs.path
       WHERE ${where.join(' AND ')}
       LIMIT 50`;

  const rows = db.prepare(sql).all(...params);
  const results = rows.map(r => {
    const name = path.basename(r.path);
    const dir = path.dirname(r.path);
    const ext = path.extname(name).replace(/^\./, '').toLowerCase();
    const rank = Number((r.rank || 0).toFixed(2));
    const strength = rank < -6 ? 4 : rank < -3 ? 3 : rank < -1 ? 2 : 1;
    return { id: r.id, path: r.path, name, dir, ext, size: r.size || 0, mtime: r.mtime || 0, rank, strength, snippet: r.snippet || '' };
  });

  return { ms: Date.now() - t0, results };
}

http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (url.pathname === '/') {
      const html = fs.readFileSync(HTML_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (url.pathname === '/api/search') {
      const q = url.searchParams.get('q') || '';
      const payload = JSON.stringify(runSearch(q));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(payload);
    }
    if (url.pathname === '/api/preview') {
      const id = Number(url.searchParams.get('id'));
      const row = db.prepare('SELECT content FROM docs WHERE rowid = ?').get(id);
      const payload = JSON.stringify({ content: row ? row.content : '' });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(payload);
    }
    if (url.pathname === '/api/stats') {
      const row = db.prepare('SELECT count(*) AS files FROM files').get();
      const payload = JSON.stringify(row);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(payload);
    }
    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    console.error('[API ERROR]', req.url, err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`Search UI running at http://localhost:${PORT}`);
  console.log(`Database: ${DB_PATH}`);
});
'@ | Set-Content -Path .\server.js -Encoding UTF8