import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import * as request from 'supertest';
import { AppModule } from 'src/app.module';
import { PrismaService } from 'src/database/prisma.service';

/** The real application, on a free port, set up as in `main.ts`. */
export async function startApp() {
  const module = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  const app = module.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true }));
  await app.listen(0);

  return app;
}

export async function stopApp(app: INestApplication) {
  await app.get(PrismaService).$disconnect();
  await app.close();
}

/** Signs up a new person and creates an access key, both through the API. */
export async function createUser(app: INestApplication, name = 'Ana') {
  const http = request(app.getHttpServer());
  const email = `${randomUUID()}@example.com`;

  const { body: login } = await http
    .post('/auth/signup')
    .send({ name, email, password: '12345678' })
    .expect(201);
  const { body: accessKey } = await http
    .post('/access-keys')
    .auth(login.accessToken, { type: 'bearer' })
    .send({ name: 'Claude' })
    .expect(201);

  return {
    name,
    email,
    accessToken: login.accessToken as string,
    keyId: accessKey.id as string,
    key: accessKey.key as string,
  };
}

/** One MCP message, still without a key: chain `.auth` or `.set`. */
export function postMcp(
  app: INestApplication,
  method: string,
  params: object = {},
) {
  return request(app.getHttpServer())
    .post('/mcp')
    .set('Accept', 'application/json, text/event-stream')
    .send({ jsonrpc: '2.0', id: 1, method, params });
}

// The 2025 protocol answers each message as a single server-sent event.
export function readResult({ text }: { text: string }) {
  return JSON.parse(text.slice(text.indexOf('data: ') + 'data: '.length))
    .result;
}

/** Calls a tool by name and returns the JSON object it answered. */
export async function callTool(
  app: INestApplication,
  key: string,
  name: string,
  input: object = {},
) {
  const response = await postMcp(app, 'tools/call', { name, arguments: input })
    .auth(key, { type: 'bearer' })
    .expect(200);

  return JSON.parse(readResult(response).content[0].text);
}
