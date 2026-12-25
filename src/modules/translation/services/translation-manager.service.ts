import { randomUUID } from 'crypto';
import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
} from '@nestjs/common';
import { OpsAlertService } from '../../../common/ops-alert/ops-alert.service';
import {
  AiServiceRouter,
  type AiServiceChoice,
} from '../../ai-services/ai-service-router.service';
import type { TranslationMode } from '../dto/translation-fields';
import { isSupportedLanguage } from '../engines/languages';
import { modelOption } from '../engines/model-options';
import { ModelSession } from '../engines/model-session';
import {
  UnsupportedLanguageError,
  type EngineErrorReason,
} from '../engines/translation-engine';
import { TranslationEngines } from '../engines/translation-engines';
import { TranslationUsageEndReason } from '../schemas/translation-usage.schema';
import { TRANSLATION_CONFIG } from '../translation.config';
import type { TranslationConfig } from '../translation.config';
import { BillingTickerService } from './billing-ticker.service';
import { CaptionDispatchService } from './caption-dispatch.service';
import {
  SpeakerAudioService,
  type SpeakerAudio,
} from './speaker-audio.service';
import { TranslationCreditsService } from './translation-credits.service';
import { TranslationStateService } from './translation-state.service';
import {
  VoicePublisherService,
  type PublishedVoice,
} from './voice-publisher.service';

/** A 1:1 call's LiveKit room. Voice mode works in these only. */
const ONE_TO_ONE_ROOM = /^call_[a-f0-9]{24}_[a-f0-9]{24}$/i;

/** A target language being translated for one or more listeners on a single pipeline. */
interface TargetState {
  /** Listeners actively receiving captions for this target language. */
  listenerIds: Set<string>;
  /** Listeners who subscribed mid-segment; activated once the in-flight segment finalizes (FR-016). */
  pendingListenerIds: Set<string>;
  /** Identifier shared by all interim/final captions belonging to the in-flight segment. */
  segmentId: string;
  inSegment: boolean;
  /** Voice mode only. */
  voice?: PublishedVoice;
}

/**
 * In-process state for a (room, speaker) this instance owns (data-model.md §3).
 * Listeners share one pipeline only when they are on the same option, so a test
 * user never changes what others hear.
 */
interface ActivePipeline {
  key: string;
  roomId: string;
  speakerId: string;
  choice: AiServiceChoice;
  audio: SpeakerAudio;
  session: ModelSession;
  /** Language heard last. */
  sourceLanguage: string;
  /** Monotonically increasing sequence number for dispatched captions (contracts/caption-data-channel.md). */
  seq: number;
  targets: Map<string, TargetState>;
  /** Pending teardown timer while no listener is left; cancelled if a new subscriber arrives (FR-009). */
  graceTimer?: NodeJS.Timeout;
}

/** Mirrors the `translation:denied.reason` enum (contracts/socket-events.md, FR-014/FR-021). */
export type SubscribeDeniedReason =
  | 'unsupported_language'
  | 'insufficient_credits'
  | 'voice_not_supported';

export interface TranslationUnavailableEvent {
  roomId: string;
  speakerId: string;
  reason: EngineErrorReason;
  transient: boolean;
}

/** FR-024a/SC-015: emitted at most once per session when the balance first crosses the threshold. */
export interface CreditsLowEvent {
  roomId: string;
  speakerId: string;
  remainingSeconds: number;
  thresholdSeconds: number;
}

/** FR-023/FR-024/SC-012: emitted when a listener's branch is closed due to balance exhaustion. */
export interface CreditsExhaustedEvent {
  roomId: string;
  speakerId: string;
  remainingSeconds: 0;
  action: 'branch_closed';
}

export type SubscribeResult =
  | {
      status: 'subscribed';
      targetLanguage: string;
      remainingSeconds: number;
      /** Voice mode: the participant that speaks the translation. */
      voiceIdentity?: string;
      /** The option in use. Test users only. */
      model?: string;
    }
  | { status: 'denied'; reason: SubscribeDeniedReason }
  | {
      status: 'unavailable';
      reason: EngineErrorReason;
      transient: boolean;
    }
  /** The listener changed or ended the subscription before it was ready. */
  | { status: 'superseded' };

