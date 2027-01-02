-- ============================================================================
-- Mainframe Legacy Source Staging Database (Immutable Bronze Layer + FTS5)
-- ============================================================================

PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

-- ----------------------------------------------------------------------------
-- 1. Primary Source Table (Source of Truth)
--    Stores exact, untouched raw bytes alongside a decoded UTF-8 projection
--    strictly for FTS5 indexing.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sources (
    id            INTEGER PRIMARY KEY,
    domain        TEXT    NOT NULL,                 -- e.g., 'COBOL', 'PCOPY', 'JCL', 'MFS', 'PROC'
    member_name   TEXT    NOT NULL,                 -- e.g., 'CUSTUPD', 'CPYCUST'
    original_path TEXT    NOT NULL,                 -- Original relative path from ingestion
    encoding      TEXT    NOT NULL DEFAULT 'UTF-8', -- Detected/known source encoding (e.g., 'CP1252', 'ISO-8859-1')
    raw_content   BLOB    NOT NULL,                 -- 100% untouched byte-for-byte file content
    search_text   TEXT    NOT NULL,                 -- Decoded UTF-8 projection for FTS5 only
    sha256        TEXT    NOT NULL,                 -- SHA-256 hash of raw_content for incremental parsing
    byte_size     INTEGER NOT NULL,
    ingested_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),

    UNIQUE(domain, member_name, original_path)
);

CREATE INDEX IF NOT EXISTS idx_sources_domain ON sources(domain);
CREATE INDEX IF NOT EXISTS idx_sources_member ON sources(member_name);
CREATE INDEX IF NOT EXISTS idx_sources_sha256 ON sources(sha256);

-- ----------------------------------------------------------------------------
-- 2. External-Content FTS5 Virtual Table (Sidecar Search Index)
--    Points back to `sources` via rowid without duplicating the text storage.
--    Mainframe-safe tokenizer keeps '-', '_', '@', '#', '$' inside tokens.
-- ----------------------------------------------------------------------------
CREATE VIRTUAL TABLE IF NOT EXISTS sources_fts USING fts5(
    domain,
    member_name,
    search_text,
    content='sources',
    content_rowid='id',
    tokenize="unicode61 tokenchars '-_@#$'"
);

-- ----------------------------------------------------------------------------
-- 3. Automatic Sync Triggers
--    Keeps the FTS5 index synchronized whenever `sources` is modified.
-- ----------------------------------------------------------------------------
CREATE TRIGGER IF NOT EXISTS sources_ai AFTER INSERT ON sources BEGIN
    INSERT INTO sources_fts(rowid, domain, member_name, search_text)
    VALUES (new.id, new.domain, new.member_name, new.search_text);
END;

CREATE TRIGGER IF NOT EXISTS sources_ad AFTER DELETE ON sources BEGIN
    INSERT INTO sources_fts(sources_fts, rowid, domain, member_name, search_text)
    VALUES ('delete', old.id, old.domain, old.member_name, old.search_text);
END;

CREATE TRIGGER IF NOT EXISTS sources_au AFTER UPDATE ON sources BEGIN
    INSERT INTO sources_fts(sources_fts, rowid, domain, member_name, search_text)
    VALUES ('delete', old.id, old.domain, old.member_name, old.search_text);
    INSERT INTO sources_fts(rowid, domain, member_name, search_text)
    VALUES (new.id, new.domain, new.member_name, new.search_text);
END;

-- ----------------------------------------------------------------------------
-- 4. Example Queries (Commented Out)
-- ----------------------------------------------------------------------------

-- A) Pre-filter: Fetch untouched raw bytes for COBOL members mentioning a copybook
--    (Always double-quote hyphenated mainframe identifiers in MATCH queries)
/*
SELECT s.id, s.member_name, s.encoding, s.raw_content
FROM sources_fts f
JOIN sources s ON s.id = f.rowid
WHERE sources_fts MATCH 'domain:COBOL AND "WS-CUST-ID"';
*/

-- B) Cross-domain triage with context snippets
/*
SELECT
    s.domain,
    s.member_name,
    snippet(sources_fts, 2, '[', ']', '...', 12) AS match_context
FROM sources_fts f
JOIN sources s ON s.id = f.rowid
WHERE sources_fts MATCH '"EXEC DLI"'
ORDER BY bm25(sources_fts);
*/