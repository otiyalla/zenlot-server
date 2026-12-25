import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { JournalService, JOURNAL_SAVE_ERROR_CODES } from './journal.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateJournalDto } from './dto/create-journal.dto';
import { Prisma } from '../../prisma/generated/prisma/client';

/**
 * SCRUM-85 save safeguards, against a small in-memory journal table whose
 * `update` matches its whole `where` (revision included) and returns the row
 * as written, the way one SQL UPDATE ... RETURNING does.
 */

const OWNER = '00000000-0000-4000-8000-000000000001';
const APP_VERSION = '1.7.0';

const paragraph = (text: string) => ({
  type: 'paragraph',
  children: [{ type: 'text', text }],
});
const table = (rows: number, columns: number) => ({
  type: 'table',
  children: Array.from({ length: rows }, () => ({
    type: 'tablerow',
    children: Array.from({ length: columns }, () => ({
      type: 'tablecell',
      headerState: 0,
      children: [paragraph('cell')],
    })),
  })),
});
const state = (...children: unknown[]) =>
  JSON.stringify({ root: { type: 'root', children } });

const TABLE_NOTE = state(paragraph('Week 51'), table(3, 3));
const PLAIN_NOTE = state(paragraph('Week 51'));

type Row = {
  id: string;
  userId: string;
  tradeId: string | null;
  symbol: string;
  title: string | null;
  plainText: string | null;
  editorState: string | null;
  tags: string[];
  isPinned: boolean;
  isArchived: boolean;
  updatedAt: Date;
};

function matches(row: Row, where: Record<string, unknown>) {
  return Object.entries(where).every(([key, value]) => {
    const current = row[key as keyof Row];
    if (value instanceof Date) {
      return current instanceof Date && current.getTime() === value.getTime();
    }
    return current === value;
  });
}

function fakePrisma(rows: Row[]) {
  const pick = (row: Row, select?: Record<string, boolean>) =>
    select
      ? Object.fromEntries(
          Object.keys(select).map((key) => [key, row[key as keyof Row]]),
        )
      : { ...row };
  return {
    journal: {
      findFirst: jest.fn(
        ({
          where,
          select,
        }: {
          where: Record<string, unknown>;
          select?: Record<string, boolean>;
        }) => {
          const row = rows.find((r) => matches(r, where));
          return Promise.resolve(row ? pick(row, select) : null);
        },
      ),
      update: jest.fn(
        ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Partial<Row>;
        }) => {
          const row = rows.find((r) => matches(r, where));
          if (!row) {
            return Promise.reject(
              new Prisma.PrismaClientKnownRequestError('No record found', {
                code: 'P2025',
                clientVersion: 'test',
              }),
            );
          }
          // @updatedAt moves on every write unless the save sets it itself.
          Object.assign(row, { updatedAt: new Date() }, data);
          return Promise.resolve({ ...row });
        },
      ),
      updateMany: jest.fn(
        ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Partial<Row>;
        }) => {
          const hit = rows.filter((r) => matches(r, where));
          hit.forEach((row) => Object.assign(row, data));
          return Promise.resolve({ count: hit.length });
        },
      ),
      create: jest.fn(({ data }: { data: Partial<Row> }) =>
        Promise.resolve({ id: 'created', ...data }),
      ),
    },
    trade: {
      findFirst: jest.fn(() => Promise.resolve({ id: 'trade-1' })),
      update: jest.fn(),
    },
  };
}

const REVISION = new Date('2026-12-20T10:00:00.000Z');

function journalRow(overrides: Partial<Row> = {}): Row {
  return {
    id: 'journal-1',
    userId: OWNER,
    tradeId: null,
    symbol: 'EURUSD',
    title: 'Weekly review',
    plainText: 'Week 51',
    editorState: TABLE_NOTE,
    tags: [],
    isPinned: false,
    isArchived: false,
    updatedAt: new Date(REVISION),
    ...overrides,
  };
}

async function expectCode(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).not.toBeNull();
  const body = (error as BadRequestException).getResponse() as {
    code?: string;
  };
  expect(body.code).toBe(code);
  return error;
}

