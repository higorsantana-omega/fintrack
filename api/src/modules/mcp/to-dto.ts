import { BadRequestException, Type, ValidationPipe } from '@nestjs/common';

// The library only explains its rules in English. `{limit}` is the number of the rule.
const REASONS: Record<string, string> = {
  whitelistValidation: 'não é um campo aceito',
  isNotEmpty: 'não pode ficar vazio',
  isString: 'precisa ser um texto',
  maxLength: 'não pode ter mais de {limit} caracteres',
  matches: 'está em um formato inválido',
  isNumber: 'precisa ser um número com até 2 casas decimais',
  isInt: 'precisa ser um número inteiro',
  isPositive: 'precisa ser maior que zero',
  min: 'não pode ser menor que {limit}',
  max: 'não pode ser maior que {limit}',
  isBoolean: 'precisa ser true ou false',
  isEnum: 'não aceita esse valor',
  isUuid: 'precisa ser um UUID',
  isDateString: 'precisa ser uma data ISO 8601',
  isHexColor: 'precisa ser uma cor hexadecimal',
  isUrl: 'precisa ser um endereço http ou https',
  isArray: 'precisa ser uma lista',
  arrayNotEmpty: 'não pode ser uma lista vazia',
  arrayUnique: 'não pode ter valores repetidos',
};

// The rules of the controllers, except that an unknown field is refused instead of dropped.
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  exceptionFactory: (errors) =>
    new BadRequestException({
      message: `Nada foi feito. Campos recusados: ${errors
        .map(({ property }) => property)
        .join(', ')}.`,
      reasons: errors.flatMap(({ property, constraints }) =>
        Object.entries(constraints).map(
          ([rule, reason]) =>
            `${property} ${REASONS[rule].replace(
              '{limit}',
              /\d+/.exec(reason)?.[0],
            )}`,
        ),
      ),
    }),
});

/** Checks the body of a service call, which only the HTTP layer would check otherwise. */
export function toDto<T>(dto: Type<T>, fields: T): Promise<T> {
  return pipe.transform(fields, { type: 'body', metatype: dto });
}
