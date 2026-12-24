import { randomUUID } from 'crypto';
import { Inject, Injectable } from '@nestjs/common';
import { OpsAlertService } from '../../../common/ops-alert/ops-alert.service';
import { AiServiceRouter } from '../../ai-services/ai-service-router.service';
import { TRANSLATION_SERVICE } from '../../subscriptions/subscription-services';
import { SubscriptionsService } from '../../subscriptions/subscriptions.service';
import { ModelSession } from '../engines/model-session';
import { TranslationEngines } from '../engines/translation-engines';
import { TRANSLATION_CONFIG } from '../translation.config';
import type { TranslationConfig } from '../translation.config';
import { TalkRequest, type TalkEmitter } from './talk-request';

/** The languages the app offers. The other person may speak any of them. */
const LANGUAGES = [
  'en',
  'ar',
  'fr',
  'es',
  'de',
  'it',
  'pt',
  'ru',
  'zh',
  'ja',
  'ko',
  'hi',
  'tr',
];
/** Only Arabic speech is more exact than a short code. */
const TALK_LANGUAGES = new Set([...LANGUAGES, 'ar-EG', 'ar-SA']);

export interface TalkStart {
  requestId: string;
  sourceLanguage: string;
  targetLanguage: string;
}

/** Starts talk and translate requests (Task 8). */
@Injectable()
export class VoiceTranslateService {
  constructor(
    private readonly engines: TranslationEngines,
    private readonly aiServiceRouter: AiServiceRouter,
    private readonly opsAlertService: OpsAlertService,
    private readonly subscriptions: SubscriptionsService,
    @Inject(TRANSLATION_CONFIG) private readonly config: TranslationConfig,
  ) {}

  isSupported({ sourceLanguage, targetLanguage }: TalkStart): boolean {
    return (
      TALK_LANGUAGES.has(sourceLanguage) && TALK_LANGUAGES.has(targetLanguage)
    );
  }

  /** `userId` pays for both people's speech. */
  create(
    userId: string,
    { requestId, sourceLanguage, targetLanguage }: TalkStart,
    emit: TalkEmitter,
    onOver: () => void,
  ): TalkRequest {
    // Made here: a request ID the app repeats must not charge only once.
    const chargeId = randomUUID();
    let charges = 0;
    return new TalkRequest(
      requestId,
      targetLanguage,
      {
        minimumSeconds: this.config.activationMinSeconds,
        balance: async () =>
          (await this.subscriptions.getBalance(userId, TRANSLATION_SERVICE))
            .balanceUnits,
        charge: async (seconds) => {
          charges += 1;
          const { balanceUnits } = await this.subscriptions.consume({
            userId,
            service: TRANSLATION_SERVICE,
            units: seconds,
            idempotencyKey: `talk:${chargeId}:${charges}`,
          });
          return balanceUnits;
        },
        choose: () => this.aiServiceRouter.resolve('talk_translate', userId),
        createSession: (choice, on) =>
          new ModelSession(
            this.engines,
            this.opsAlertService,
            { choice, sourceLanguage, wantAudio: true, timing: 'stop' },
            on,
          ),
      },
      emit,
      onOver,
    );
  }
}
