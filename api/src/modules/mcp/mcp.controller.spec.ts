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

  describe('what the log gets from the SDK', () => {
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    beforeEach(() => {
      findOwnerByKeyHash.mockResolvedValue({ userId: 'user-1' });
      getUserById.mockResolvedValue({ name: 'Ana' });
      log.mockClear();
      warn.mockClear();
    });

    it('has why the server of the request was not created', async () => {
      const cause = new Error('Tool get_profile is already registered');
      jest
        .spyOn(app.get(McpService), 'createServer')
        .mockImplementationOnce(() => {
          throw cause;
        });

      const { text } = await getProfile().expect(500);

      expect(text).not.toContain(cause.message);
      expect(log.mock.calls).toEqual([[expect.any(String), cause.stack]]);
    });

    it('has why the request could not be read, without a key put in the address', async () => {
      await getProfile()
        .query({ key: 'fintrack_secret' })
        .set('Host', 'not a host')
        .expect(500);

      expect(log.mock.calls).toEqual([
        [expect.any(String), expect.stringContaining('not a host')],
      ]);
      expect(JSON.stringify(log.mock.calls)).not.toContain('fintrack_secret');
    });

    it('has nothing of a request that works or that the SDK refuses', async () => {
      await getProfile().expect(200);
      // The body has no version: the 2026 protocol refuses the mismatch.
      await getProfile().set('MCP-Protocol-Version', '2026-07-28').expect(400);

      expect(log).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
