import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { SMS_SENDER } from './sms-sender.port';
import { NoopSmsSender } from './noop-sms-sender';
import { TaqnyatSmsSender } from './taqnyat-sms-sender';
import { SmsLimits } from './sms-limits.service';

/**
 * Picks the sender from `SMS_PROVIDER`. Not global: modules that send SMS
 * import it, so e2e tests that mount `AuthModule` alone still resolve it.
 *
 * An unknown provider throws at bootstrap rather than falling back to the
 * no-op sender: a deployment that believes it configured a real provider
 * must fail loudly, not quietly stop sending codes.
 */
@Module({
  imports: [ConfigModule],
  providers: [
    NoopSmsSender,
    TaqnyatSmsSender,
    SmsLimits,
    {
      provide: SMS_SENDER,
      inject: [ConfigService, NoopSmsSender, TaqnyatSmsSender],
      useFactory: (
        config: ConfigService,
        noop: NoopSmsSender,
        taqnyat: TaqnyatSmsSender,
      ) => {
        const provider = config.get<string>('SMS_PROVIDER') ?? 'none';
        switch (provider) {
          case 'none':
            return noop;
          case 'taqnyat':
            return taqnyat;
          default:
            throw new Error(
              `SMS_PROVIDER=${provider} has no sender implementation — wired providers are ` +
                "'taqnyat' and 'none' (the development no-op). See src/common/sms/sms.module.ts.",
            );
        }
      },
    },
  ],
  exports: [SMS_SENDER, SmsLimits],
})
export class SmsModule {}