/** Receives out-of-band notifications the manager cannot deliver itself (no Socket.IO server reference). */
export interface TranslationManagerEventHandler {
  onTranslationUnavailable(
    listenerId: string,
    event: TranslationUnavailableEvent,
  ): void;
  onCreditsLow(listenerId: string, event: CreditsLowEvent): void;
  onCreditsExhausted(listenerId: string, event: CreditsExhaustedEvent): void;
  /** The calls in which the voice of `speakerId` is translated are now `roomIds`. */
  onTranslatedRooms(speakerId: string, roomIds: string[]): void;
}

/**
 * Owns active translation pipelines for (room, speaker) pairs hosted on this instance
 * (v1 pinned-worker stance, T015a). `subscribe` opens a pipeline on the first listener
 * and reuses it for subsequent listeners (FR-008, FR-010); each pipeline runs exactly
 * one engine session regardless of how many target languages are active.
 */
@Injectable()
export class TranslationManagerService implements OnModuleDestroy {
  private readonly logger = new Logger(TranslationManagerService.name);
  private readonly instanceId = randomUUID();
  private readonly pipelines = new Map<string, ActivePipeline>();
  /** In-flight `openPipeline` calls keyed by pipeline key (T054): lets concurrent
   *  subscribers for the same (room, speaker) await one pipeline open instead of
   *  each racing to open their own (SC-005). */
  private readonly pipelineOpens = new Map<string, Promise<ActivePipeline>>();
  /** The last request of each (room, speaker, listener) that is still running. */
  private readonly requests = new Map<string, symbol>();
  private eventHandler?: TranslationManagerEventHandler;

  constructor(
    private readonly speakerAudioService: SpeakerAudioService,
    private readonly voicePublisherService: VoicePublisherService,
    private readonly engines: TranslationEngines,
    private readonly aiServiceRouter: AiServiceRouter,
    private readonly opsAlertService: OpsAlertService,
    private readonly translationStateService: TranslationStateService,
    private readonly captionDispatchService: CaptionDispatchService,
    private readonly credits: TranslationCreditsService,
    private readonly billingTickerService: BillingTickerService,
    @Inject(TRANSLATION_CONFIG) private readonly config: TranslationConfig,
  ) {}

  /** Leaves every call when the server stops. */
  async onModuleDestroy(): Promise<void> {
    // Every app loses its socket now, and hears the new state when it is back.
    this.eventHandler = undefined;
    await Promise.allSettled(
      [...this.pipelines.values()].map((p) => this.teardownPipeline(p)),
    );
  }

  /** Registers the gateway (or other consumer) to receive async availability notifications. */
  setEventHandler(handler: TranslationManagerEventHandler): void {
    this.eventHandler = handler;
  }

  /**
   * Subscribes `listenerId` to the live translation of `speakerId` in `targetLanguage`
   * (FR-002, FR-008). Opens a new pipeline on the first subscriber for a (room, speaker);
   * subsequent subscribers register an additional target language on the existing pipeline.
   *
   * Also changes a running subscription's language or mode. Unless the result is
   * `subscribed`, the listener has no subscription afterwards, as the app shows it.
   */
  async subscribe(
    roomId: string,
    speakerId: string,
    listenerId: string,
    targetLanguage: string,
    mode: TranslationMode = 'captions',
  ): Promise<SubscribeResult> {
    const requestKey = `${roomId}:${speakerId}:${listenerId}`;
    const request = Symbol(requestKey);
    this.requests.set(requestKey, request);
    const isSuperseded = () => this.requests.get(requestKey) !== request;

    try {
      const result = await this.handleSubscribe(
        roomId,
        speakerId,
        listenerId,
        targetLanguage,
        mode,
        isSuperseded,
      );
      if (result.status !== 'subscribed' && !isSuperseded()) {
        await this.endFailedSubscription(roomId, speakerId, listenerId);
      }
      return result;
    } finally {
      if (!isSuperseded()) this.requests.delete(requestKey);
    }
  }

