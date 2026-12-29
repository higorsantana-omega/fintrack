import {
  ConflictException,
  HttpStatus,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { prepareTool, Tool, ToolReply } from './tool';

const saveLimit = (run: Tool['run'], readOnlyHint = false) =>
  prepareTool({
    name: 'save_limit',
    title: 'Salvar limite',
    description: 'Salva um limite.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'edit'] },
        value: { type: 'number', description: 'Valor em reais.' },
        category: { type: ['string', 'null'] },
        confirmation_code: { type: 'string' },
      },
      required: ['action', 'value'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint, destructiveHint: false },
    run,
  });

async function call(run: Tool['run'], input: Record<string, unknown>) {
  const { isError, content } = await saveLimit(run).call('user-1', input);
  return { isError, reply: JSON.parse(content[0].text) };
}

describe('prepareTool', () => {
  const run = jest.fn();

  beforeEach(() => run.mockReset().mockResolvedValue({ status: 'done' }));

  it('hands the owner and the arguments to the tool', async () => {
    const input = { action: 'create', value: 45.9, category: null };

    await expect(call(run, input)).resolves.toEqual({
      isError: false,
      reply: { status: 'done' },
    });
    expect(run).toHaveBeenCalledWith('user-1', input);
  });

  it('names every wrong field in one refusal, without running the tool', async () => {
    const { isError, reply } = await call(run, {
      valor: 45,
      conta: 'nubank',
      category: 7,
    });

    expect(isError).toBe(true);
    expect(reply).toEqual({
      status: 'refused',
      message:
        'Nada foi feito. Campos que não existem: valor, conta. Campos que faltam: action, value. Campos com valor inválido: category.',
      expected: { category: { type: ['string', 'null'] } },
    });
    expect(run).not.toHaveBeenCalled();
  });

  it('says what a malformed field accepts', async () => {
    const { reply } = await call(run, { action: 'criar', value: '45' });

    expect(reply.expected).toEqual({
      action: { type: 'string', enum: ['create', 'edit'] },
      value: { type: 'number', description: 'Valor em reais.' },
    });
  });

  it.each([['sim'], [''], [true], [null], [{ code: 1 }]])(
    'lets %p reach the tool as a confirmation code',
    async (confirmation_code) => {
      const input = { action: 'edit', value: 1, confirmation_code };

      const { reply } = await call(run, input);

      expect(reply).toEqual({ status: 'done' });
      expect(run).toHaveBeenCalledWith('user-1', input);
    },
  );

  it('still refuses the other fields when the confirmation code is not a text', async () => {
    const { reply } = await call(run, {
      action: 'edit',
      confirmation_code: true,
    });

    expect(reply.message).toBe('Nada foi feito. Campos que faltam: value.');
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ['done', false],
    ['needs_choice', false],
    ['needs_confirmation', false],
    ['refused', true],
  ])('answers %s with isError %p', async (status, isError) => {
    run.mockResolvedValue({ status });

    await expect(
      call(run, { action: 'create', value: 1 }),
    ).resolves.toMatchObject({ isError, reply: { status } });
  });

  it('turns an API refusal into a refusal with the data it carries', async () => {
    run.mockRejectedValue(
      new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        error: 'Conflict',
        message: 'A card that still owes money cannot be archived.',
        owed: 120.5,
      }),
    );

    await expect(call(run, { action: 'create', value: 1 })).resolves.toEqual({
      isError: true,
      reply: {
        status: 'refused',
        message: 'A card that still owes money cannot be archived.',
        owed: 120.5,
      },
    });
  });

  it('treats a server error of a service as an internal error, not as a refusal', async () => {
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    run.mockRejectedValue(
      new InternalServerErrorException('Debt category not found.'),
    );

    const { isError, reply } = await call(run, { action: 'create', value: 1 });

    expect(isError).toBe(true);
    expect(reply).toEqual({
      message:
        'Erro interno do fintrack. Não sei se foi gravado. Consulte antes de repetir.',
    });
    expect(log).toHaveBeenCalled();
  });

  describe('calls sent at the same moment', () => {
    /** A tool that only answers, or fails, when the test says so. */
    const hold = () => {
      let finish: (reply: ToolReply) => void;
      let fail: (error: Error) => void;
      const end = new Promise<ToolReply>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });

      return { run: jest.fn(() => end), finish, fail };
    };
    // Each call prepares a tool of its own: the turn is of the person, not of the tool.
    const send = ({ run }: { run: Tool['run'] }, userId = 'user-1') =>
      saveLimit(run).call(userId, { action: 'create', value: 1 });
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    it('writes for one person in the order the calls came, one at a time', async () => {
      const [first, second, third] = [hold(), hold(), hold()];

      send(first);
      send(second);
      await settle();
      expect(first.run).toHaveBeenCalledTimes(1);
      expect(second.run).not.toHaveBeenCalled();

      first.finish({ status: 'done' });
      await settle();
      expect(second.run).toHaveBeenCalledTimes(1);

      // The end of the first call does not open the way to the third.
      const last = send(third);
      await settle();
      expect(third.run).not.toHaveBeenCalled();

      second.finish({ status: 'done' });
      third.finish({ status: 'refused' });
      expect((await last).isError).toBe(true);
    });

    it('goes on to the next write after one that failed', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const [first, second] = [hold(), hold()];
      const replies = [send(first), send(second)];

      first.fail(new Error('The database is down.'));
      second.finish({ status: 'done' });

      const [failed, done] = await Promise.all(replies);
      expect(failed.isError).toBe(true);
      expect(JSON.parse(done.content[0].text)).toEqual({ status: 'done' });
    });

    it('does not make anyone wait for the write of another person', async () => {
      const [first, second] = [hold(), hold()];
      const waiting = send(first);

      second.finish({ status: 'done' });
      await expect(send(second, 'user-2')).resolves.toMatchObject({
        isError: false,
      });

      first.finish({ status: 'done' });
      await waiting;
    });

    it('reads, and refuses wrong fields, without waiting for a write', async () => {
      const write = hold();
      const waiting = send(write);

      await expect(
        saveLimit(run, true).call('user-1', { action: 'create', value: 1 }),
      ).resolves.toMatchObject({ isError: false });
      await expect(
        saveLimit(run).call('user-1', { action: 'create' }),
      ).resolves.toMatchObject({ isError: true });

      write.finish({ status: 'done' });
      await waiting;
    });
  });
});
