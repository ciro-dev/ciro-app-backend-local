import { BadRequestException } from '@nestjs/common';
import type { Request } from 'express';

export interface RawWebhookRequest extends Request {
  body: string | Buffer;
  rawBody?: Buffer;
}

/**
 * The webhook body exactly as it arrived, because the signature covers those
 * bytes. `main.ts` keeps the body raw on the webhook paths.
 */
export function readRawWebhookBody(req: RawWebhookRequest): Buffer {
  const rawBody =
    req.rawBody ??
    (Buffer.isBuffer(req.body)
      ? req.body
      : typeof req.body === 'string'
        ? Buffer.from(req.body, 'utf8')
        : null);
  if (!rawBody) {
    throw new BadRequestException(
      'EdfaPay webhook body must be received as raw text',
    );
  }
  return rawBody;
}
