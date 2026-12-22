import { Injectable, Logger } from '@nestjs/common';
import { SmsSender } from './sms-sender.port';

/**
 * Development default (`SMS_PROVIDER=none`). Logs the message instead of
 * sending it. Never throws: a developer reading a code from the log is the
 * whole point, not a failure to simulate.
 */
@Injectable()
export class NoopSmsSender implements SmsSender {
  private readonly logger = new Logger('NoopSmsSender (SMS_PROVIDER=none)');

  send(phone: string, message: string): Promise<void> {
    this.logger.log(`Would send to ${phone}: ${message}`);
    return Promise.resolve();
  }
}
