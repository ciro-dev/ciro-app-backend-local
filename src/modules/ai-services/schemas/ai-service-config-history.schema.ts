import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { AI_SERVICES, type AiService } from '../ai-services.catalog';

/** The fields an admin can change. */
@Schema({ _id: false })
export class AiServiceSettings {
  @Prop({ type: String, required: true })
  option: string;

  @Prop({ type: String, default: null })
  fallback: string | null;

  @Prop({ type: String, default: null })
  testOption: string | null;

  @Prop({ type: [String], default: [] })
  testUsers: string[];
}
const AiServiceSettingsSchema = SchemaFactory.createForClass(AiServiceSettings);

export type AiServiceConfigHistoryDocument =
  HydratedDocument<AiServiceConfigHistory>;

/** One change of an {@link AiServiceSettings}. Never updated. */
@Schema({ collection: 'ai_service_config_history' })
export class AiServiceConfigHistory {
  @Prop({ type: String, enum: AI_SERVICES, required: true })
  service: AiService;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  changedBy: Types.ObjectId;

  @Prop({ type: Date, required: true })
  changedAt: Date;

  /** The record's version after the change. */
  @Prop({ type: Number, required: true })
  version: number;

  @Prop({ type: AiServiceSettingsSchema, required: true })
  before: AiServiceSettings;

  @Prop({ type: AiServiceSettingsSchema, required: true })
  after: AiServiceSettings;
}

export const AiServiceConfigHistorySchema = SchemaFactory.createForClass(
  AiServiceConfigHistory,
);

AiServiceConfigHistorySchema.index({ service: 1, version: -1 });
