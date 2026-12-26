import { getMetadataStorage } from 'class-validator';
import { readdirSync } from 'fs';
import { join } from 'path';
import { CreateCardDto } from '../cards/dto/create-card.dto';
import { CreateContributionDto } from '../goals/dto/create-contribution.dto';
import { toDto } from './to-dto';

describe('toDto', () => {
  const contribution = { value: 45.9, date: '2026-12-31T12:00:00.000Z' };
  const getRefusal = (fields: object) =>
    toDto(CreateContributionDto, { ...contribution, ...fields }).then(
      () => 'accepted',
      (exception) => exception.getResponse(),
    );

  it('returns the fields the API accepts', async () => {
    await expect(toDto(CreateContributionDto, contribution)).resolves.toEqual(
      contribution,
    );
  });

  it.each([
    ['an unknown field', { goal: 'Viagem' }, 'goal não é um campo aceito'],
    ['a negative value', { value: -1 }, 'value precisa ser maior que zero'],
    [
      'three decimal places',
      { value: 45.999 },
      'value precisa ser um número com até 2 casas decimais',
    ],
    ['a missing field', { date: undefined }, 'date não pode ficar vazio'],
  ])('refuses %s with the reason', async (_case, fields, reason) => {
    await expect(getRefusal(fields)).resolves.toEqual({
      message: `Nada foi feito. Campos recusados: ${Object.keys(fields)}.`,
      reasons: expect.arrayContaining([reason]),
    });
  });

  it('reports every wrong field at once', async () => {
    await expect(getRefusal({ value: 0, date: 'ontem' })).resolves.toEqual({
      message: 'Nada foi feito. Campos recusados: value, date.',
      reasons: [
        'value precisa ser maior que zero',
        'date precisa ser uma data ISO 8601',
      ],
    });
  });

  it('says the limit a value went over', async () => {
    await expect(
      toDto(CreateCardDto, {
        name: 'Nubank',
        color: '#820AD1',
        limit: 5000,
        closingDay: 0,
        dueDay: 32,
      }),
    ).rejects.toMatchObject({
      response: {
        reasons: [
          'closingDay não pode ser menor que 1',
          'dueDay não pode ser maior que 31',
        ],
      },
    });
  });

  it('explains every rule of the DTOs in Portuguese', async () => {
    const modules = join(__dirname, '..');
    const files = readdirSync(modules, { recursive: true })
      .map(String)
      // No tool logs in or signs up.
      .filter((file) => file.endsWith('.dto.ts') && !file.startsWith('auth'));
    const reasons: string[] = [];

    for (const file of files) {
      for (const dto of Object.values<any>(await import(join(modules, file)))) {
        const rules = getMetadataStorage().getTargetValidationMetadatas(
          dto,
          '',
          false,
          false,
        );
        // Some files also export an enum.
        if (rules.length === 0) continue;

        // An object breaks every rule except the one about blank values.
        for (const value of [{}, '']) {
          const body = Object.fromEntries(
            rules.map(({ propertyName }) => [propertyName, value]),
          );
          await toDto(dto, body).catch((exception) =>
            reasons.push(...exception.getResponse().reasons),
          );
        }
      }
    }

    expect(reasons).toContain(
      'installmentNumbers não pode ser uma lista vazia',
    );
    expect(
      reasons.filter((reason) => /must|should|undefined/.test(reason)),
    ).toEqual([]);
  });
});