  private async handleSubscribe(
    roomId: string,
    speakerId: string,
    listenerId: string,
    targetLanguage: string,
    mode: TranslationMode,
    isSuperseded: () => boolean,
  ): Promise<SubscribeResult> {
    const ctx = `room=${roomId} speaker=${speakerId} listener=${listenerId} target=${targetLanguage} mode=${mode}`;
    if (mode === 'voice' && !ONE_TO_ONE_ROOM.test(roomId)) {
      return { status: 'denied', reason: 'voice_not_supported' };
    }

    const remainingSeconds = await this.credits.remainingSeconds(listenerId);

    // FR-021/SC-011: deny activation before opening any stream when balance is insufficient.
    if (remainingSeconds < this.config.activationMinSeconds) {
      this.logger.warn(
        `[SUBSCRIBE] denied insufficient_credits ${ctx} remaining=${remainingSeconds}s min=${this.config.activationMinSeconds}s`,
      );
      return { status: 'denied', reason: 'insufficient_credits' };
    }

    const choice = await this.chooseOption(roomId, listenerId, mode);
    // Google Translate knows more languages than the voices and Gemini do.
    const isLimited =
      mode === 'voice' || modelOption(choice.option).engine === 'gemini';
    if (isLimited && !isSupportedLanguage(targetLanguage)) {
      return { status: 'denied', reason: 'unsupported_language' };
    }
    if (isSuperseded()) return { status: 'superseded' };

    await this.translationStateService.addSubscriber(
      roomId,
      speakerId,
      listenerId,
      targetLanguage,
    );

    let pipeline: ActivePipeline;
    let voice: PublishedVoice | undefined;
    try {
      pipeline = await this.getOrOpenPipeline(
        roomId,
        speakerId,
        choice,
        targetLanguage,
      );
      if (isSuperseded()) {
        if (!pipeline.targets.has(targetLanguage)) {
          void pipeline.session.removeTarget(targetLanguage);
        }
        this.scheduleTeardownIfIdle(pipeline);
        return { status: 'superseded' };
      }
      const target = this.addListenerToTarget(
        pipeline,
        listenerId,
        targetLanguage,
      );
      await pipeline.session.addTarget(targetLanguage);
      if (isSuperseded()) return { status: 'superseded' };
      if (mode === 'voice') {
        voice = await this.startVoice(pipeline, targetLanguage, target);
        if (isSuperseded()) return { status: 'superseded' };
      }
    } catch (error) {
      if (isSuperseded()) return { status: 'superseded' };
      this.logger.error(
        `[SUBSCRIBE] failed ${ctx}: ${(error as Error).message}`,
      );
      if (error instanceof UnsupportedLanguageError) {
        return { status: 'denied', reason: 'unsupported_language' };
      }
      return {
        status: 'unavailable',
        reason: 'service_outage',
        transient: true,
      };
    }

    await this.startBilling(pipeline, listenerId, targetLanguage, mode);
    if (isSuperseded()) {
      // An unsubscribe that came during `startBilling` found no session to stop.
      if (!this.isListening(roomId, speakerId, listenerId)) {
        await this.billingTickerService.stop(
          roomId,
          speakerId,
          listenerId,
          TranslationUsageEndReason.USER_UNSUBSCRIBED,
        );
      }
      return { status: 'superseded' };
    }

    this.logger.log(
      `[SUBSCRIBE] subscribed ${ctx} remaining=${remainingSeconds}s`,
    );
    return {
      status: 'subscribed',
      targetLanguage,
      remainingSeconds,
      ...(voice ? { voiceIdentity: voice.identity } : {}),
      ...(choice.isTestUser ? { model: pipeline.session.currentOption } : {}),
    };
  }

  /** A running call keeps its model: a listener's next subscription reuses it. */
  private chooseOption(
    roomId: string,
    listenerId: string,
    mode: TranslationMode,
  ): Promise<AiServiceChoice> {
    const service = mode === 'voice' ? 'call_voice' : 'call_captions';
    for (const pipeline of this.pipelines.values()) {
      if (
        pipeline.roomId === roomId &&
        pipeline.choice.service === service &&
        this.hasListener(pipeline, listenerId)
      ) {
        return Promise.resolve(pipeline.choice);
      }
    }
    return this.aiServiceRouter.resolve(service, listenerId);
  }

  private async startBilling(
    { roomId, speakerId, choice, session }: ActivePipeline,
    listenerId: string,
    targetLanguage: string,
    mode: TranslationMode,
  ): Promise<void> {
    await this.billingTickerService.start(
      {
        listenerId,
        roomId,
        speakerId,
        targetLanguage,
        service: choice.service,
        option: choice.option,
        mode,
        usedFallback: () => session.currentOption !== choice.option,
      },
      {
        onCreditsLow: (remaining) => {
          this.eventHandler?.onCreditsLow(listenerId, {
            roomId,
            speakerId,
            remainingSeconds: remaining,
            thresholdSeconds: this.config.lowBalanceSeconds,
          });
        },
        onExhausted: () => {
          void this.handleCreditsExhausted(roomId, speakerId, listenerId);
        },
      },
    );
  }

