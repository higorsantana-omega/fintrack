import { HttpException, Logger } from '@nestjs/common';
import { fromJsonSchema } from '@modelcontextprotocol/server';
import { Ajv } from '@modelcontextprotocol/server/validators/ajv';

export type ToolReply = {
  status: 'done' | 'needs_choice' | 'needs_confirmation' | 'refused';
  [field: string]: unknown;
};

export type Tool = {
  name: string;
  title: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, object>;
    required?: string[];
    additionalProperties: false;
  };
  annotations: { readOnlyHint: boolean; destructiveHint: boolean };
  run(userId: string, input: any): Promise<ToolReply>;
};

const logger = new Logger('McpTool');
const ajv = new Ajv({
  allErrors: true,
  verbose: true,
  allowUnionTypes: true,
  // Without it, 1.15 is refused by `multipleOf: 0.01`: the division is not exact.
  multipleOfPrecision: 6,
});

// shortcut: the turns are in memory, so they only hold within one api container and do not cover the site. Lock in the database when a second container runs.
const lastWrites = new Map<string, Promise<ToolReply>>();

/** Starts a write when the previous one of the same person ends, so that what it reads is still true when it writes. */
async function runInTurn(userId: string, run: () => Promise<ToolReply>) {
  const turn = (lastWrites.get(userId) ?? Promise.resolve()).then(run, run);
  lastWrites.set(userId, turn);

  try {
    return await turn;
  } finally {
    if (lastWrites.get(userId) === turn) lastWrites.delete(userId);
  }
}

/** What the MCP server registers for a tool. Call it once per tool: Ajv keeps every compiled schema. */
export function prepareTool(tool: Tool) {
  const { name, title, description, annotations } = tool;
  const validate = ajv.compile(tool.inputSchema);

  // The SDK only publishes the schema: its own refusal is in English, is not JSON and omits the unknown field.
  const inputSchema = fromJsonSchema<Record<string, unknown>>(
    tool.inputSchema,
    {
      getValidator: () => (data: any) => ({
        valid: true,
        data,
        errorMessage: undefined,
      }),
    },
  );

  function refuseWrongFields(
    input: Record<string, unknown>,
  ): ToolReply | undefined {
    if (validate(input)) return;

    const unknown: string[] = [];
    const missing: string[] = [];
    const expected: Record<string, unknown> = {};

    for (const error of validate.errors) {
      const field = error.instancePath.slice(1);
      // A wrong code is the tool's business: it answers with a new preview.
      if (field === 'confirmation_code') continue;

      if (error.keyword === 'additionalProperties') {
        unknown.push(error.params.additionalProperty);
      } else if (error.keyword === 'required') {
        missing.push(error.params.missingProperty);
      } else {
        expected[field] = error.parentSchema;
      }
    }

    const invalid = Object.keys(expected);
    const problems = [
      unknown.length && `Campos que não existem: ${unknown.join(', ')}.`,
      missing.length && `Campos que faltam: ${missing.join(', ')}.`,
      invalid.length && `Campos com valor inválido: ${invalid.join(', ')}.`,
    ].filter(Boolean);
    if (problems.length === 0) return;

    return {
      status: 'refused',
      message: `Nada foi feito. ${problems.join(' ')}`,
      ...(invalid.length > 0 && { expected }),
    };
  }

  async function call(userId: string, input: Record<string, unknown>) {
    try {
      const run = () => tool.run(userId, input);
      const reply =
        refuseWrongFields(input) ??
        (await (annotations.readOnlyHint ? run() : runInTurn(userId, run)));

      // An error invites the assistant to try again; a choice or a preview depends on the person.
      return toResult(reply, reply.status === 'refused');
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() < 500) {
        return toResult(toRefusal(error), true);
      }

      logger.error(`Tool ${name} failed`, error.stack);
      // No status: whether something was saved is unknown.
      return toResult(
        {
          message:
            'Erro interno do fintrack. Não sei se foi gravado. Consulte antes de repetir.',
        },
        true,
      );
    }
  }

  return {
    name,
    config: { title, description, annotations, inputSchema },
    call,
  };
}

function toRefusal(exception: HttpException): ToolReply {
  const response = exception.getResponse();

  return {
    ...(typeof response === 'string' ? { message: response } : response),
    // Undefined keys stay out of the JSON.
    statusCode: undefined,
    error: undefined,
    status: 'refused',
  };
}

function toResult(reply: object, isError: boolean) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(reply) }],
    isError,
  };
}
