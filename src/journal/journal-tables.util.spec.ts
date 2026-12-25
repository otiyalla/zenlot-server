import {
  JOURNAL_TABLE_MAX_COLUMNS,
  JOURNAL_TABLE_MAX_ROWS,
  appVersionSupportsTables,
  findJournalTables,
  hasJournalTable,
  journalTableViolation,
  journalTablesMinAppVersion,
} from './journal-tables.util';

const paragraph = (text: string) => ({
  type: 'paragraph',
  children: text ? [{ type: 'text', text }] : [],
});

const cell = (text = '', extra: Record<string, unknown> = {}) => ({
  type: 'tablecell',
  headerState: 0,
  children: [paragraph(text)],
  ...extra,
});

const tableNode = (rows: number, columns: number) => ({
  type: 'table',
  children: Array.from({ length: rows }, () => ({
    type: 'tablerow',
    children: Array.from({ length: columns }, () => cell('x')),
  })),
});

const editorStateWith = (...children: unknown[]) =>
  JSON.stringify({ root: { type: 'root', children } });

describe('journal table helpers', () => {
  it('finds no tables in plain notes, lists, empty or broken state', () => {
    expect(hasJournalTable(editorStateWith(paragraph('Followed plan')))).toBe(
      false,
    );
    expect(
      hasJournalTable(
        editorStateWith({
          type: 'list',
          children: [{ type: 'listitem', children: [] }],
        }),
      ),
    ).toBe(false);
    expect(hasJournalTable(undefined)).toBe(false);
    expect(hasJournalTable('')).toBe(false);
    expect(hasJournalTable('{not json')).toBe(false);
    expect(hasJournalTable('null')).toBe(false);
  });

  it('measures every table in the note', () => {
    expect(
      findJournalTables(
        editorStateWith(paragraph('a'), tableNode(3, 4), tableNode(1, 2)),
      ),
    ).toEqual([
      { rows: 3, columns: 4, nested: false, wellFormed: true },
      { rows: 1, columns: 2, nested: false, wellFormed: true },
    ]);
  });

  it('accepts the spans of 1 the app writes on every cell', () => {
    const plain = {
      type: 'table',
      children: [
        {
          type: 'tablerow',
          children: [
            cell('a', { colSpan: 1, rowSpan: 1 }),
            cell('b', { colSpan: 1, rowSpan: 1 }),
          ],
        },
      ],
    };
    expect(journalTableViolation(editorStateWith(plain))).toBeNull();
  });

  it.each([
    ['a null row', { type: 'table', children: [null] }],
    [
      'a null cell',
      { type: 'table', children: [{ type: 'tablerow', children: [null] }] },
    ],
    ['no rows', { type: 'table', children: [] }],
    ['no children at all', { type: 'table' }],
    [
      'an empty row',
      { type: 'table', children: [{ type: 'tablerow', children: [] }] },
    ],
    [
      'a row that is not a table row',
      { type: 'table', children: [paragraph('loose text')] },
    ],
    [
      'a cell that is not a table cell',
      {
        type: 'table',
        children: [{ type: 'tablerow', children: [paragraph('x')] }],
      },
    ],
    [
      'rows of different widths',
      {
        type: 'table',
        children: [
          { type: 'tablerow', children: [cell(), cell()] },
          { type: 'tablerow', children: [cell()] },
        ],
      },
    ],
    [
      'a merged column',
      {
        type: 'table',
        children: [{ type: 'tablerow', children: [cell('a', { colSpan: 3 })] }],
      },
    ],
    [
      'a row span past the row cap',
      {
        type: 'table',
        children: [
          { type: 'tablerow', children: [cell('a', { rowSpan: 51 })] },
        ],
      },
    ],
    [
      'a span that is not a whole number',
      {
        type: 'table',
        children: [
          { type: 'tablerow', children: [cell('a', { colSpan: '2' })] },
        ],
      },
    ],
  ])('rejects a table with %s without throwing', (_label, table) => {
    const state = editorStateWith(paragraph('before'), table);
    expect(() => findJournalTables(state)).not.toThrow();
    expect(hasJournalTable(state)).toBe(true);
    expect(journalTableViolation(state)).toBe('invalid');
  });

  it('flags a table nested in a cell', () => {
    const outer = {
      type: 'table',
      children: [
        {
          type: 'tablerow',
          children: [{ type: 'tablecell', children: [tableNode(1, 1)] }],
        },
      ],
    };
    const state = editorStateWith(outer);
    expect(findJournalTables(state)).toEqual([
      { rows: 1, columns: 1, nested: false, wellFormed: true },
      { rows: 1, columns: 1, nested: true, wellFormed: true },
    ]);
    expect(journalTableViolation(state)).toBe('nested');
  });

  it('accepts tables at the caps and rejects one past them', () => {
    expect(
      journalTableViolation(
        editorStateWith(
          tableNode(JOURNAL_TABLE_MAX_ROWS, JOURNAL_TABLE_MAX_COLUMNS),
        ),
      ),
    ).toBeNull();
    expect(
      journalTableViolation(
        editorStateWith(tableNode(1, JOURNAL_TABLE_MAX_COLUMNS + 1)),
      ),
    ).toBe('columns');
    expect(
      journalTableViolation(
        editorStateWith(tableNode(JOURNAL_TABLE_MAX_ROWS + 1, 1)),
      ),
    ).toBe('rows');
  });

  describe('appVersionSupportsTables', () => {
    const original = process.env.JOURNAL_TABLES_MIN_APP_VERSION;
    afterEach(() => {
      if (original === undefined)
        delete process.env.JOURNAL_TABLES_MIN_APP_VERSION;
      else process.env.JOURNAL_TABLES_MIN_APP_VERSION = original;
    });

    it('refuses apps that send no or an unreadable version', () => {
      expect(appVersionSupportsTables(undefined)).toBe(false);
      expect(appVersionSupportsTables('')).toBe(false);
      expect(appVersionSupportsTables('latest')).toBe(false);
    });

    it('compares versions against the minimum', () => {
      expect(appVersionSupportsTables('1.7.0', '1.7.0')).toBe(true);
      expect(appVersionSupportsTables('1.10.0', '1.7.0')).toBe(true);
      expect(appVersionSupportsTables('2.0', '1.7.0')).toBe(true);
      expect(appVersionSupportsTables('1.6.9', '1.7.0')).toBe(false);
      expect(appVersionSupportsTables('1.7.0', '1.7.1')).toBe(false);
    });

    it('reads the minimum from the environment, ignoring junk', () => {
      process.env.JOURNAL_TABLES_MIN_APP_VERSION = '1.9.0';
      expect(journalTablesMinAppVersion()).toBe('1.9.0');
      expect(appVersionSupportsTables('1.8.0')).toBe(false);
      process.env.JOURNAL_TABLES_MIN_APP_VERSION = 'soon';
      expect(journalTablesMinAppVersion()).toBe('1.7.0');
    });
  });
});
