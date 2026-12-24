import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { BaseRepository } from '../../../common/repositories/base.repository';
import type { AiService } from '../../ai-services/ai-services.catalog';
import type { TranslationMode } from '../dto/translation-fields';
import {
  TranslationUsage,
  TranslationUsageDocument,
  TranslationUsageEndReason,
} from '../schemas/translation-usage.schema';

export interface StartSessionInput {
  /** Whose balance the session uses. */
  listenerId: string;
  /** Both absent for talk and translate. */
  roomId?: string;
  speakerId?: string;
  targetLanguage: string;
  service: AiService;
  option: string;
  mode: TranslationMode;
}

export interface FlushConsumptionInput {
  /** Absolute total seconds consumed so far (authoritative, not a delta). */
  secondsConsumed: number;
  targetLanguage: string;
  interimDelta: number;
  finalDelta: number;
  detectedSourceLanguages: string[];
}

export interface SessionEnd {
  endReason: TranslationUsageEndReason;
  usedFallback?: boolean;
}

export type AbandonedSession = Pick<
  TranslationUsage,
  'listenerId' | 'secondsConsumed'
> & { _id: Types.ObjectId };

@Injectable()
export class TranslationUsageRepository extends BaseRepository<TranslationUsageDocument> {
  constructor(
    @InjectModel(TranslationUsage.name)
    private readonly translationUsageModel: Model<TranslationUsageDocument>,
  ) {
    super(translationUsageModel);
  }

  /** Creates the audit record for a newly opened listener session. */
  async startSession(
    input: StartSessionInput,
  ): Promise<TranslationUsageDocument> {
    return this.create({
      ...input,
      listenerId: new Types.ObjectId(input.listenerId),
      detectedSourceLanguages: [],
      secondsConsumed: 0,
      interimCount: 0,
      finalCount: 0,
      startedAt: new Date(),
    });
  }

  /**
   * Periodic / final atomic flush of consumption (FR-026, SC-013).
   * `secondsConsumed` is written as an absolute value (the billing ticker
   * already tracks the running total); counts are incremented.
   */
  async flushConsumption(
    sessionId: string,
    input: FlushConsumptionInput,
  ): Promise<void> {
    await this.updateOne(
      { _id: new Types.ObjectId(sessionId) },
      {
        $set: {
          secondsConsumed: input.secondsConsumed,
          targetLanguage: input.targetLanguage,
        },
        $inc: {
          interimCount: input.interimDelta,
          finalCount: input.finalDelta,
        },
        $addToSet: {
          detectedSourceLanguages: { $each: input.detectedSourceLanguages },
        },
      },
    );
  }

  /** Marks the session ended (no further billing after this point — FR-026). */
  async finalizeSession(
    sessionId: string,
    { endReason, usedFallback }: SessionEnd,
  ): Promise<void> {
    await this.updateOne(
      { _id: new Types.ObjectId(sessionId) },
      {
        $set: {
          endedAt: new Date(),
          endReason,
          ...(usedFallback === undefined ? {} : { usedFallback }),
        },
      },
    );
  }

  /**
   * Sessions that never ended and saved nothing since `before`. Records
   * without a service are older, and were charged while they ran.
   */
  async findAbandoned(before: Date, limit = 100): Promise<AbandonedSession[]> {
    return this.translationUsageModel
      .find({
        endedAt: { $exists: false },
        updatedAt: { $lt: before },
        service: { $exists: true },
      })
      .select('listenerId secondsConsumed')
      .sort({ updatedAt: 1 })
      .limit(limit)
      .lean()
      .exec();
  }

  /** Call sessions not yet finalized for a listener (`GET /translation/sessions/active`, contracts/rest-endpoints.md). */
  async findActiveSessions(
    listenerId: string,
  ): Promise<
    Pick<
      TranslationUsage,
      | 'roomId'
      | 'speakerId'
      | 'targetLanguage'
      | 'startedAt'
      | 'secondsConsumed'
    >[]
  > {
    return this.translationUsageModel
      .find({
        listenerId: new Types.ObjectId(listenerId),
        endedAt: { $exists: false },
        roomId: { $exists: true },
      })
      .select('roomId speakerId targetLanguage startedAt secondsConsumed')
      .lean()
      .exec();
  }
}
