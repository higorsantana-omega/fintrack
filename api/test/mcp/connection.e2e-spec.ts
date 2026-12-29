import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import {
  callTool,
  createUser,
  postMcp,
  readResult,
  startApp,
  stopApp,
} from './harness';

const CHALLENGE = 'Bearer error="invalid_token"';

describe('MCP connection', () => {
  let app: INestApplication;
  let ana: Awaited<ReturnType<typeof createUser>>;

  beforeAll(async () => {
    app = await startApp();
    ana = await createUser(app, 'Ana');
  });

  afterAll(() => stopApp(app));

  it('answers the 2025 protocol: initialize and the list of tools', async () => {
    const initialize = await postMcp(app, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    })
      .auth(ana.key, { type: 'bearer' })
      .expect(200);

    expect(readResult(initialize)).toMatchObject({
      protocolVersion: '2025-11-25',
      serverInfo: { name: 'fintrack' },
      capabilities: { tools: { listChanged: false } },
    });

    const list = await postMcp(app, 'tools/list')
      .auth(ana.key, { type: 'bearer' })
      .expect(200);

    expect(readResult(list).tools).toContainEqual(
      expect.objectContaining({
        name: 'get_profile',
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      }),
    );
  });

  it('answers the 2026 protocol at the same address', async () => {
    const { body } = await postMcp(app, 'server/discover', {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    })
      .set('MCP-Protocol-Version', '2026-07-28')
      .set('Mcp-Method', 'server/discover')
      .auth(ana.key, { type: 'bearer' })
      .expect(200);

    expect(body.result.supportedVersions).toContain('2026-07-28');
  });

  it.each([
    ['Bearer <key>', (key: string) => `Bearer ${key}`],
    ['Bearer<key>', (key: string) => `Bearer${key}`],
    ['<key>', (key: string) => key],
  ])('accepts the header as %s', async (_form, header) => {
    await postMcp(app, 'tools/list')
      .set('Authorization', header(ana.key))
      .expect(200);
  });

  it('refuses the next call after the key is revoked', async () => {
    const bia = await createUser(app, 'Bia');
    await expect(callTool(app, bia.key, 'get_profile')).resolves.toMatchObject({
      status: 'done',
    });

    await request(app.getHttpServer())
      .delete(`/access-keys/${bia.keyId}`)
      .auth(bia.accessToken, { type: 'bearer' })
      .expect(204);

    await postMcp(app, 'tools/call', { name: 'get_profile', arguments: {} })
      .auth(bia.key, { type: 'bearer' })
      .expect(401)
      .expect('WWW-Authenticate', CHALLENGE);
  });

  it('refuses a call without a key, with an unknown key or with a site login', async () => {
    await postMcp(app, 'tools/list')
      .expect(401)
      .expect('WWW-Authenticate', CHALLENGE);
    await postMcp(app, 'tools/list')
      .auth(`fintrack_${'0'.repeat(64)}`, { type: 'bearer' })
      .expect(401);
    await postMcp(app, 'tools/list')
      .auth(ana.accessToken, { type: 'bearer' })
      .expect(401);
  });

  it('ignores a key sent in the address', async () => {
    await postMcp(app, 'tools/list')
      .query({ key: ana.key, access_token: ana.key, authorization: ana.key })
      .expect(401);
  });

  it.each(['/transactions?month=11&year=2026', '/access-keys'])(
    'does not let the key into GET %s',
    async (path) => {
      const http = request(app.getHttpServer());
      await http
        .get(path)
        .auth(ana.accessToken, { type: 'bearer' })
        .expect(200);
      await http.get(path).auth(ana.key, { type: 'bearer' }).expect(401);
    },
  );

  it('answers 405 to GET and DELETE', async () => {
    const http = request(app.getHttpServer());
    await http.get('/mcp').auth(ana.key, { type: 'bearer' }).expect(405);
    await http.delete('/mcp').auth(ana.key, { type: 'bearer' }).expect(405);
  });

  it('get_profile returns name, e-mail and step of the owner of the key, and nothing else', async () => {
    const caio = await createUser(app, 'Caio');

    await expect(callTool(app, ana.key, 'get_profile')).resolves.toEqual({
      status: 'done',
      name: 'Ana',
      email: ana.email,
      onboarding_step: 'ACCOUNTS',
    });
    await expect(callTool(app, caio.key, 'get_profile')).resolves.toEqual({
      status: 'done',
      name: 'Caio',
      email: caio.email,
      onboarding_step: 'ACCOUNTS',
    });
  });

  it('refuses an unknown field by its name', async () => {
    const response = await postMcp(app, 'tools/call', {
      name: 'get_profile',
      arguments: { apelido: 'Aninha' },
    })
      .auth(ana.key, { type: 'bearer' })
      .expect(200);

    const { isError, content } = readResult(response);
    expect(isError).toBe(true);
    expect(JSON.parse(content[0].text)).toEqual({
      status: 'refused',
      message: 'Nada foi feito. Campos que não existem: apelido.',
    });
  });
});