  /** Ends what is left of a subscription that could not be started or changed. */
  private async endFailedSubscription(
    roomId: string,
    speakerId: string,
    listenerId: string,
  ): Promise<void> {
    if (this.isListening(roomId, speakerId, listenerId)) {
      await this.removeSubscription(
        roomId,
        speakerId,
        listenerId,
        TranslationUsageEndReason.SERVICE_ERROR,
      );
      return;
    }
    await this.translationStateService.removeSubscriber(
      roomId,
      speakerId,
      listenerId,
    );
  }

  /** FR-023/FR-024/SC-012: closes only the exhausted listener's branch and notifies their client. */
  private async handleCreditsExhausted(
    roomId: string,
    speakerId: string,
    listenerId: string,
  ): Promise<void> {
    await this.unsubscribe(
      roomId,
      speakerId,
      listenerId,
      TranslationUsageEndReason.CREDITS_EXHAUSTED,
    );

    this.eventHandler?.onCreditsExhausted(listenerId, {
      roomId,
      speakerId,
      remainingSeconds: 0,
      action: 'branch_closed',
    });
  }

  /**
   * Removes `listenerId`'s subscription to `speakerId` in `roomId` (FR-009). If this was
   * the last subscriber, schedules pipeline teardown after `idleGraceMs`. Idempotent.
   */
  async unsubscribe(
    roomId: string,
    speakerId: string,
    listenerId: string,
    endReason: TranslationUsageEndReason = TranslationUsageEndReason.USER_UNSUBSCRIBED,
  ): Promise<void> {
    // A subscribe that is still running stops when it notices this.
    this.requests.delete(`${roomId}:${speakerId}:${listenerId}`);
    await this.removeSubscription(roomId, speakerId, listenerId, endReason);
  }

  private async removeSubscription(
    roomId: string,
    speakerId: string,
    listenerId: string,
    endReason: TranslationUsageEndReason,
  ): Promise<void> {
    const pipelines = this.pipelinesOf(roomId, speakerId);
    for (const pipeline of pipelines) {
      this.removeListenerFromPipeline(pipeline, listenerId);
    }

    await this.billingTickerService.stop(
      roomId,
      speakerId,
      listenerId,
      endReason,
    );
    await this.translationStateService.removeSubscriber(
      roomId,
      speakerId,
      listenerId,
    );
    for (const pipeline of pipelines) this.scheduleTeardownIfIdle(pipeline);
  }

  /** The calls in which the voice of `speakerId` goes to the translation engine. */
  translatedRooms(speakerId: string): string[] {
    const pipelines = [...this.pipelines.values()];
    return [
      ...new Set(
        pipelines.filter((p) => p.speakerId === speakerId).map((p) => p.roomId),
      ),
    ];
  }

  private tellSpeaker(speakerId: string): void {
    this.eventHandler?.onTranslatedRooms(
      speakerId,
      this.translatedRooms(speakerId),
    );
  }

  private pipelinesOf(roomId: string, speakerId: string): ActivePipeline[] {
    return [...this.pipelines.values()].filter(
      (p) => p.roomId === roomId && p.speakerId === speakerId,
    );
  }

  private hasListener(pipeline: ActivePipeline, listenerId: string): boolean {
    return [...pipeline.targets.values()].some(
      (target) =>
        target.listenerIds.has(listenerId) ||
        target.pendingListenerIds.has(listenerId),
    );
  }

  private isListening(
    roomId: string,
    speakerId: string,
    listenerId: string,
  ): boolean {
    return this.pipelinesOf(roomId, speakerId).some((pipeline) =>
      this.hasListener(pipeline, listenerId),
    );
  }

  /**
   * Removes `listenerId` from every target on the pipeline (active or pending), except
   * `keepLanguage`, dropping any target left with no listeners.
   */
  private removeListenerFromPipeline(
    pipeline: ActivePipeline,
    listenerId: string,
    keepLanguage?: string,
  ): void {
    for (const [language, target] of pipeline.targets) {
      if (language === keepLanguage) continue;
      target.listenerIds.delete(listenerId);
      target.pendingListenerIds.delete(listenerId);
      this.dropTargetIfEmpty(pipeline, language, target);
    }
  }

