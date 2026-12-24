import { Inject, Injectable } from '@nestjs/common';
import { OpsAlertService } from '../../../common/ops-alert/ops-alert.service';
import { AiServiceRouter } from '../../ai-services/ai-service-router.service';
import { UsersRepository } from '../../users/users.repository';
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
    private readonly usersRepository: UsersRepository,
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
    return new TalkRequest(
      requestId,
      targetLanguage,
      {
        minimumSeconds: this.config.activationMinSeconds,
        balance: () =>
          this.usersRepository.getTranslationBalanceSeconds(userId),
        charge: (seconds) =>
          this.usersRepository.decrementTranslationBalance(userId, seconds),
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
