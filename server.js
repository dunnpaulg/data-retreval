const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 4000);
const DB_PATH = process.argv[2] || path.join(__dirname, 'search_index.db');
const HTML_PATH = path.join(__dirname, 'document-search.html');

const db = new DatabaseSync(DB_PATH, { readOnly: true });
db.exec('PRAGMA busy_timeout = 3000;');

function parseQuery(raw) {
  const tokens = raw.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
  const ftsParts = [];
  const sqlFilters = [];
  const params = [];

  for (const tok of tokens) {
    if (/^ext:/i.test(tok)) {
      const exts = tok.slice(4).split(',').filter(Boolean);
      if (exts.length) {
        sqlFilters.push(`(${exts.map(() => 'lower(files_fts.path) LIKE ?').join(' OR ')})`);
        exts.forEach(e => params.push(`%.${e.replace(/^\./, '').toLowerCase()}`));
      }
      continue;
    }
    if (/^in:/i.test(tok)) {
      sqlFilters.push('lower(files_fts.path) LIKE ?');
      params.push(`%${tok.slice(3).replace(/^"|"$/g, '').toLowerCase()}%`);
      continue;
    }
    if (tok === 'OR') {
      if (ftsParts.length) ftsParts.push('OR');
      continue;
    }

    const isNeg = tok.startsWith('-') && tok.length > 1;
    let term = isNeg ? tok.slice(1) : tok;
    const hasWild = term.endsWith('*') && !term.startsWith('"');
    if (hasWild) term = term.slice(0, -1);

    const clean = term.replace(/^"|"$/g, '').replace(/"/g, '""');
    if (!clean) continue;

    const ftsTok = `"${clean}"${hasWild ? '*' : ''}`;
    ftsParts.push(isNeg ? `NOT ${ftsTok}` : ftsTok);
  }

  return {
    ftsQuery: ftsParts.join(' '),
    sqlWhere: sqlFilters.length ? 'AND ' + sqlFilters.join(' AND ') : '',
    params
  };
}

function runSearch(rawQuery, limit = 40) {
  const t0 = Date.now();
  const { ftsQuery, sqlWhere, params } = parseQuery(rawQuery.trim());
  if (!ftsQuery && !sqlWhere) return { ms: 0, results: [] };

  let rows = [];
  if (ftsQuery) {
    rows = db.prepare(`
      SELECT
        files_fts.rowid AS id,
        files_fts.path AS path,
        f.size AS size,
        f.mtime AS mtime,
        snippet(files_fts, 1, '[[H]]', '[[/H]]', '...', 26) AS snippet,
        bm25(files_fts) AS rank
      FROM files_fts
      LEFT JOIN files f ON f.path = files_fts.path
      WHERE files_fts MATCH ? ${sqlWhere}
      ORDER BY rank
      LIMIT ?
    `).all(ftsQuery, ...params, limit);
  } else {
    const fileWhere = sqlWhere.replace(/files_fts\.path/g, 'path').replace(/^AND /, 'WHERE ');
    rows = db.prepare(`
      SELECT
        fts.rowid AS id,
        f.path AS path,
        f.size AS size,
        f.mtime AS mtime,
        '' AS snippet,
        -1.0 AS rank
      FROM files f
      LEFT JOIN files_fts fts ON fts.path = f.path
      ${fileWhere}
      ORDER BY f.mtime DESC
      LIMIT ?
    `).all(...params, limit);
  }

  const best = rows[0]?.rank || -1;
  const results = rows.map(r => {
    const ratio = best ? (r.rank / best) : 1;
    const strength = ratio >= 0.75 ? 4 : ratio >= 0.45 ? 3 : ratio >= 0.20 ? 2 : 1;
    const norm = r.path || '';
    const lastSep = Math.max(norm.lastIndexOf('\\'), norm.lastIndexOf('/'));
    const name = lastSep >= 0 ? norm.slice(lastSep + 1) : norm;
    const dir = lastSep >= 0 ? norm.slice(0, lastSep + 1) : '';
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
    return {
      id: r.id,
      path: norm,
      name,
      dir,
      ext,
      size: r.size || 0,
      mtime: r.mtime || 0,
      rank: Number((r.rank || 0).toFixed(4)),
      strength,
      snippet: r.snippet || ''
    };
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
      const row = db.prepare('SELECT content FROM files_fts WHERE rowid = ?').get(id);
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