  /** Removes an emptied target (FR-011). Its voice leaves the call at once. */
  private dropTargetIfEmpty(
    pipeline: ActivePipeline,
    targetLanguage: string,
    target: TargetState,
  ): void {
    if (target.listenerIds.size > 0 || target.pendingListenerIds.size > 0) {
      return;
    }
    pipeline.targets.delete(targetLanguage);
    void target.voice?.close();
    void pipeline.session.removeTarget(targetLanguage);
  }

  /** Starts (or restarts) the idle-teardown grace timer (FR-009). */
  private scheduleTeardownIfIdle(pipeline: ActivePipeline): void {
    if (pipeline.targets.size > 0) return;
    clearTimeout(pipeline.graceTimer);
    pipeline.graceTimer = setTimeout(() => {
      void this.completeTeardownIfIdle(pipeline);
    }, this.config.idleGraceMs);
  }

  /** Fires after the grace window: tears down the pipeline only if still idle. */
  private async completeTeardownIfIdle(
    pipeline: ActivePipeline,
  ): Promise<void> {
    pipeline.graceTimer = undefined;
    if (pipeline.targets.size > 0) return;

    const refCount = await this.translationStateService.getRefCount(
      pipeline.roomId,
      pipeline.speakerId,
    );
    // Listeners of this speaker on another option have their own pipeline.
    const elsewhere = new Set(
      this.pipelinesOf(pipeline.roomId, pipeline.speakerId).flatMap((p) =>
        [...p.targets.values()].flatMap((target) => [
          ...target.listenerIds,
          ...target.pendingListenerIds,
        ]),
      ),
    );
    if (refCount > elsewhere.size || pipeline.targets.size > 0) return;

    await this.teardownPipeline(pipeline);
  }

  /**
   * Returns the pipeline for this speaker and option, opening it if needed. Concurrent
   * callers (e.g. several listeners subscribing to the same speaker in one tick)
   * share a single in-flight `openPipeline` call rather than each opening their own
   * recognition stream (T054, SC-005).
   */
  private getOrOpenPipeline(
    roomId: string,
    speakerId: string,
    choice: AiServiceChoice,
    targetLanguage: string,
  ): Promise<ActivePipeline> {
    const key = [
      roomId,
      speakerId,
      choice.service,
      choice.option,
      choice.isTestUser ? 'test' : 'all',
    ].join(':');

    const pipeline = this.pipelines.get(key);
    if (pipeline) {
      // FR-009: a re-subscribe within the grace window cancels the pending teardown.
      clearTimeout(pipeline.graceTimer);
      pipeline.graceTimer = undefined;
      return Promise.resolve(pipeline);
    }

    let openPromise = this.pipelineOpens.get(key);
    if (!openPromise) {
      openPromise = this.openPipeline(
        key,
        roomId,
        speakerId,
        choice,
        targetLanguage,
      );
      this.pipelineOpens.set(key, openPromise);
      void openPromise.then(
        () => this.pipelineOpens.delete(key),
        () => this.pipelineOpens.delete(key),
      );
    }
    return openPromise;
  }

