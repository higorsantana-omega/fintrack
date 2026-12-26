import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma.service';

// The hash never leaves the database through these selects.
const accessKeySelect = { id: true, name: true, createdAt: true } as const;

@Injectable()
export class AccessKeysRepository {
  constructor(private readonly prismaService: PrismaService) {}

  create(userId: string, data: { name: string; keyHash: string }) {
    return this.prismaService.accessKey.create({
      data: { userId, ...data },
      select: accessKeySelect,
    });
  }

  findManyByUserId(userId: string) {
    return this.prismaService.accessKey.findMany({
      where: { userId },
      select: accessKeySelect,
      orderBy: { createdAt: 'desc' },
    });
  }

  findOwnerByKeyHash(keyHash: string) {
    return this.prismaService.accessKey.findUnique({
      where: { keyHash },
      select: { userId: true },
    });
  }

  /** Scoped to the owner; returns how many rows were removed. */
  async delete(userId: string, accessKeyId: string) {
    const { count } = await this.prismaService.accessKey.deleteMany({
      where: { userId, id: accessKeyId },
    });

    return count;
  }
}
