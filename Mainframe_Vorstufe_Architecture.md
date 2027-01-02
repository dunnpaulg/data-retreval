# Mainframe Source Staging (*Vorstufe*) Architecture

## 1. Core Concept: Immutable Bronze Layer + FTS5 Sidecar

This architecture decouples **filesystem ingestion** from **domain-specific parsing** by placing all legacy mainframe artifacts (`COBOL`, `PCOPY`, `JCL`, `MFS`, `PROC`, etc.) into a single, frozen SQLite database.

* **Parsers never touch the filesystem.** They read clean, untouched bytes from SQLite.
* **FTS5 never mutates source code.** It acts strictly as an external-content inverted index pointing back to the primary table via `rowid`.
* **1 Row = 1 Member.** Granularity stays at the member level to keep ingestion simple and preserve multi-line statements.

---

## 2. Storage vs. Indexing

To guarantee that fixed-column layouts (columns 1–72, Area A/B, trailing spaces in columns 73–80, line endings, and legacy encodings) remain 100% intact, storage and search are separated:

| Column | Type | Purpose |
| :--- | :--- | :--- |
| `raw_content` | `BLOB` | **Source of Truth.** Exact byte-for-byte copy of the original file. Fed directly to downstream parsers. |
| `search_text` | `TEXT` | **Index Projection.** Decoded UTF-8 representation of the file, used solely by `sources_fts` for fast lookup. |
| `sha256` | `TEXT` | **Change Detection.** Hash of `raw_content` so downstream parsers only re-process modified members. |

Because `sources_fts` is configured with `content='sources'`, SQLite does not duplicate the text inside the FTS5 table—it only stores the inverted token index.

---

## 3. Mainframe Tokenizer & Querying Rules

### Custom Tokenizer
Standard FTS5 tokenizers split words on hyphens (`-`) and symbols. For mainframe identifiers (e.g., `WS-CUST-ID`, `#ACCT`, `$JOB1`), the virtual table uses:

```sql
tokenize="unicode61 tokenchars '-_@#$'"
```

### Query Quoting Rule (Critical)
Even with `-` configured as a token character, FTS5's **query parser** still treats an unquoted hyphen as a `NOT` operator. Always wrap hyphenated identifiers or multi-word phrases in double quotes:

* **Wrong:** `WHERE sources_fts MATCH 'WS-CUST-ID'` *(interpreted as `WS NOT CUST NOT ID`)*
* **Right:** `WHERE sources_fts MATCH '"WS-CUST-ID"'`

---

## 4. Downstream Parser Workflow

Use FTS5 as a **pre-filter** to avoid running heavy AST parsers over the entire codebase when answering targeted questions:

1. **Locate:** Query `sources_fts` filtered by `domain` and target keywords (e.g., `domain:COBOL AND "EXEC DLI"`).
2. **Fetch:** Join on `sources.id = sources_fts.rowid` to retrieve `raw_content` and `encoding`.
3. **Parse:** Pass the untouched `raw_content` bytes into the appropriate domain parser.

---

## 5. Strict Boundaries (What FTS5 Is *Not*)

FTS5 is a **locator**, not a **parser**. It has no awareness of:
* Column 7 comment indicators (`*`, `/`)
* String literals vs. executable statements
* `COPY` / `PCOPY` expansions or `REPLACING` clauses

Always treat FTS5 results as **candidate sets** to be verified by your domain parsers.