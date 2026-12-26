import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { AccessKeysRepository } from 'src/database/repositories/access-keys.repositories';
import { hashAccessKey } from '../access-keys/access-keys.service';

// Clients send the key as "Bearer <key>", "Bearer<key>" or alone.
const KEY_HEADER = /^(?:Bearer\s*)?(fintrack_[0-9a-f]{64})$/i;

@Injectable()
export class McpKeyGuard implements CanActivate {
  constructor(private readonly accessKeysRepository: AccessKeysRepository) {}

  async canActivate(context: ExecutionContext) {
    const http = context.switchToHttp();
    const request = http.getRequest();

    const [, key] = KEY_HEADER.exec(request.headers.authorization) ?? [];
    const owner =
      key &&
      (await this.accessKeysRepository.findOwnerByKeyHash(hashAccessKey(key)));

    // Prisma ignores an undefined filter: without an owner, queries would return everyone's data.
    if (!owner?.userId) {
      // No resource_metadata: it would send Claude looking for an OAuth login.
      http
        .getResponse()
        .setHeader('WWW-Authenticate', 'Bearer error="invalid_token"');
      throw new UnauthorizedException();
    }

    request.userId = owner.userId;

    return true;
  }
}
