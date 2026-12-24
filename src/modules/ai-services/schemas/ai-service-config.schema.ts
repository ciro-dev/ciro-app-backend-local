import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { AI_SERVICES, type AiService } from '../ai-services.catalog';

export type AiServiceConfigDocument = HydratedDocument<AiServiceConfig>;

/** Which option one AI service runs on. One record per service. */
@Schema({ collection: 'ai_service_configs', timestamps: true })
export class AiServiceConfig {
  @Prop({ type: String, enum: AI_SERVICES, required: true, unique: true })
  service: AiService;

  /** For everyone except the test users. */
  @Prop({ type: String, required: true })
  option: string;

  /** Runs when `option` fails, for that session only. */
  @Prop({ type: String, default: null })
  fallback: string | null;

  /** For the test users. They get no fallback, so they see the real error. */
  @Prop({ type: String, default: null })
  testOption: string | null;

  /** User IDs. */
  @Prop({ type: [String], default: [] })
  testUsers: string[];

  /** Goes up with every change, so two admins can't overwrite each other. */
  @Prop({ type: Number, required: true, default: 1 })
  version: number;

  /** The super admin who made the last change. Empty until the first one. */
  @Prop({ type: Types.ObjectId, ref: 'User', default: null })
  updatedBy: Types.ObjectId | null;

  createdAt?: Date;
  updatedAt?: Date;
}

export const AiServiceConfigSchema =
  SchemaFactory.createForClass(AiServiceConfig);
