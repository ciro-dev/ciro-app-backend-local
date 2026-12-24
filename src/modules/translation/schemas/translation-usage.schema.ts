import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import type { AiService } from '../../ai-services/ai-services.catalog';
import type { TranslationMode } from '../dto/translation-fields';

/** Reason a translation usage session ended (data-model.md §1.2). */
export enum TranslationUsageEndReason {
  USER_UNSUBSCRIBED = 'user_unsubscribed',
  CREDITS_EXHAUSTED = 'credits_exhausted',
  LEFT_CALL = 'left_call',
  SERVICE_ERROR = 'service_error',
  PIPELINE_TORN_DOWN = 'pipeline_torn_down',
  /** The listener changed to text or to voice. A new session goes on. */
  MODE_CHANGED = 'mode_changed',
  /** Talk and translate: everything was translated. */
  COMPLETED = 'completed',
  /** Talk and translate: the user cancelled, or their connection ended. */
  CANCELLED = 'cancelled',
}

/** A talk and translate request belongs to no call. */
function isInCall(this: TranslationUsage): boolean {
  return this.service !== 'talk_translate';
}

export type TranslationUsageDocument = TranslationUsage & Document;

/**
 * Per-listener, per-session billing/audit record (data-model.md §1.2). In a
 * call, a session is one speaker translated for one listener. In talk and
 * translate it is one press of the button, by the user who pays.
 * Upserted at session start; `secondsConsumed`/counts flushed periodically
 * and finalized with `endedAt`/`endReason` on teardown.
 */
@Schema({ timestamps: true })
export class TranslationUsage {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  listenerId: Types.ObjectId;

  @Prop({ type: String, required: isInCall })
  roomId?: string;

  @Prop({ type: String, required: isInCall })
  speakerId?: string;

  @Prop({ type: String, required: true })
  targetLanguage: string;

  /** Missing on records from before the model could be chosen (Task 9). */
  @Prop({ type: String, required: false })
  service?: AiService;

  /** The option chosen for the session. */
  @Prop({ type: String, required: false })
  option?: string;

  @Prop({ type: String, required: false })
  mode?: TranslationMode;

  /** True when the option broke and its fallback went on. */
  @Prop({ type: Boolean, default: false })
  usedFallback: boolean;

  @Prop({ type: [String], default: [] })
  detectedSourceLanguages: string[];

  @Prop({ type: Number, default: 0, min: 0 })
  secondsConsumed: number;

  @Prop({ type: Number, default: 0, min: 0 })
  interimCount: number;

  @Prop({ type: Number, default: 0, min: 0 })
  finalCount: number;

  @Prop({
    type: String,
    enum: Object.values(TranslationUsageEndReason),
    required: false,
  })
  endReason?: TranslationUsageEndReason;

  @Prop({ type: Date, required: true })
  startedAt: Date;

  @Prop({ type: Date, required: false })
  endedAt?: Date;
}

export const TranslationUsageSchema =
  SchemaFactory.createForClass(TranslationUsage);

TranslationUsageSchema.index({ listenerId: 1, startedAt: -1 });
TranslationUsageSchema.index({ roomId: 1 });
// Finds the sessions that a stopped server left open.
TranslationUsageSchema.index({ endedAt: 1, updatedAt: 1 });
