import { INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AccessKeysRepository } from 'src/database/repositories/access-keys.repositories';
import { UsersService } from '../users/users.service';
import { McpController } from './mcp.controller';
import { McpService } from './mcp.service';
import { ProfileTools } from './tools/profile.tools';

jest.mock('src/config/env', () => ({ env: { jwtSecret: 'test-secret' } }));

describe('McpController', () => {
  const findOwnerByKeyHash = jest.fn();
  const getUserById = jest.fn();
  let app: INestApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [McpController],
      providers: [
        McpService,
        ProfileTools,
        { provide: UsersService, useValue: { getUserById } },
        { provide: AccessKeysRepository, useValue: { findOwnerByKeyHash } },
      ],
    })
      // The other groups of tools: these tests only call get_profile.
      .useMocker(() => ({ tools: [] }))
      .compile();

    app = module.createNestApplication();
    await app.init();
  });

  afterAll(() => app.close());

  const getProfile = () =>
    request(app.getHttpServer())
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer fintrack_${'a'.repeat(64)}`)
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_profile', arguments: {} },
      });

  it.each([[null], [{}], [{ userId: undefined }], [{ userId: null }]])(
    'refuses a key whose lookup returns %p',
    async (record) => {
      findOwnerByKeyHash.mockResolvedValue(record);

      await getProfile()
        .expect(401)
        .expect('WWW-Authenticate', 'Bearer error="invalid_token"');
      expect(getUserById).not.toHaveBeenCalled();
    },
  );

  it('logs an internal error and answers a generic text', async () => {
    const error = new Error('Invalid `prisma.user.findUnique()` invocation');
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    findOwnerByKeyHash.mockResolvedValue({ userId: 'user-1' });
    getUserById.mockRejectedValue(error);

    const { text } = await getProfile().expect(200);

    expect(text).toContain(
      'Não sei se foi gravado. Consulte antes de repetir.',
    );
    expect(text).toContain('"isError":true');
    expect(text).not.toContain('prisma');
    expect(log).toHaveBeenCalledWith(expect.any(String), error.stack);
  });
});