  /** Opens a new pipeline for (room, speaker), acquiring the v1 pinned-worker ownership lock. */
  private async openPipeline(
    key: string,
    roomId: string,
    speakerId: string,
    choice: AiServiceChoice,
    targetLanguage: string,
  ): Promise<ActivePipeline> {
    const acquired = await this.translationStateService.acquireOwnership(
      roomId,
      speakerId,
      this.instanceId,
    );
    // The speaker's other pipelines on this server hold the same lock.
    if (!acquired && this.pipelinesOf(roomId, speakerId).length === 0) {
      // v1 pinned-worker stance (T015a): cross-instance pipeline distribution is deferred,
      // so a single instance is expected to hold every lock. Proceed locally regardless.
      this.logger.warn(
        `Ownership lock for ${roomId}/${speakerId} already held; proceeding locally`,
      );
    }

    const ref: { current?: ActivePipeline } = {};
    const session = new ModelSession(
      this.engines,
      this.opsAlertService,
      {
        choice,
        wantAudio: choice.service === 'call_voice',
        timing: 'sentence',
      },
      {
        onSourceText: (_text, _isFinal, language) => {
          if (ref.current && language) ref.current.sourceLanguage = language;
        },
        onTranslatedText: (target, text, isFinal) => {
          if (ref.current) {
            this.handleTranslation(ref.current, target, text, isFinal);
          }
        },
        onAudio: (target, pcm24k) =>
          ref.current?.targets.get(target)?.voice?.play(pcm24k),
        onError: (reason) => {
          if (ref.current) void this.handlePipelineError(ref.current, reason);
        },
      },
    );

    const audio = await this.speakerAudioService.open(
      roomId,
      speakerId,
      this.agentIdentity(roomId, speakerId, choice),
      {
        onAudio: (pcm16k) => session.sendAudio(pcm16k),
        onSpeakerLeft: () => ref.current && this.stopVoices(ref.current),
        onSpeakerReturned: () => ref.current && this.restartVoices(ref.current),
      },
    );
    try {
      await session.start([targetLanguage]);
    } catch (error) {
      await audio.close();
      throw error;
    }

    const pipeline: ActivePipeline = {
      key,
      roomId,
      speakerId,
      choice,
      audio,
      session,
      sourceLanguage: 'und',
      seq: 0,
      targets: new Map(),
    };
    ref.current = pipeline;
    this.pipelines.set(key, pipeline);
    this.tellSpeaker(speakerId);
    return pipeline;
  }

  /**
   * Captions on the option for everyone keep the identity they always had. LiveKit
   * removes a participant when another one joins with the same identity, so any other
   * pipeline of the same speaker needs its own.
   */
  private agentIdentity(
    roomId: string,
    speakerId: string,
    { service, option, isTestUser }: AiServiceChoice,
  ): string {
    const identity = `translation-agent:${roomId}:${speakerId}`;
    if (service === 'call_captions' && !isTestUser) return identity;
    return `${identity}:${service}:${option}${isTestUser ? ':test' : ''}`;
  }

  /**
   * Adds `listenerId` to `targetLanguage`, removing it from any other target and from the
   * speaker's other pipelines. If a `translation:changeLanguage` empties the previous
   * target, that branch is dropped (FR-002, FR-011).
   */
  private addListenerToTarget(
    pipeline: ActivePipeline,
    listenerId: string,
    targetLanguage: string,
  ): TargetState {
    for (const other of this.pipelinesOf(pipeline.roomId, pipeline.speakerId)) {
      const isSame = other === pipeline;
      this.removeListenerFromPipeline(
        other,
        listenerId,
        isSame ? targetLanguage : undefined,
      );
      if (!isSame) this.scheduleTeardownIfIdle(other);
    }

    let target = pipeline.targets.get(targetLanguage);
    if (!target) {
      target = {
        listenerIds: new Set(),
        pendingListenerIds: new Set(),
        segmentId: randomUUID(),
        inSegment: false,
      };
      pipeline.targets.set(targetLanguage, target);
    }

    // FR-016: a listener joining mid-segment starts receiving captions from the next segment.
    if (!target.listenerIds.has(listenerId)) {
      (target.inSegment ? target.pendingListenerIds : target.listenerIds).add(
        listenerId,
      );
    }
    return target;
  }

  /** Voice mode has one listener per speaker, because it runs in 1:1 calls only. */
  private async startVoice(
    pipeline: ActivePipeline,
    language: string,
    target: TargetState,
  ): Promise<PublishedVoice> {
    if (target.voice) return target.voice;
    const [listenerId] = [...target.listenerIds, ...target.pendingListenerIds];
    const voice = this.voicePublisherService.create(
      pipeline.roomId,
      pipeline.speakerId,
      language,
      listenerId,
    );
    target.voice = voice;
    try {
      await voice.open();
    } catch (error) {
      if (target.voice === voice) target.voice = undefined;
      throw error;
    }
    return voice;
  }

  /** The speaker left the call, so their voice leaves too. */
  private stopVoices(pipeline: ActivePipeline): void {
    for (const target of pipeline.targets.values()) {
      void target.voice?.close();
      target.voice = undefined;
    }
  }

  private restartVoices(pipeline: ActivePipeline): void {
    if (pipeline.choice.service !== 'call_voice') return;
    for (const [language, target] of pipeline.targets) {
      this.startVoice(pipeline, language, target).catch((error: unknown) => {
        this.logger.error(
          `Voice for ${pipeline.roomId}/${pipeline.speakerId} did not come back: ${(error as Error).message}`,
        );
        void this.handlePipelineError(pipeline, 'service_outage');
      });
    }
  }

