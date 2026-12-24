import { Injectable } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model, Types } from 'mongoose';
import { runInTransaction } from '../ciro-fuel/common/run-in-transaction';
import type { AiService } from './ai-services.catalog';
import {
  AiServiceConfig,
  type AiServiceConfigDocument,
} from './schemas/ai-service-config.schema';
import {
  AiServiceConfigHistory,
  type AiServiceConfigHistoryDocument,
  type AiServiceSettings,
} from './schemas/ai-service-config-history.schema';

export function settingsOf(config: AiServiceSettings): AiServiceSettings {
  return {
    option: config.option,
    fallback: config.fallback ?? null,
    testOption: config.testOption ?? null,
    testUsers: [...config.testUsers],
  };
}

@Injectable()
export class AiServicesRepository {
  constructor(
    @InjectModel(AiServiceConfig.name)
    private readonly configs: Model<AiServiceConfigDocument>,
    @InjectModel(AiServiceConfigHistory.name)
    private readonly history: Model<AiServiceConfigHistoryDocument>,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  /** Adds a record if the service has none. Safe on several servers at once. */
  async createMissing(service: AiService, option: string): Promise<void> {
    await this.configs
      .updateOne(
        { service },
        {
          $setOnInsert: {
            option,
            fallback: null,
            testOption: null,
            testUsers: [],
            version: 1,
            updatedBy: null,
          },
        },
        { upsert: true },
      )
      .exec();
  }

  findAll(): Promise<AiServiceConfig[]> {
    return this.configs.find().lean<AiServiceConfig[]>().exec();
  }

  findOne(service: AiService): Promise<AiServiceConfig | null> {
    return this.configs.findOne({ service }).lean<AiServiceConfig>().exec();
  }

  /**
   * Saves a change and its history entry together. Returns `null` when the
   * record no longer has the version that `before` had.
   */
  async update(
    before: AiServiceConfig,
    after: AiServiceSettings,
    changedBy: string,
  ): Promise<AiServiceConfig | null> {
    const updatedBy = new Types.ObjectId(changedBy);
    return runInTransaction(this.connection, async (session) => {
      const saved = await this.configs
        .findOneAndUpdate(
          { service: before.service, version: before.version },
          { $set: { ...after, updatedBy }, $inc: { version: 1 } },
          { returnDocument: 'after', session },
        )
        .lean<AiServiceConfig>()
        .exec();
      if (!saved) return null;

      await this.history.create(
        [
          {
            service: before.service,
            changedBy: updatedBy,
            changedAt: new Date(),
            version: saved.version,
            before: settingsOf(before),
            after,
          },
        ],
        { session },
      );
      return saved;
    });
  }

  /** Newest first. */
  findHistory(
    service: AiService,
    limit: number,
  ): Promise<AiServiceConfigHistory[]> {
    return this.history
      .find({ service })
      .sort({ version: -1 })
      .limit(limit)
      .lean<AiServiceConfigHistory[]>()
      .exec();
  }
}
