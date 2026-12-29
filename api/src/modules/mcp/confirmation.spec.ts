import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { env } from 'src/config/env';
import { AuthGuard } from '../auth/auth.guard';
import { askConfirmation } from './confirmation';

jest.mock('src/config/env', () => ({ env: { jwtSecret: 'test-secret' } }));

const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-12-26T15:00:00.000Z');

describe('askConfirmation', () => {
  const request = {
    userId: 'user-1',
    action: { tool: 'delete_record', type: 'account', id: 'account-1' },
    preview: { account: 'Itaú', transactions: 400 },
  };
  const ask = (code?: unknown, changes: object = {}, now = NOW) =>
    askConfirmation({ ...request, ...changes, code }, now);
  const code = ask().confirmation_code;

  it.each([[undefined], [null], [''], ['sim'], [true], [{}], ['1.2'], ['á.é']])(
    'returns the preview for %p',
    (value) => {
      expect(ask(value)).toEqual({
        status: 'needs_confirmation',
        message:
          'Nada foi feito. Esta ação espera a confirmação da pessoa que usa o fintrack.',
        preview: { account: 'Itaú', transactions: 400 },
        confirmation_code: code,
      });
    },
  );

  it('goes ahead with the code of the same preview', () => {
    expect(ask(code)).toBeUndefined();
  });

  it.each([
    ['another person', { userId: 'user-2' }],
    ['another record', { action: { ...request.action, id: 'account-2' } }],
    ['another tool', { action: { ...request.action, tool: 'archive_card' } }],
    [
      'a preview that changed',
      { preview: { account: 'Itaú', transactions: 401 } },
    ],
  ])('returns a new preview for %s', (_case, changes) => {
    const reply = ask(code, changes);

    expect(reply).toMatchObject({
      status: 'needs_confirmation',
      preview: { ...request.preview, ...(changes as any).preview },
    });
    expect(reply.confirmation_code).not.toBe(code);
    expect(ask(reply.confirmation_code, changes)).toBeUndefined();
  });

  it('does not compile when the action leaves out the tool', () => {
    const reply = askConfirmation({
      ...request,
      // @ts-expect-error: the code of one tool would run another with the same preview
      action: { id: 'account-1' },
      code: undefined,
    });

    expect(reply.status).toBe('needs_confirmation');
  });

  it('accepts the code for 1 hour', () => {
    const at = (elapsed: number) => new Date(NOW.getTime() + elapsed);

    expect(ask(code, {}, at(HOUR - 1))).toBeUndefined();
    expect(ask(code, {}, at(HOUR))).toMatchObject({
      status: 'needs_confirmation',
    });
  });

  it('refuses a code whose expiry was moved', () => {
    const [expiresAt, signature] = String(code).split('.');

    expect(ask(`${Number(expiresAt) + HOUR}.${signature}`)).toMatchObject({
      status: 'needs_confirmation',
    });
  });

  it('is not accepted as a site login', async () => {
    const jwtService = new JwtService({ secret: env.jwtSecret });
    const guard = new AuthGuard(jwtService, new Reflector());
    const enter = (token: unknown) =>
      guard.canActivate({
        getClass: () => AuthGuard,
        getHandler: () => enter,
        switchToHttp: () => ({
          getRequest: () => ({ headers: { authorization: `Bearer ${token}` } }),
        }),
      } as unknown as ExecutionContext);

    await expect(enter(code)).rejects.toThrow(UnauthorizedException);
    await expect(enter(jwtService.sign({ sub: 'user-1' }))).resolves.toBe(true);
  });
});
