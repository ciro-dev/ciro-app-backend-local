import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiServiceChecks } from './ai-service-checks.service';
import { AiServiceRouter } from './ai-service-router.service';
import {
  AI_SERVICES,
  allowedOptions,
  isAiService,
  type AiService,
} from './ai-services.catalog';
import { AiServicesRepository, settingsOf } from './ai-services.repository';
import type { UpdateAiServiceDto } from './dto/ai-services.dto';
import type { AiServiceConfig } from './schemas/ai-service-config.schema';

const OPTION_FIELDS = ['option', 'fallback', 'testOption'] as const;

/** What super admins do with the AI services (Task 6). */
@Injectable()
export class AiServicesAdminService {
  constructor(
    private readonly repository: AiServicesRepository,
    private readonly router: AiServiceRouter,
    private readonly checks: AiServiceChecks,
    private readonly config: ConfigService,
  ) {}

  async list() {
    const configs = await this.repository.findAll();
    const byService = new Map(configs.map((c) => [c.service, c]));
    return AI_SERVICES.flatMap((service) => {
      const config = byService.get(service);
      return config ? [this.view(config)] : [];
    });
  }

  async update(name: string, change: UpdateAiServiceDto, adminId: string) {
    const service = this.service(name);
    const before = await this.current(service);
    if (before.version !== change.version) this.refuseOldVersion(before);

    const after = settingsOf(before);
    if (change.option !== undefined) after.option = change.option;
    if (change.fallback !== undefined) after.fallback = change.fallback;
    if (change.testOption !== undefined) after.testOption = change.testOption;
    if (change.testUsers !== undefined) {
      after.testUsers = [...new Set(change.testUsers)];
    }

    const allowed = allowedOptions(service, this.isProduction);
    const toCheck = new Set<string>();
    for (const field of OPTION_FIELDS) {
      const option = after[field];
      if (option === null || option === before[field]) continue;
      if (!allowed[field].includes(option)) {
        throw new BadRequestException(
          `${field} of ${service} can't be ${option}. Allowed: ${allowed[field].join(', ')}`,
        );
      }
      toCheck.add(option);
    }
    if (after.fallback === after.option) {
      throw new BadRequestException('fallback must differ from option');
    }

    // An option that doesn't work here must not reach anyone.
    const reasons = await Promise.all(
      [...toCheck].map((option) => this.checks.run(service, option)),
    );
    const failed = [...toCheck].flatMap((option, i) =>
      reasons[i] ? [`${option}: ${reasons[i]}`] : [],
    );
    if (failed.length > 0) {
      throw new UnprocessableEntityException(
        `The live check failed. ${failed.join('. ')}`,
      );
    }

    const saved = await this.repository.update(before, after, adminId);
    if (!saved) this.refuseOldVersion(await this.current(service));
    this.router.forget();
    return this.view(saved);
  }

  async check(name: string, option: string) {
    const service = this.service(name);
    const { testOption: allowed } = allowedOptions(service, this.isProduction);
    if (!allowed.includes(option)) {
      throw new BadRequestException(
        `${option} is not an option of ${service}. Allowed: ${allowed.join(', ')}`,
      );
    }
    const start = Date.now();
    const reason = await this.checks.run(service, option);
    return {
      service,
      option,
      ok: reason === null,
      reason,
      tookMs: Date.now() - start,
    };
  }

  async history(name: string, limit: number) {
    const service = this.service(name);
    const changes = await this.repository.findHistory(service, limit);
    return changes.map((change) => ({
      service,
      version: change.version,
      changedBy: String(change.changedBy),
      changedAt: change.changedAt,
      before: settingsOf(change.before),
      after: settingsOf(change.after),
    }));
  }

  private get isProduction(): boolean {
    return this.config.get<string>('NODE_ENV') === 'production';
  }

  private service(name: string): AiService {
    if (!isAiService(name)) {
      throw new NotFoundException(`There is no AI service ${name}`);
    }
    return name;
  }

  private async current(service: AiService): Promise<AiServiceConfig> {
    const config = await this.repository.findOne(service);
    if (!config) throw new NotFoundException(`${service} has no record yet`);
    return config;
  }

  private refuseOldVersion(config: AiServiceConfig): never {
    throw new ConflictException(
      `${config.service} was changed by someone else. Read it again: the version is now ${config.version}`,
    );
  }

  private view(config: AiServiceConfig) {
    return {
      service: config.service,
      ...settingsOf(config),
      version: config.version,
      updatedBy: config.updatedBy ? String(config.updatedBy) : null,
      updatedAt: config.updatedAt,
      allowed: allowedOptions(config.service, this.isProduction),
    };
  }
}
