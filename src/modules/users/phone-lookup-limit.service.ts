import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { countInWindow } from '../../common/utils/count-in-window.util';
import { MAX_SYNCED_CONTACTS } from './dto/sync-contacts.dto';

const DAY_SECONDS = 24 * 60 * 60;
/** Two full address books. */
export const PHONE_LOOKUPS_PER_DAY = 2 * MAX_SYNCED_CONTACTS;

/**
 * Whoever may ask "does this phone number use the app?" without a limit can
 * test all numbers of a country. Call [count] in every route that answers it.
 */
@Injectable()
export class PhoneLookupLimit {
  constructor(@Inject('REDIS_CLIENT') private readonly redis: Redis) {}

  /** Counts [numbers] phone numbers that [userId] asks about, or refuses (429). */
  async count(userId: string, numbers: number): Promise<void> {
    if (numbers === 0) return;
    const key = `phone-lookups:${userId}`;
    const total = await countInWindow(this.redis, key, DAY_SECONDS, numbers);
    if (total > PHONE_LOOKUPS_PER_DAY) {
      throw new HttpException(
        'Too many phone numbers. Try again tomorrow.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }
}
