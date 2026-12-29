import { BadRequestException } from '@nestjs/common';
import {
  EXPENSE_CATEGORY_NAMES,
  amountField,
  isEdit,
  takePage,
} from './fields';
import { prepareTool } from './tool';

describe('isEdit', () => {
  it('tells an edit from a new record', () => {
    expect(isEdit({ action: 'create', name: 'Mercado' })).toBe(false);
    expect(
      isEdit({ action: 'edit', record_to_edit: 'Nubank', name: 'Inter' }),
    ).toBe(true);
  });

  it.each([
    [{ action: 'create', record_to_edit: 'Nubank', name: 'Inter' }],
    [{ action: 'edit', name: 'Inter' }],
    [{ action: 'edit', record_to_edit: ' ', name: 'Inter' }],
    [{ action: 'edit', record_to_edit: 'Nubank' }],
  ])('refuses %p', (input) => {
    expect(() => isEdit(input)).toThrow(BadRequestException);
  });
});

describe('takePage', () => {
  const items = Array.from({ length: 120 }, (_, index) => index);

  it('stops at 50 and says how many there are and where to go on', () => {
    expect(takePage(items, {})).toEqual({
      total_items: 120,
      items: items.slice(0, 50),
      next_offset: 50,
    });
  });

  it('gives no next page on the last one', () => {
    expect(takePage(items, { limit: 20, offset: 100 })).toEqual({
      total_items: 120,
      items: items.slice(100),
    });
  });
});

describe('EXPENSE_CATEGORY_NAMES', () => {
  it('gives each group with its subcategories, in Portuguese', () => {
    expect(EXPENSE_CATEGORY_NAMES).toContain(
      'Alimentação: Delivery, Supermercado, Restaurantes;',
    );
    expect(EXPENSE_CATEGORY_NAMES).not.toContain('Dívidas');
  });
});

describe('amountField', () => {
  const { call } = prepareTool({
    name: 'save',
    title: 'Salvar',
    description: 'Salva.',
    inputSchema: {
      type: 'object',
      properties: { value: amountField('Valor em reais.') },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async () => ({ status: 'done' }),
  });
  const save = async (value: number) =>
    JSON.parse((await call('user-1', { value })).content[0].text);

  // 0.07, 1.15 and 8.29 have no exact binary form.
  it.each([[45], [45.9], [0.07], [1.15], [8.29], [1234567.89]])(
    'takes %p',
    async (value) => {
      await expect(save(value)).resolves.toEqual({ status: 'done' });
    },
  );

  it.each([[45.123], [0.001], [0], [-45]])(
    'refuses %p by the name of the field',
    async (value) => {
      await expect(save(value)).resolves.toMatchObject({
        status: 'refused',
        message: 'Nada foi feito. Campos com valor inválido: value.',
      });
    },
  );
});
