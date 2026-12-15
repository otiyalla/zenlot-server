import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateJournalDto } from './dto/create-journal.dto';
import { UpdateJournalDto } from './dto/update-journal.dto';
import { SearchJournalDto } from './dto/search-journal.dto';
import { IJournal } from './interfaces/journal.interface';
import { Prisma } from '../../prisma/generated/prisma/client';
import { parseInclusiveDateRangeEnd } from '../utils/date-range.util';
//import { TradeService } from 'src/trade/trade.service';

const SAFE_JOURNAL_AUTHOR_SELECT = {
  id: true,
  fname: true,
  lname: true,
} satisfies Prisma.userSelect;

const SAFE_JOURNAL_AUTHOR_INCLUDE = {
  author: {
    select: SAFE_JOURNAL_AUTHOR_SELECT,
  },
} satisfies Prisma.journalInclude;

const SAFE_JOURNAL_AUTHOR_AND_TRADE_INCLUDE = {
  ...SAFE_JOURNAL_AUTHOR_INCLUDE,
  trade: true,
} satisfies Prisma.journalInclude;

@Injectable()
export class JournalService {
  constructor(private readonly prisma: PrismaService) {}

  async create(createJournalDto: CreateJournalDto) {
    if (createJournalDto.tradeId) {
      const trade = await this.prisma.trade.findFirst({
        where: {
          id: createJournalDto.tradeId,
          userId: createJournalDto.userId,
        },
        select: { id: true },
      });

      if (!trade) {
        throw new NotFoundException('Trade not found');
      }
    }

    const data = {
      userId: createJournalDto.userId,
      symbol: createJournalDto.symbol,
      title: createJournalDto.title,
      tags: createJournalDto.tags ?? [],
      tradeId: createJournalDto.tradeId,
      plainText: createJournalDto.plainText,
      editorState: createJournalDto.editorState,
      isPinned: createJournalDto.isPinned ?? false,
      isArchived: createJournalDto.isArchived ?? false,
    };
    const journals = this.prisma.journal.create({
      data,
      include: SAFE_JOURNAL_AUTHOR_INCLUDE,
    });
    return journals;
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async findAll(): Promise<IJournal[]> {
    return this.prisma.journal.findMany({
      include: SAFE_JOURNAL_AUTHOR_INCLUDE,
      orderBy: { createdAt: 'desc' },
    }) as unknown as IJournal[];
  }

  async findByUserId(userId: string): Promise<IJournal[]> {
    const tradeJournals = await this.prisma.trade.findMany({
      where: {
        userId,
        plainText: { not: null },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        userId: true,
        symbol: true,
        plainText: true,
        editorState: true,
        tags: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    const mappedTradeJournals: IJournal[] = tradeJournals.map((trade) => ({
      id: trade.id,
      tradeId: trade.id,
      userId: trade.userId,
      symbol: trade.symbol,
      plainText: trade.plainText ?? undefined,
      editorState: trade.editorState ?? undefined,
      tags: trade.tags,
      createdAt: trade.createdAt,
      updatedAt: trade.updatedAt,
    }));

    const journals = (await this.prisma.journal.findMany({
      where: { userId },
      include: SAFE_JOURNAL_AUTHOR_AND_TRADE_INCLUDE,
      orderBy: { createdAt: 'desc' },
    })) as unknown as IJournal[];

    return [...journals, ...mappedTradeJournals].sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    );
  }

  async findOne(id: string) {
    const entry = await this.prisma.journal.findUnique({
      where: { id },
      include: SAFE_JOURNAL_AUTHOR_INCLUDE,
    });
    if (!entry) throw new NotFoundException('Journal not found');
    return entry;
  }

  async findOneByUser(id: string, userId: string) {
    const entry = await this.prisma.journal.findFirst({
      where: { id, userId },
      include: SAFE_JOURNAL_AUTHOR_INCLUDE,
    });
    if (!entry) throw new NotFoundException('Journal not found');
    return entry;
  }

  async search(searchDto: SearchJournalDto): Promise<IJournal[]> {
    const where: Prisma.journalWhereInput = {};
    const tradeWhere: Prisma.tradeWhereInput = {
      plainText: { not: null },
    };

    // User filter
    if (searchDto.userId !== undefined) {
      where.userId = searchDto.userId;
      tradeWhere.userId = searchDto.userId;
    }

    // Symbol filter
    if (searchDto.symbol) {
      where.symbol = searchDto.symbol;
      tradeWhere.symbol = searchDto.symbol;
    }

    // Tags filter - array contains
    if (searchDto.tags && searchDto.tags.length > 0) {
      where.tags = {
        hasSome: searchDto.tags,
      };
      tradeWhere.tags = {
        hasSome: searchDto.tags,
      };
    }

    // Date range filter
    if (searchDto.start || searchDto.end) {
      where.createdAt = {};
      tradeWhere.createdAt = {};
      if (searchDto.start) {
        where.createdAt.gte = new Date(searchDto.start);
        tradeWhere.createdAt.gte = new Date(searchDto.start);
      }
      if (searchDto.end) {
        const endDate = parseInclusiveDateRangeEnd(searchDto.end);
        where.createdAt.lte = endDate;
        tradeWhere.createdAt.lte = endDate;
      }
    }

    // Pinned filter
    if (searchDto.isPinned !== undefined) {
      where.isPinned = searchDto.isPinned;
    }

    // Archived filter
    if (searchDto.isArchived !== undefined) {
      where.isArchived = searchDto.isArchived;
    }

    // Text search in plainText, title, tags, or symbol
    if (searchDto.query) {
      const query = searchDto.query.toLowerCase();
      where.OR = [
        { plainText: { contains: query, mode: 'insensitive' } },
        { symbol: { contains: query, mode: 'insensitive' } },
        { title: { contains: query, mode: 'insensitive' } },
        { tags: { hasSome: [query] } },
      ];
      tradeWhere.OR = [
        { plainText: { contains: query, mode: 'insensitive' } },
        { symbol: { contains: query, mode: 'insensitive' } },
        { tags: { hasSome: [query] } },
      ];
    }

    const journals = (await this.prisma.journal.findMany({
      where,
      include: SAFE_JOURNAL_AUTHOR_INCLUDE,
      orderBy: { createdAt: 'desc' },
    })) as unknown as IJournal[];

    const shouldIncludeTradeJournals =
      searchDto.isPinned === undefined && searchDto.isArchived === undefined;

    if (!shouldIncludeTradeJournals) {
      return journals;
    }

    const tradeJournals = await this.prisma.trade.findMany({
      where: tradeWhere,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        userId: true,
        symbol: true,
        plainText: true,
        editorState: true,
        tags: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    const mappedTradeJournals: IJournal[] = tradeJournals.map((trade) => ({
      id: trade.id,
      tradeId: trade.id,
      userId: trade.userId,
      symbol: trade.symbol,
      plainText: trade.plainText ?? undefined,
      editorState: trade.editorState ?? undefined,
      tags: trade.tags,
      createdAt: trade.createdAt,
      updatedAt: trade.updatedAt,
    }));

    return [...journals, ...mappedTradeJournals].sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    );
  }

  async updateByUser(id: string, userId: string, dto: UpdateJournalDto) {
    try {
      // Resolve the URL identity first. tradeId identifies a relationship,
      // not the record to mutate or a replacement relationship to write.
      const journal = await this.prisma.journal.findFirst({
        where: { id, userId },
        select: { tradeId: true },
      });
      if (journal) {
        if (dto.tradeId !== undefined && dto.tradeId !== journal.tradeId) {
          throw new BadRequestException('Trade does not match the journal');
        }
        const data: Prisma.journalUpdateInput = {};
        if (dto.symbol !== undefined) data.symbol = dto.symbol;
        if (dto.title !== undefined) data.title = dto.title;
        if (dto.tags !== undefined) data.tags = dto.tags;
        if (dto.plainText !== undefined) data.plainText = dto.plainText;
        if (dto.editorState !== undefined) data.editorState = dto.editorState;
        if (dto.isPinned !== undefined) data.isPinned = dto.isPinned;
        if (dto.isArchived !== undefined) data.isArchived = dto.isArchived;

        return await this.prisma.journal.update({
          where: { id, userId, tradeId: journal.tradeId },
          data,
          include: SAFE_JOURNAL_AUTHOR_INCLUDE,
        });
      }

      // Legacy notes emitted by the list/search API have id === tradeId and
      // only exist for owned trades that already have note content.
      if (dto.tradeId !== id) {
        throw new NotFoundException('Journal not found');
      }
      const where = { id, userId, plainText: { not: null } };
      const trade = await this.prisma.trade.findFirst({
        where,
        select: { symbol: true, tags: true },
      });
      if (!trade) throw new NotFoundException('Journal not found');
      if (
        Boolean(dto.title?.trim()) ||
        dto.isPinned !== undefined ||
        dto.isArchived !== undefined ||
        (dto.symbol !== undefined && dto.symbol !== trade.symbol) ||
        (dto.tags !== undefined && !Array.isArray(dto.tags))
      ) {
        throw new BadRequestException(
          'Only note content and tags can be edited on legacy trade notes',
        );
      }

      const data: Prisma.tradeUpdateInput = {};
      if (
        dto.tags !== undefined &&
        (dto.tags.length !== trade.tags.length ||
          dto.tags.some((tag, index) => tag !== trade.tags[index]))
      ) {
        data.tags = dto.tags;
      }
      if (dto.plainText !== undefined) data.plainText = dto.plainText;
      if (dto.editorState !== undefined) data.editorState = dto.editorState;
      const note = await this.prisma.trade.update({
        where,
        data,
        select: {
          id: true,
          userId: true,
          symbol: true,
          tags: true,
          plainText: true,
          editorState: true,
          createdAt: true,
          updatedAt: true,
        },
      });
      return { ...note, tradeId: note.id };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2025'
      ) {
        throw new NotFoundException('Journal not found');
      }
      throw error;
    }
  }

  remove(id: string) {
    return this.prisma.journal.delete({ where: { id } });
  }

  async removeByUser(id: string, userId: string) {
    const { count } = await this.prisma.journal.deleteMany({
      where: { id, userId },
    });
    if (count === 0) {
      throw new NotFoundException('Journal not found');
    }
    return { deleted: true };
  }
}