  /** Sends one translated text to the target's listeners. Never logs it. */
  private handleTranslation(
    pipeline: ActivePipeline,
    targetLanguage: string,
    text: string,
    isFinal: boolean,
  ): void {
    const target = pipeline.targets.get(targetLanguage);
    if (!target) return;

    this.dispatchCaption(pipeline, target, targetLanguage, text, isFinal);

    target.inSegment = !isFinal;
    if (!isFinal) return;
    target.segmentId = randomUUID();
    for (const listenerId of target.pendingListenerIds) {
      target.listenerIds.add(listenerId);
    }
    target.pendingListenerIds.clear();
  }

  private dispatchCaption(
    pipeline: ActivePipeline,
    target: TargetState,
    targetLanguage: string,
    text: string,
    isFinal: boolean,
  ): void {
    const listenerIdentities = [...target.listenerIds];
    if (listenerIdentities.length === 0) return;
    const type = isFinal ? 'final' : 'interim';
    const { roomId, speakerId, sourceLanguage } = pipeline;
    pipeline.seq += 1;

    for (const listenerId of listenerIdentities) {
      this.billingTickerService.recordCaption(
        roomId,
        speakerId,
        listenerId,
        type,
        sourceLanguage,
      );
    }

    void this.captionDispatchService
      .dispatch({
        room: pipeline.audio.livekitRoom,
        listenerIdentities,
        speakerId,
        sourceLanguage,
        targetLanguage,
        text,
        segmentId: target.segmentId,
        seq: pipeline.seq,
        type,
      })
      .catch((error: unknown) => {
        this.logger.error(
          `Caption dispatch failed for ${roomId}/${speakerId}: ${(error as Error).message}`,
        );
      });
  }

  /** FR-014/SC-010: notifies affected listeners and tears down the pipeline without touching call media. */
  private async handlePipelineError(
    pipeline: ActivePipeline,
    reason: EngineErrorReason,
  ): Promise<void> {
    if (this.pipelines.get(pipeline.key) !== pipeline) return;

    const listenerIds = new Set<string>();
    for (const target of pipeline.targets.values()) {
      for (const id of target.listenerIds) listenerIds.add(id);
      for (const id of target.pendingListenerIds) listenerIds.add(id);
    }

    const event: TranslationUnavailableEvent = {
      roomId: pipeline.roomId,
      speakerId: pipeline.speakerId,
      reason,
      transient: reason === 'service_outage',
    };

    // First, so that a listener who retries at once gets a new pipeline.
    const teardown = this.teardownPipeline(pipeline);
    for (const listenerId of listenerIds) {
      this.eventHandler?.onTranslationUnavailable(listenerId, event);
      await this.billingTickerService.stop(
        pipeline.roomId,
        pipeline.speakerId,
        listenerId,
        TranslationUsageEndReason.SERVICE_ERROR,
      );
    }
    await teardown;
  }

  /** Closes the engine session, leaves the LiveKit room, and clears all in-memory/Redis state (T030). */
  private async teardownPipeline(pipeline: ActivePipeline): Promise<void> {
    const { key, roomId, speakerId } = pipeline;
    if (this.pipelines.get(key) !== pipeline) return;
    this.pipelines.delete(key);
    this.tellSpeaker(speakerId);
    clearTimeout(pipeline.graceTimer);
    pipeline.graceTimer = undefined;

    const listenerIds = [...pipeline.targets.values()].flatMap((target) => [
      ...target.listenerIds,
      ...target.pendingListenerIds,
    ]);
    this.stopVoices(pipeline);
    const closing = Promise.all([
      pipeline.session.close(),
      pipeline.audio.close(),
    ]).catch((error: unknown) => {
      this.logger.error(
        `Pipeline teardown failed for ${key}: ${(error as Error).message}`,
      );
    });

    if (this.pipelinesOf(roomId, speakerId).length === 0) {
      await this.translationStateService.deleteSubscriptions(roomId, speakerId);
      await this.translationStateService.releaseOwnership(
        roomId,
        speakerId,
        this.instanceId,
      );
    } else {
      for (const listenerId of listenerIds) {
        await this.translationStateService.removeSubscriber(
          roomId,
          speakerId,
          listenerId,
        );
      }
    }
    await closing;
  }
}
