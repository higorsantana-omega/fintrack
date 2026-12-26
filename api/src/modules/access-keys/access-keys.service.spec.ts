import { NotFoundException, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { createHash } from 'crypto';
import { AccessKeysRepository } from 'src/database/repositories/access-keys.repositories';
import { PrismaService } from 'src/database/prisma.service';
import { AccessKeysService } from './access-keys.service';
import { CreateAccessKeyDto } from './dto/create-access-key.dto';

type Row = {
  id: string;
  userId: string;
  name: string;
  keyHash: string;
  createdAt: Date;
};

// In-memory stand-in for the Prisma accessKey delegate, honouring the
// equality `where`, `select` and single-field `orderBy` the repository uses.
function fakePrisma(rows: Row[]) {
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([field, value]) => row[field] === value);
  const pick = (row: Row, select?: Record<string, boolean>) =>
    select
      ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]]))
      : { ...row };

  return {
    accessKey: {
      create: async ({ data, select }) => {
        const row = {
          id: `key-${rows.length + 1}`,
          createdAt: new Date(Date.UTC(2026, 0, rows.length + 1)),
          ...data,
        };
        rows.push(row);
        return pick(row, select);
      },
      findMany: async ({ where, select, orderBy }) => {
        const [[field, direction]] = Object.entries(orderBy ?? { id: 'asc' });
        const sign = direction === 'desc' ? -1 : 1;
        return rows
          .filter((row) => matches(row, where))
          .sort((a, b) => (a[field] > b[field] ? sign : -sign))
          .map((row) => pick(row, select));
      },
      deleteMany: async ({ where }) => {
        const hits = rows.filter((row) => matches(row, where));
        hits.forEach((row) => rows.splice(rows.indexOf(row), 1));
        return { count: hits.length };
      },
    },
  };
}

describe('AccessKeysService', () => {
  let service: AccessKeysService;
  let rows: Row[];

  beforeEach(async () => {
    rows = [];

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AccessKeysService,
        AccessKeysRepository,
        { provide: PrismaService, useValue: fakePrisma(rows) },
      ],
    }).compile();

    service = module.get<AccessKeysService>(AccessKeysService);
  });

  it('returns the key once and stores only its SHA-256', async () => {
    const created = await service.create('ana', { name: 'Celular' });

    expect(created).toEqual({
      id: 'key-1',
      name: 'Celular',
      createdAt: new Date(Date.UTC(2026, 0, 1)),
      key: expect.stringMatching(/^fintrack_[0-9a-f]{64}$/),
    });
    expect(rows).toEqual([
      {
        id: 'key-1',
        userId: 'ana',
        name: 'Celular',
        createdAt: new Date(Date.UTC(2026, 0, 1)),
        keyHash: createHash('sha256').update(created.key).digest('hex'),
      },
    ]);
  });

  it('accepts two keys with the same name, each with its own secret', async () => {
    const first = await service.create('ana', { name: 'Celular' });
    const second = await service.create('ana', { name: 'Celular' });

    expect(rows).toHaveLength(2);
    expect(second.key).not.toBe(first.key);
  });

  it("lists only the person's keys, newest first, without key or hash", async () => {
    await service.create('ana', { name: 'Celular' });
    await service.create('bia', { name: 'Trabalho' });
    await service.create('ana', { name: 'Notebook' });

    await expect(service.findAllByUserId('ana')).resolves.toStrictEqual([
      { id: 'key-3', name: 'Notebook', createdAt: expect.any(Date) },
      { id: 'key-1', name: 'Celular', createdAt: expect.any(Date) },
    ]);
  });

  it('revokes a key of the person', async () => {
    await service.create('ana', { name: 'Celular' });

    await service.remove('ana', 'key-1');

    expect(rows).toEqual([]);
  });

  it("answers 404 for someone else's key and deletes nothing", async () => {
    await service.create('ana', { name: 'Celular' });

    await expect(service.remove('bia', 'key-1')).rejects.toThrow(
      NotFoundException,
    );
    expect(rows).toHaveLength(1);
  });

  it.each(['', '   ', undefined])('refuses %p as a name', async (name) => {
    const pipe = new ValidationPipe({ whitelist: true });

    await expect(
      pipe.transform({ name }, { type: 'body', metatype: CreateAccessKeyDto }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
