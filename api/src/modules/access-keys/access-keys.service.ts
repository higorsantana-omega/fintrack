import { Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { AccessKeysRepository } from 'src/database/repositories/access-keys.repositories';
import { CreateAccessKeyDto } from './dto/create-access-key.dto';

// A fast hash is enough: the key is 256 random bits, and it is looked up by value.
export function hashAccessKey(key: string) {
  return createHash('sha256').update(key).digest('hex');
}

@Injectable()
export class AccessKeysService {
  constructor(private readonly accessKeysRepository: AccessKeysRepository) {}

  /** The only place the full key exists: it cannot be read back later. */
  async create(userId: string, { name }: CreateAccessKeyDto) {
    const key = `fintrack_${randomBytes(32).toString('hex')}`;
    const accessKey = await this.accessKeysRepository.create(userId, {
      name,
      keyHash: hashAccessKey(key),
    });

    return { ...accessKey, key };
  }

  findAllByUserId(userId: string) {
    return this.accessKeysRepository.findManyByUserId(userId);
  }

  async remove(userId: string, accessKeyId: string) {
    const count = await this.accessKeysRepository.delete(userId, accessKeyId);

    if (count === 0) throw new NotFoundException('Access key not found.');
  }
}
