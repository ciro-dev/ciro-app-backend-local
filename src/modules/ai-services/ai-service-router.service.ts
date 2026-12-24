import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AI_SERVICE_RULES,
  AI_SERVICES,
  type AiService,
} from './ai-services.catalog';
import { AiServicesRepository } from './ai-services.repository';
import type { AiServiceConfig } from './schemas/ai-service-config.schema';

const CACHE_MS = 30_000;
/** With MongoDB unreachable, a read hangs for longer than a user would wait. */
const MAX_WAIT_MS = 2_000;

/** What one session, or one reel, runs on. */
export interface AiServiceChoice {
  service: AiService;
  option: string;
  /** Runs when `option` fails. Always `null` for a test user. */
  fallback: string | null;
  isTestUser: boolean;
}

/**
 * Decides which option a service runs on. Resolve once, when a session starts:
 * a running call keeps its model until it ends.
 */
@Injectable()
export class AiServiceRouter implements OnModuleInit {
  private readonly logger = new Logger(AiServiceRouter.name);
  private configs = new Map<AiService, AiServiceConfig>();
  private loadedAt = -Infinity;
  private loading?: Promise<void>;

  constructor(
    private readonly repository: AiServicesRepository,
    private readonly config: ConfigService,
  ) {}

  /** Creates the missing records. A server without MongoDB runs on defaults. */
  async onModuleInit(): Promise<void> {
    try {
      await Promise.all(
        AI_SERVICES.map((service) =>
          this.repository.createMissing(service, this.firstOption(service)),
        ),
      );
    } catch (error) {
      this.logger.error(
        `Could not create the AI service records: ${(error as Error).message}`,
      );
    }
  }

  async resolve(service: AiService, userId: string): Promise<AiServiceChoice> {
    await this.refresh();
    const config = this.configs.get(service);
    const testOption = config?.testUsers.includes(userId)
      ? config.testOption
      : null;
    return {
      service,
      option: testOption ?? config?.option ?? this.firstOption(service),
      fallback: testOption ? null : (config?.fallback ?? null),
      isTestUser: testOption !== null,
    };
  }

  /** Makes a change count at once on this server. Others follow in 30 seconds. */
  forget(): void {
    this.loadedAt = -Infinity;
  }

  private async refresh(): Promise<void> {
    if (Date.now() - this.loadedAt < CACHE_MS) return;
    this.loading ??= this.load().finally(() => (this.loading = undefined));
    let timer: NodeJS.Timeout | undefined;
    const tooLong = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, MAX_WAIT_MS);
    });
    await Promise.race([this.loading, tooLong]);
    clearTimeout(timer);
  }

  private async load(): Promise<void> {
    // Before the read, so `forget` during it is not lost.
    this.loadedAt = Date.now();
    try {
      const configs = await this.repository.findAll();
      this.configs = new Map(configs.map((c) => [c.service, c]));
    } catch (error) {
      this.logger.error(
        `Could not read the AI service records, using the last known ones: ${(error as Error).message}`,
      );
    }
  }

  /**
   * The option of a new record. `MODERATION_PROVIDER` is only read here: once
   * a server has started with this version, it can be removed from its
   * environment.
   */
  private firstOption(service: AiService): string {
    const rules = AI_SERVICE_RULES[service];
    if (service !== 'reels_moderation') return rules.default;
    if (this.config.get<string>('NODE_ENV') === 'production') {
      return rules.default;
    }
    const current = this.config.get<string>('MODERATION_PROVIDER');
    return current && rules.options.includes(current) ? current : 'stub';
  }
}
