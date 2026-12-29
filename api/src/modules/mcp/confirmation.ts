import { createHmac, hkdfSync, timingSafeEqual } from 'crypto';
import { env } from 'src/config/env';
import { ToolReply } from './tool';

const VALIDITY_MS = 60 * 60 * 1000;

// Its own key: nothing signed here can pass as a site login, which uses the secret itself.
const signingKey = Buffer.from(
  hkdfSync('sha256', env.jwtSecret, '', 'fintrack mcp confirmation', 32),
);

/** The `confirmation_code` field of every tool that asks for confirmation. */
export const confirmationCodeField = {
  type: 'string',
  description:
    'Só existe depois de uma prévia: não envie na primeira chamada. Mostre a prévia à pessoa, espere ela responder que sim em uma mensagem dela e só então repita a chamada com este código e os mesmos campos. Vale por 1 hora.',
};

type Confirmation = {
  userId: string;
  /** What will run: the name of the tool, ids and final values. Never the raw input: it holds the code itself. */
  action: { tool: string; [field: string]: unknown };
  /** What the person sees. If it changes, the code stops working, so sort its lists. */
  preview: object;
  /** `input.confirmation_code`, whatever came in it. */
  code: unknown;
};

/** Nothing when the person confirmed this exact preview, or the reply to return. */
export function askConfirmation(
  { userId, action, preview, code }: Confirmation,
  now = new Date(),
): ToolReply | undefined {
  const sign = (expiresAt: string) => {
    const signature = createHmac('sha256', signingKey)
      .update(JSON.stringify([expiresAt, userId, action, preview]))
      .digest('base64url');

    return `${expiresAt}.${signature}`;
  };

  const [expiresAt] = String(code).split('.');
  if (
    Number(expiresAt) > now.getTime() &&
    isSame(String(code), sign(expiresAt))
  )
    return;

  return {
    status: 'needs_confirmation',
    message:
      'Nada foi feito. Esta ação espera a confirmação da pessoa que usa o fintrack.',
    preview,
    confirmation_code: sign(String(now.getTime() + VALIDITY_MS)),
  };
}

function isSame(code: string, expected: string) {
  const [a, b] = [Buffer.from(code), Buffer.from(expected)];

  return a.length === b.length && timingSafeEqual(a, b);
}
