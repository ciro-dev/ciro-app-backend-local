import { ConflictException } from '@nestjs/common';

/** Clients switch on `error`; see GlobalExceptionFilter for the envelope. */
export const ciroIdTaken = () =>
  new ConflictException({
    error: 'CIRO_ID_TAKEN',
    message: 'This Ciro ID is already taken',
  });

export const ciroIdChangeTooSoon = (nextChangeAt: Date) =>
  new ConflictException({
    error: 'CIRO_ID_CHANGE_TOO_SOON',
    message: 'The Ciro ID can be changed once every 15 days',
    data: { nextChangeAt: nextChangeAt.toISOString() },
  });
