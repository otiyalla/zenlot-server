/**
 * Journal V3 Phase 2 (SCRUM-85): lightweight tables in standalone journals.
 *
 * The app stores notes as a Lexical editor state (JSON). Tables are `table`
 * nodes holding `tablerow` nodes holding `tablecell` nodes. Builds released
 * before tables only know list nodes, so they can neither show nor keep a
 * table: these helpers let the journal service spot table-bearing notes and
 * refuse saves that could damage them.
 */

import { BadRequestException } from '@nestjs/common';

/** Error code for a table sent to a trade note or trade-linked journal. */
export const JOURNAL_TABLES_STANDALONE_ONLY = 'JOURNAL_TABLES_STANDALONE_ONLY';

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
  /**
   * The table is a plain, filled grid: at least one row, every row a
   * `tablerow` of `tablecell`s, every row as wide as the others, and no
   * merged cells (spans of 1 only), as the app's editor makes them.
   */
  wellFormed: boolean;
}

/** `invalid`: a table that isn't a plain grid (see `wellFormed`). */
export type JournalTableViolation = 'rows' | 'columns' | 'nested' | 'invalid';

type EditorNode = {
  type?: unknown;
  children?: unknown;
  colSpan?: unknown;
  rowSpan?: unknown;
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

function isNode(value: unknown): value is EditorNode {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** A span the app's grid can hold: absent, or exactly 1 (no merged cells). */
function isPlainSpan(span: unknown): boolean {
  return span === undefined || span === 1;
}

/**
 * The table's size and whether it is a plain grid. Anything else in its
 * children (null, text, a non-row) or in a row's (a non-cell), a merged cell,
 * an empty table or row, or rows of different widths makes it not well formed.
 */
function shapeOf(table: EditorNode, nested: boolean): JournalTableShape {
  const children = Array.isArray(table.children)
    ? (table.children as unknown[])
    : [];
  let wellFormed = Array.isArray(table.children) && children.length > 0;
  let rows = 0;
  let columns = 0;
  let firstWidth: number | null = null;
  for (const row of children) {
    if (!isNode(row) || row.type !== 'tablerow') {
      wellFormed = false;
      continue;
    }
    rows += 1;
    const cells = Array.isArray(row.children)
      ? (row.children as unknown[])
      : [];
    if (!Array.isArray(row.children) || cells.length === 0) wellFormed = false;
    let width = 0;
    for (const cell of cells) {
      if (!isNode(cell) || cell.type !== 'tablecell') {
        wellFormed = false;
        continue;
      }
      if (!isPlainSpan(cell.colSpan) || !isPlainSpan(cell.rowSpan)) {
        wellFormed = false;
      }
      width += 1;
    }
    if (firstWidth === null) firstWidth = width;
    else if (width !== firstWidth) wellFormed = false;
    columns = Math.max(columns, width);
  }
  return { rows, columns, nested, wellFormed };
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
      if (isNode(child)) {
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
    if (!table.wellFormed) return 'invalid';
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

/**
 * Refuses a trade note that holds a table (SCRUM-85). Trade notes are written
 * by the trade routes (logging, editing and closing a trade) and their editors
 * can't show or keep tables, so tables stay in standalone journals. Call this
 * before anything is written, so a refused request changes nothing.
 */
export function assertTradeNoteHasNoTable(
  editorState: string | null | undefined,
): void {
  if (hasJournalTable(editorState)) {
    throw new BadRequestException({
      code: JOURNAL_TABLES_STANDALONE_ONLY,
      message: 'Tables can only be added to standalone journals.',
    });
  }
}
