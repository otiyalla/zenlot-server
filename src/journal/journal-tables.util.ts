/**
 * Journal V3 Phase 2 (SCRUM-85): lightweight tables in standalone journals.
 *
 * The app stores notes as a Lexical editor state (JSON). Tables are `table`
 * nodes holding `tablerow` nodes holding `tablecell` nodes. Builds released
 * before tables only know list nodes, so they can neither show nor keep a
 * table: these helpers let the journal service spot table-bearing notes and
 * refuse saves that could damage them.
 */

/** Upper bounds per table, matching the app (PRD Phase 2, provisional). */
export const JOURNAL_TABLE_MAX_COLUMNS = 10;
export const JOURNAL_TABLE_MAX_ROWS = 50;

/**
 * The oldest app version whose editor can keep tables. Builds released before
 * SCRUM-85 send no version at all, so any version is enough to tell them
 * apart; raise it with `JOURNAL_TABLES_MIN_APP_VERSION` if a later build ever
 * loses table support.
 */
export const DEFAULT_JOURNAL_TABLES_MIN_APP_VERSION = '1.7.0';

export function journalTablesMinAppVersion(): string {
  const configured = process.env.JOURNAL_TABLES_MIN_APP_VERSION?.trim();
  return configured && parseVersion(configured)
    ? configured
    : DEFAULT_JOURNAL_TABLES_MIN_APP_VERSION;
}

export interface JournalTableShape {
  rows: number;
  columns: number;
  /** The table sits inside another table's cell. */
  nested: boolean;
}

export type JournalTableViolation = 'rows' | 'columns' | 'nested';

type EditorNode = {
  type?: unknown;
  children?: unknown;
  colSpan?: unknown;
};

function childrenOf(node: EditorNode): EditorNode[] {
  return Array.isArray(node.children) ? (node.children as EditorNode[]) : [];
}

function parseRoot(editorState: string | null | undefined): EditorNode | null {
  if (!editorState) return null;
  try {
    const parsed = JSON.parse(editorState) as { root?: EditorNode } | null;
    return parsed && typeof parsed === 'object' && parsed.root
      ? parsed.root
      : null;
  } catch {
    return null;
  }
}

function shapeOf(table: EditorNode, nested: boolean): JournalTableShape {
  const rows = childrenOf(table).filter((row) => row.type === 'tablerow');
  let columns = 0;
  for (const row of rows) {
    let width = 0;
    for (const cell of childrenOf(row)) {
      if (cell.type !== 'tablecell') continue;
      const span =
        typeof cell.colSpan === 'number' && cell.colSpan > 1 ? cell.colSpan : 1;
      width += span;
    }
    columns = Math.max(columns, width);
  }
  return { rows: rows.length, columns, nested };
}

/** Every table in the note, in document order, nested ones included. */
export function findJournalTables(
  editorState: string | null | undefined,
): JournalTableShape[] {
  const root = parseRoot(editorState);
  if (!root) return [];
  const tables: JournalTableShape[] = [];
  // Iterative walk: a hostile payload can nest deeply.
  const stack: { node: EditorNode; insideTable: boolean }[] = [
    { node: root, insideTable: false },
  ];
  while (stack.length > 0) {
    const { node, insideTable } = stack.pop()!;
    const isTable = node.type === 'table';
    if (isTable) tables.push(shapeOf(node, insideTable));
    const children = childrenOf(node);
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child && typeof child === 'object') {
        stack.push({ node: child, insideTable: insideTable || isTable });
      }
    }
  }
  return tables;
}

export function hasJournalTable(
  editorState: string | null | undefined,
): boolean {
  return findJournalTables(editorState).length > 0;
}

/** The first rule a note's tables break, if any. */
export function journalTableViolation(
  editorState: string | null | undefined,
): JournalTableViolation | null {
  for (const table of findJournalTables(editorState)) {
    if (table.nested) return 'nested';
    if (table.columns > JOURNAL_TABLE_MAX_COLUMNS) return 'columns';
    if (table.rows > JOURNAL_TABLE_MAX_ROWS) return 'rows';
  }
  return null;
}

function parseVersion(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

/** Whether an app reporting `appVersion` can keep tables in a note. */
export function appVersionSupportsTables(
  appVersion: string | null | undefined,
  minVersion = journalTablesMinAppVersion(),
): boolean {
  if (!appVersion) return false;
  const version = parseVersion(appVersion);
  const min = parseVersion(minVersion);
  if (!version || !min) return false;
  for (let i = 0; i < 3; i++) {
    if (version[i] !== min[i]) return version[i] > min[i];
  }
  return true;
}
