import { BadRequestException, NotFoundException } from '@nestjs/common';
import { JournalService } from './journal.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateJournalDto } from './dto/create-journal.dto';

const SAFE_AUTHOR_INCLUDE = {
  author: {
    select: {
      id: true,
      fname: true,
      lname: true,
    },
  },
};

describe('JournalService', () => {
  let service: JournalService;
  let journalCreate: jest.Mock;
  let tradeFindFirst: jest.Mock;

  const prisma = {
    journal: {
      create: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    trade: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
    },
  };

  const createDto: CreateJournalDto = {
    userId: '00000000-0000-4000-8000-000000000001',
    symbol: 'EURUSD',
    title: 'Trade review',
    tags: ['review'],
    plainText: 'Followed the plan',
    isPinned: false,
    isArchived: false,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    service = new JournalService(prisma as unknown as PrismaService);
    journalCreate = prisma.journal.create;
    tradeFindFirst = prisma.trade.findFirst;
    prisma.journal.create.mockResolvedValue({ id: 'journal-1' });
    prisma.journal.findMany.mockResolvedValue([]);
    prisma.journal.findUnique.mockResolvedValue({ id: 'journal-1' });
    prisma.journal.findFirst.mockResolvedValue({ id: 'journal-1' });
    prisma.journal.update.mockResolvedValue({ id: 'journal-1' });
    prisma.trade.findMany.mockResolvedValue([]);
  });

  it('selects only public author fields when creating a journal', async () => {
    await service.create(createDto);

    expect(prisma.journal.create).toHaveBeenCalledWith(
      expect.objectContaining({
        include: SAFE_AUTHOR_INCLUDE,
      }),
    );
  });

  it('uses the safe author selection for all journal read paths', async () => {
    await service.findAll();
    await service.findOne('journal-1');
    await service.findOneByUser('journal-1', createDto.userId);

    expect(prisma.journal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: SAFE_AUTHOR_INCLUDE,
      }),
    );
    expect(prisma.journal.findUnique).toHaveBeenCalledWith({
      where: { id: 'journal-1' },
      include: SAFE_AUTHOR_INCLUDE,
    });
    expect(prisma.journal.findFirst).toHaveBeenCalledWith({
      where: { id: 'journal-1', userId: createDto.userId },
      include: SAFE_AUTHOR_INCLUDE,
    });
  });

  it('keeps the trade relation while restricting author fields in user journal lists', async () => {
    await service.findByUserId(createDto.userId);

    expect(prisma.journal.findMany).toHaveBeenCalledWith({
      where: { userId: createDto.userId },
      include: {
        ...SAFE_AUTHOR_INCLUDE,
        trade: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  });

  it.each([
    {
      caseName: 'journal-only pinned search',
      searchDto: { userId: createDto.userId, isPinned: true },
      expectsTradeSearch: false,
    },
    {
      caseName: 'combined journal and trade search',
      searchDto: { userId: createDto.userId, query: 'plan' },
      expectsTradeSearch: true,
    },
  ])(
    'uses the safe author selection for $caseName',
    async ({ searchDto, expectsTradeSearch }) => {
      await service.search(searchDto);

      expect(prisma.journal.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          include: SAFE_AUTHOR_INCLUDE,
        }),
      );
      if (expectsTradeSearch) {
        expect(prisma.trade.findMany).toHaveBeenCalledTimes(1);
      } else {
        expect(prisma.trade.findMany).not.toHaveBeenCalled();
      }
    },
  );

  it('includes the full date-only end day for journal and trade searches', async () => {
    await service.search({
      userId: createDto.userId,
      end: '2026-07-27',
    });

    expect(prisma.journal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: createDto.userId,
          createdAt: {
            lte: new Date('2026-07-27T23:59:59.999Z'),
          },
        },
      }),
    );
    expect(prisma.trade.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          plainText: { not: null },
          userId: createDto.userId,
          createdAt: {
            lte: new Date('2026-07-27T23:59:59.999Z'),
          },
        },
      }),
    );
  });

  describe('updateByUser', () => {
    const owner = createDto.userId;

    it('updates a standalone journal scoped to its owner', async () => {
      const readAt = new Date('2026-12-20T10:00:00.000Z');
      prisma.journal.findFirst.mockResolvedValueOnce({
        tradeId: null,
        editorState: null,
        updatedAt: readAt,
      });

      await service.updateByUser('journal-1', owner, {
        title: 'Updated review',
      });

      expect(prisma.journal.findFirst).toHaveBeenCalledWith({
        where: { id: 'journal-1', userId: owner },
        select: { tradeId: true, editorState: true, updatedAt: true },
      });
      // Every write lands on the note as read and moves its revision forward.
      expect(prisma.journal.update).toHaveBeenCalledWith({
        where: {
          id: 'journal-1',
          userId: owner,
          tradeId: null,
          updatedAt: readAt,
        },
        data: {
          title: 'Updated review',
          updatedAt: expect.any(Date) as unknown,
        },
        include: SAFE_AUTHOR_INCLUDE,
      });
      expect(prisma.trade.update).not.toHaveBeenCalled();
    });

    it.each([undefined, '', 'Linked review'])(
      'updates the linked journal without writing the trade (title: %s)',
      async (title) => {
        const readAt = new Date('2026-12-20T10:00:00.000Z');
        prisma.journal.findFirst.mockResolvedValueOnce({
          tradeId: 'trade-1',
          editorState: null,
          updatedAt: readAt,
        });

        await service.updateByUser('journal-1', owner, {
          tradeId: 'trade-1',
          title,
          plainText: 'Changed note',
          editorState: '{}',
          tags: ['review'],
        });

        // Content writes only land on the note as it was read (SCRUM-85).
        expect(prisma.journal.update).toHaveBeenCalledWith({
          where: {
            id: 'journal-1',
            userId: owner,
            tradeId: 'trade-1',
            updatedAt: readAt,
          },
          data: {
            ...(title === undefined ? {} : { title }),
            plainText: 'Changed note',
            editorState: '{}',
            tags: ['review'],
            updatedAt: expect.any(Date) as unknown,
          },
          include: SAFE_AUTHOR_INCLUDE,
        });
        expect(prisma.trade.findFirst).not.toHaveBeenCalled();
        expect(prisma.trade.update).not.toHaveBeenCalled();
      },
    );

    it('rejects a trade ID that does not match the owned journal relationship', async () => {
      prisma.journal.findFirst.mockResolvedValueOnce({ tradeId: 'trade-1' });

      await expect(
        service.updateByUser('journal-1', owner, {
          tradeId: 'unrelated-trade',
          plainText: 'Changed note',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(prisma.journal.update).not.toHaveBeenCalled();
      expect(prisma.trade.update).not.toHaveBeenCalled();
    });

    it('does not use an unrelated trade ID when the URL journal is missing', async () => {
      prisma.journal.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.updateByUser('missing-journal', owner, { tradeId: 'trade-1' }),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(prisma.trade.findFirst).not.toHaveBeenCalled();
      expect(prisma.trade.update).not.toHaveBeenCalled();
    });

    it('keeps legacy content editable and tolerates metadata echoed by released clients', async () => {
      prisma.journal.findFirst.mockResolvedValueOnce(null);
      prisma.trade.findFirst.mockResolvedValueOnce({
        symbol: 'EURUSD',
        tags: ['plan'],
      });
      prisma.trade.update.mockResolvedValueOnce({
        id: 'trade-1',
        plainText: 'Changed note',
      });

      await expect(
        service.updateByUser('trade-1', owner, {
          tradeId: 'trade-1',
          title: '',
          symbol: 'EURUSD',
          tags: ['plan'],
          plainText: 'Changed note',
          editorState: '{}',
        }),
      ).resolves.toEqual({
        id: 'trade-1',
        tradeId: 'trade-1',
        plainText: 'Changed note',
      });

      const where = { id: 'trade-1', userId: owner, plainText: { not: null } };
      expect(prisma.trade.findFirst).toHaveBeenCalledWith({
        where,
        select: { symbol: true, tags: true },
      });
      expect(prisma.trade.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where,
          data: { plainText: 'Changed note', editorState: '{}' },
        }),
      );
      expect(prisma.journal.update).not.toHaveBeenCalled();
    });

    it.each([{ tags: ['breakout', 'reviewed'] }, { tags: [] }])(
      'updates only the owned trade tags to $tags when editing its note',
      async ({ tags }) => {
        prisma.journal.findFirst.mockResolvedValueOnce(null);
        prisma.trade.findFirst.mockResolvedValueOnce({
          symbol: 'EURUSD',
          tags: ['plan'],
        });
        prisma.trade.update.mockResolvedValueOnce({ id: 'trade-1', tags });

        await expect(
          service.updateByUser('trade-1', owner, {
            tradeId: 'trade-1',
            tags,
          }),
        ).resolves.toEqual({ id: 'trade-1', tradeId: 'trade-1', tags });

        expect(prisma.trade.update).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: 'trade-1', userId: owner, plainText: { not: null } },
            data: { tags },
          }),
        );
        expect(prisma.journal.update).not.toHaveBeenCalled();
      },
    );

    it.each([
      { title: 'Cannot be stored on trade' },
      { symbol: 'GBPUSD' },
      { isPinned: true },
      { isArchived: true },
    ])(
      'rejects unsupported legacy metadata %o without writing',
      async (dto) => {
        prisma.journal.findFirst.mockResolvedValueOnce(null);
        prisma.trade.findFirst.mockResolvedValueOnce({
          symbol: 'EURUSD',
          tags: ['plan'],
        });

        await expect(
          service.updateByUser('trade-1', owner, {
            tradeId: 'trade-1',
            ...dto,
          }),
        ).rejects.toBeInstanceOf(BadRequestException);

        expect(prisma.trade.update).not.toHaveBeenCalled();
      },
    );

    it.each(['a foreign trade', 'a trade without an existing note'])(
      'cannot write %s through the legacy note path',
      async () => {
        prisma.journal.findFirst.mockResolvedValueOnce(null);
        prisma.trade.findFirst.mockResolvedValueOnce(null);

        await expect(
          service.updateByUser('trade-1', owner, {
            tradeId: 'trade-1',
            plainText: 'Changed note',
          }),
        ).rejects.toBeInstanceOf(NotFoundException);

        expect(prisma.trade.findFirst).toHaveBeenCalledWith({
          where: {
            id: 'trade-1',
            userId: owner,
            plainText: { not: null },
          },
          select: { symbol: true, tags: true },
        });
        expect(prisma.trade.update).not.toHaveBeenCalled();
      },
    );
  });

  describe('create', () => {
    const baseDto = {
      userId: 'owner-1',
      symbol: 'EURUSD',
      title: 'Trading plan',
      tags: ['plan'],
      plainText: 'Wait for confirmation',
      editorState: '{}',
      isPinned: false,
      isArchived: false,
    } as CreateJournalDto;

    it('creates a journal without a trade ownership lookup when tradeId is omitted', async () => {
      const createdJournal = { id: 'journal-1', ...baseDto };
      journalCreate.mockResolvedValue(createdJournal);

      await expect(service.create(baseDto)).resolves.toBe(createdJournal);

      expect(tradeFindFirst).not.toHaveBeenCalled();
      expect(journalCreate).toHaveBeenCalledWith({
        data: {
          ...baseDto,
          tradeId: undefined,
        },
        include: SAFE_AUTHOR_INCLUDE,
      });
    });

    it('creates a journal linked to a trade owned by the journal user', async () => {
      const dto = { ...baseDto, tradeId: 'trade-1' };
      const createdJournal = { id: 'journal-1', ...dto };
      tradeFindFirst.mockResolvedValue({ id: 'trade-1' });
      journalCreate.mockResolvedValue(createdJournal);

      await expect(service.create(dto)).resolves.toBe(createdJournal);

      expect(tradeFindFirst).toHaveBeenCalledWith({
        where: { id: 'trade-1', userId: 'owner-1' },
        select: { id: true },
      });
      expect(journalCreate).toHaveBeenCalledTimes(1);
    });

    it.each(['a foreign', 'a nonexistent'])(
      'rejects %s trade without attempting journal creation',
      async () => {
        const dto = { ...baseDto, tradeId: 'unavailable-trade' };
        tradeFindFirst.mockResolvedValue(null);

        await expect(service.create(dto)).rejects.toEqual(
          new NotFoundException('Trade not found'),
        );

        expect(tradeFindFirst).toHaveBeenCalledWith({
          where: { id: 'unavailable-trade', userId: 'owner-1' },
          select: { id: true },
        });
        expect(journalCreate).not.toHaveBeenCalled();
      },
    );
  });
});
