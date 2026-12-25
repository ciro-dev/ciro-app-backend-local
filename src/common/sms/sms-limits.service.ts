import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { OpsAlertService } from '../ops-alert/ops-alert.service';
import { countInWindow, uncountInWindow } from '../utils/count-in-window.util';

const DAY_SECONDS = 24 * 60 * 60;

/** How many SMS one phone number may get. */
const PER_NUMBER = [
  { name: '10min', max: 3, seconds: 10 * 60 },
  { name: 'day', max: 10, seconds: DAY_SECONDS },
];

/** Ops hears at this share of the daily maximum, while codes still go out. */
const EARLY_WARNING = 0.8;

/**
 * Every SMS costs money and reaches somebody's phone, and login codes can be
 * asked for without an account. Call [reserve] before each SMS. Nothing is
 * limited with SMS_PROVIDER=none, because then nothing is sent.
 */
@Injectable()
export class SmsLimits {
  constructor(
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
    private readonly config: ConfigService,
    private readonly opsAlert: OpsAlertService,
  ) {}

  /**
   * Counts one SMS to [phoneNumber], or refuses it: 400 for a country that we
   * do not serve, 429 for a number that got enough, 503 when the daily maximum
   * is reached. Returns a function that takes the count back; call it when the
   * SMS could not be sent.
   */
  async reserve(phoneNumber: string): Promise<() => Promise<void>> {
    if ((this.config.get<string>('SMS_PROVIDER') ?? 'none') === 'none') {
      return () => Promise.resolve();
    }
    this.checkCountry(phoneNumber);

    const counted: { key: string; seconds: number }[] = [];
    for (const { name, max, seconds } of PER_NUMBER) {
      const key = `sms:${name}:${phoneNumber}`;
      if ((await countInWindow(this.redis, key, seconds)) > max) {
        throw new HttpException(
          'Too many codes for this number. Try again later.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      counted.push({ key, seconds });
    }
    await this.countTowardsDailyMaximum();
    counted.push({ key: 'sms:total', seconds: DAY_SECONDS });

    return async () => {
      for (const { key, seconds } of counted) {
        await uncountInWindow(this.redis, key, seconds);
      }
    };
  }

  private checkCountry(phoneNumber: string): void {
    const codes = (this.config.get<string>('SMS_COUNTRY_CODES') || '966').split(
      ',',
    );
    if (!codes.some((code) => phoneNumber.startsWith(`+${code}`))) {
      throw new BadRequestException({
        message: 'Codes are not sent to phone numbers of this country',
        error: 'SMS_COUNTRY_NOT_SUPPORTED',
      });
    }
  }

  private async countTowardsDailyMaximum(): Promise<void> {
    const max = Number(this.config.get('SMS_DAILY_MAX') || 1000);
    const sent = await countInWindow(this.redis, 'sms:total', DAY_SECONDS);
    if (sent > max) {
      await this.alertOnce('SMS_DAILY_MAX_REACHED', max);
      throw new ServiceUnavailableException('Failed to send OTP');
    }
    if (sent >= max * EARLY_WARNING) {
      await this.alertOnce('SMS_DAILY_MAX_NEAR', max);
    }
  }

  /** One alert per day and kind, not one per SMS. */
  private async alertOnce(code: string, max: number): Promise<void> {
    const key = `sms:alert:${code}`;
    if (await this.redis.set(key, 1, 'EX', DAY_SECONDS, 'NX')) {
      void this.opsAlert.alert(
        code,
        `SMS_DAILY_MAX is ${max}. Above it nobody gets a login code. Check for abuse, or raise it.`,
      );
    }
  }
}