describe('JournalService table save safeguards (SCRUM-85)', () => {
  let rows: Row[];
  let prisma: ReturnType<typeof fakePrisma>;
  let service: JournalService;

  beforeEach(() => {
    rows = [journalRow()];
    prisma = fakePrisma(rows);
    service = new JournalService(prisma as unknown as PrismaService);
  });

  const edit = (overrides: Record<string, unknown> = {}) =>
    service.updateByUser('journal-1', OWNER, {
      plainText: 'Week 51 edited',
      editorState: TABLE_NOTE,
      appVersion: APP_VERSION,
      baseUpdatedAt: REVISION.toISOString(),
      ...overrides,
    });

  it('saves a table note from a current app at the current revision', async () => {
    const saved = await edit();

    expect(saved).toMatchObject({ plainText: 'Week 51 edited' });
    expect(rows[0].plainText).toBe('Week 51 edited');
    expect(rows[0].updatedAt.getTime()).toBeGreaterThan(REVISION.getTime());
    expect(prisma.journal.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'journal-1',
          userId: OWNER,
          tradeId: null,
          updatedAt: REVISION,
        },
      }),
    );
  });

  it('returns this save’s own row, not one written right after it', async () => {
    const saved = (await edit({ plainText: 'Mine' })) as { updatedAt: Date };
    const mine = new Date(saved.updatedAt);
    // Another device saves the moment this one finishes.
    rows[0].plainText = 'Theirs';
    rows[0].updatedAt = new Date(mine.getTime() + 10);

    expect(saved).toMatchObject({ plainText: 'Mine' });
    expect(mine.getTime()).toBeLessThan(rows[0].updatedAt.getTime());
    // The result came from the write itself; only the initial read used findFirst.
    expect(prisma.journal.findFirst).toHaveBeenCalledTimes(1);
  });

  it('rejects the older of two edits of the same note and returns the latest', async () => {
    await edit({ plainText: 'From the phone' });

    const error = await expectCode(
      edit({ plainText: 'From the tablet' }),
      JOURNAL_SAVE_ERROR_CODES.revisionConflict,
    );

    expect(error).toBeInstanceOf(ConflictException);
    const body = (error as ConflictException).getResponse() as {
      latest?: { plainText?: string };
    };
    expect(body.latest?.plainText).toBe('From the phone');
    expect(rows[0].plainText).toBe('From the phone');
  });

  it('writes only one of two saves sent at the same moment', async () => {
    const results = await Promise.allSettled([
      edit({ plainText: 'First' }),
      edit({ plainText: 'Second' }),
    ]);

    const written = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect(written).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toBeInstanceOf(ConflictException);
    expect(['First', 'Second']).toContain(rows[0].plainText);
  });

  it('rejects a save with no revision even when tables remain', async () => {
    await expectCode(
      edit({ baseUpdatedAt: undefined }),
      JOURNAL_SAVE_ERROR_CODES.revisionRequired,
    );
    expect(rows[0].plainText).toBe('Week 51');
  });

  it.each([
    ['keeps every table', TABLE_NOTE],
    ['keeps one of two tables', state(table(2, 2))],
    ['drops the table', PLAIN_NOTE],
  ])(
    'rejects an app without table support that %s',
    async (_label, editorState) => {
      rows[0].editorState = state(table(2, 2), table(3, 3));
      await expectCode(
        edit({ editorState, appVersion: undefined, baseUpdatedAt: undefined }),
        JOURNAL_SAVE_ERROR_CODES.tablesUnsupportedVersion,
      );
      // An older build echoing a revision is still refused.
      await expectCode(
        edit({ editorState, appVersion: undefined }),
        JOURNAL_SAVE_ERROR_CODES.tablesUnsupportedVersion,
      );
      expect(prisma.journal.update).not.toHaveBeenCalled();
    },
  );

  it('rejects an app version below the configured minimum', async () => {
    const previous = process.env.JOURNAL_TABLES_MIN_APP_VERSION;
    process.env.JOURNAL_TABLES_MIN_APP_VERSION = '1.8.0';
    try {
      await expectCode(
        edit(),
        JOURNAL_SAVE_ERROR_CODES.tablesUnsupportedVersion,
      );
    } finally {
      if (previous === undefined)
        delete process.env.JOURNAL_TABLES_MIN_APP_VERSION;
      else process.env.JOURNAL_TABLES_MIN_APP_VERSION = previous;
    }
  });

  it('guards a save that adds the first table to a plain note', async () => {
    rows[0].editorState = PLAIN_NOTE;

    await expectCode(
      edit({ baseUpdatedAt: undefined }),
      JOURNAL_SAVE_ERROR_CODES.revisionRequired,
    );
    await expect(edit()).resolves.toMatchObject({ editorState: TABLE_NOTE });
  });

  it('keeps plain notes on the existing save path', async () => {
    rows[0].editorState = PLAIN_NOTE;

    await service.updateByUser('journal-1', OWNER, {
      plainText: 'No tables here',
      editorState: PLAIN_NOTE,
    });

    expect(rows[0].plainText).toBe('No tables here');
    // No version or revision needed, but the write only lands on the note as read.
    expect(prisma.journal.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ updatedAt: REVISION }) as unknown,
      }),
    );
  });

  it('rejects the slower of two saves that both removed the last table', async () => {
    // Both devices edited the table note at REVISION and removed its table.
    await edit({ plainText: 'Phone', editorState: PLAIN_NOTE });
    expect(rows[0].plainText).toBe('Phone');

    await expectCode(
      edit({ plainText: 'Tablet', editorState: PLAIN_NOTE }),
      JOURNAL_SAVE_ERROR_CODES.revisionConflict,
    );
    expect(rows[0].plainText).toBe('Phone');
  });

  it('checks a plain note save against the revision it names', async () => {
    rows[0].editorState = PLAIN_NOTE;
    rows[0].updatedAt = new Date(REVISION.getTime() + 5);

    await expectCode(
      edit({ plainText: 'From an older version', editorState: PLAIN_NOTE }),
      JOURNAL_SAVE_ERROR_CODES.revisionConflict,
    );
    await expect(
      edit({
        plainText: 'From the latest version',
        editorState: PLAIN_NOTE,
        baseUpdatedAt: rows[0].updatedAt.toISOString(),
      }),
    ).resolves.toMatchObject({ plainText: 'From the latest version' });
  });

  it('re-checks an older app’s save when a table is added between its read and write', async () => {
    rows[0].editorState = PLAIN_NOTE;
    // Another device adds the first table right after the older app's read.
    const read = prisma.journal.findFirst.getMockImplementation()!;
    prisma.journal.findFirst.mockImplementationOnce(async (args) => {
      const snapshot = await read(args);
      rows[0].editorState = TABLE_NOTE;
      rows[0].updatedAt = new Date(REVISION.getTime() + 5);
      return snapshot;
    });

    await expectCode(
      service.updateByUser('journal-1', OWNER, {
        plainText: 'Old app text',
        editorState: PLAIN_NOTE,
      }),
      JOURNAL_SAVE_ERROR_CODES.tablesUnsupportedVersion,
    );
    expect(rows[0].editorState).toBe(TABLE_NOTE);
  });

  it('gives up with a conflict if the note keeps changing under a save', async () => {
    rows[0].editorState = PLAIN_NOTE;
    prisma.journal.update.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('No record found', {
        code: 'P2025',
        clientVersion: 'test',
      }),
    );

    await expectCode(
      service.updateByUser('journal-1', OWNER, {
        plainText: 'Busy note',
        editorState: PLAIN_NOTE,
      }),
      JOURNAL_SAVE_ERROR_CODES.revisionConflict,
    );
    expect(prisma.journal.update).toHaveBeenCalledTimes(3);
  });

  it('lets an older app pin or archive a table note', async () => {
    await service.updateByUser('journal-1', OWNER, { isPinned: true });

    expect(rows[0].isPinned).toBe(true);
    expect(rows[0].editorState).toBe(TABLE_NOTE);
  });

  it('moves the revision forward on a pin made just after a table save', async () => {
    // A table save can stamp a revision just ahead of the clock.
    const ahead = new Date(Date.now() + 60_000);
    rows[0].updatedAt = ahead;

    const pinned = (await service.updateByUser('journal-1', OWNER, {
      isPinned: true,
    })) as { updatedAt: Date };

    expect(new Date(pinned.updatedAt).getTime()).toBeGreaterThan(
      ahead.getTime(),
    );
    // An out-of-date save that still holds the old revision is refused.
    await expectCode(
      edit({ baseUpdatedAt: ahead.toISOString(), plainText: 'Stale' }),
      JOURNAL_SAVE_ERROR_CODES.revisionConflict,
    );
  });

  it('rejects tables over the size caps or nested tables', async () => {
    await expectCode(
      edit({ editorState: state(table(51, 2)) }),
      JOURNAL_SAVE_ERROR_CODES.tableLimit,
    );
    await expectCode(
      edit({ editorState: state(table(2, 11)) }),
      JOURNAL_SAVE_ERROR_CODES.tableLimit,
    );
    const nested = {
      type: 'table',
      children: [
        {
          type: 'tablerow',
          children: [{ type: 'tablecell', children: [table(1, 1)] }],
        },
      ],
    };
    await expectCode(
      edit({ editorState: state(nested) }),
      JOURNAL_SAVE_ERROR_CODES.tableLimit,
    );
    expect(rows[0].plainText).toBe('Week 51');
  });

  it.each([
    ['a null row', { type: 'table', children: [null] }],
    [
      'a null cell',
      { type: 'table', children: [{ type: 'tablerow', children: [null] }] },
    ],
    ['no rows', { type: 'table', children: [] }],
    [
      'a cell spanning 51 rows',
      {
        type: 'table',
        children: [
          {
            type: 'tablerow',
            children: [{ type: 'tablecell', rowSpan: 51, children: [] }],
          },
        ],
      },
    ],
  ])(
    'refuses a table with %s and leaves the note and revision as they were',
    async (_label, broken) => {
      await expectCode(
        edit({ editorState: state(paragraph('Week 51'), broken) }),
        JOURNAL_SAVE_ERROR_CODES.tableLimit,
      );
      expect(rows[0].editorState).toBe(TABLE_NOTE);
      expect(rows[0].updatedAt).toEqual(REVISION);
    },
  );

  it('keeps tables out of trade-linked journals and legacy trade notes', async () => {
    rows[0].tradeId = 'trade-1';
    rows[0].editorState = PLAIN_NOTE;
    await expectCode(
      edit({ tradeId: 'trade-1' }),
      JOURNAL_SAVE_ERROR_CODES.tablesStandaloneOnly,
    );

    // Legacy trade notes use the trade ID as their journal ID.
    await expectCode(
      service.updateByUser('trade-9', OWNER, {
        tradeId: 'trade-9',
        editorState: TABLE_NOTE,
        appVersion: APP_VERSION,
      }),
      JOURNAL_SAVE_ERROR_CODES.tablesStandaloneOnly,
    );
    expect(prisma.trade.update).not.toHaveBeenCalled();
  });

  it('reports a note deleted while it was being saved as not found', async () => {
    prisma.journal.update.mockImplementationOnce(() => {
      rows.splice(0, 1);
      return Promise.reject(
        new Prisma.PrismaClientKnownRequestError('No record found', {
          code: 'P2025',
          clientVersion: 'test',
        }),
      );
    });

    await expect(edit()).rejects.toBeInstanceOf(NotFoundException);
  });

  describe('create', () => {
    const dto = (overrides: Partial<CreateJournalDto> = {}) =>
      ({
        userId: OWNER,
        symbol: 'EURUSD',
        title: 'Weekly review',
        tags: [],
        plainText: 'Week 51',
        editorState: TABLE_NOTE,
        isPinned: false,
        isArchived: false,
        appVersion: APP_VERSION,
        ...overrides,
      }) as CreateJournalDto;

    it('creates a standalone table note without passing the app version on', async () => {
      await service.create(dto());

      const [[{ data }]] = prisma.journal.create.mock.calls as unknown as [
        [{ data: Record<string, unknown> }],
      ];
      expect(data.editorState).toBe(TABLE_NOTE);
      expect(data).not.toHaveProperty('appVersion');
    });

    it('refuses a damaged table in a new note', async () => {
      await expectCode(
        service.create(
          dto({
            editorState: state(paragraph('x'), {
              type: 'table',
              children: [{ type: 'tablerow', children: [null] }],
            }),
          }),
        ),
        JOURNAL_SAVE_ERROR_CODES.tableLimit,
      );
      expect(prisma.journal.create).not.toHaveBeenCalled();
    });

    it('refuses a table note from an app without table support', async () => {
      await expectCode(
        service.create(dto({ appVersion: undefined })),
        JOURNAL_SAVE_ERROR_CODES.tablesUnsupportedVersion,
      );
    });

    it('refuses a table in a new trade-linked journal', async () => {
      await expectCode(
        service.create(dto({ tradeId: 'trade-1' })),
        JOURNAL_SAVE_ERROR_CODES.tablesStandaloneOnly,
      );
      expect(prisma.journal.create).not.toHaveBeenCalled();
    });

    it('creates plain notes from any app as before', async () => {
      await expect(
        service.create(dto({ editorState: PLAIN_NOTE, appVersion: undefined })),
      ).resolves.toMatchObject({ id: 'created' });
    });
  });
});
