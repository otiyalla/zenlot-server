# Journal tables: save safeguards (SCRUM-85)

Journal V3 Phase 2 adds lightweight tables to standalone journals. The app stores
them as Lexical `table` / `tablerow` / `tablecell` nodes inside `journal.editorState`.
App builds released before tables register only list nodes, so they can neither show
nor keep a table. The journal API protects table notes on every save.

## Rules (`PUT /journal/:id`, `POST /journal`)

A save that writes note content (`editorState` or `plainText`) to a note that has a
table, or that adds one, must:

1. Send `appVersion` at or above `JOURNAL_TABLES_MIN_APP_VERSION` (default `1.7.0`).
   Older builds send no version, so they are refused whatever table nodes their save
   still contains. Error `400`, `code: JOURNAL_TABLES_UNSUPPORTED_VERSION`.
2. Send `baseUpdatedAt`, the journal's `updatedAt` the edit started from.
   Missing: `400`, `code: JOURNAL_REVISION_REQUIRED`.
3. Match the stored revision. The check and the write are one `UPDATE ... WHERE
   "updatedAt" = base`, so two saves of the same revision cannot both land, and the
   new `updatedAt` always moves forward. Stale: `409`, `code: JOURNAL_REVISION_CONFLICT`,
   with the latest journal in `latest` so the app can show it without losing its draft.

Incoming tables must also stay in standalone journals (not trade-linked journals or
legacy trade notes, `JOURNAL_TABLES_STANDALONE_ONLY`), within 10 columns and 50 rows,
and never nest (`JOURNAL_TABLE_LIMIT`, with `limit: rows | columns | nested`).

Pin and archive updates do not touch content and keep working from any build. A
content save on a note without tables needs no version or revision, but it is written
only if the note is unchanged since the server read it (`updatedAt` match); otherwise the
server reads it again and re-applies the rules, so a table added meanwhile by another
device can't be overwritten. After three such retries it answers 409
`JOURNAL_REVISION_CONFLICT`.

## Rollout

Deploy this server before the app build that sends `appVersion` and `baseUpdatedAt`:
the global `ValidationPipe` forbids unknown fields, so an older server rejects them.
