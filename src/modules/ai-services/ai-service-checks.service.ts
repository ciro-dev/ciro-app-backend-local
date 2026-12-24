import { Injectable } from '@nestjs/common';
import type { AiService } from './ai-services.catalog';

const CHECK_TIMEOUT_MS = 20_000;

/** Runs an option for real, for a moment. Rejects with the reason it failed. */
export type AiServiceCheck = (option: string) => Promise<void>;

/**
 * The live check of each service. The module that owns a service registers it,
 * so this module depends on none of them.
 */
@Injectable()
export class AiServiceChecks {
  private readonly checks = new Map<AiService, AiServiceCheck>();

  register(services: readonly AiService[], check: AiServiceCheck): void {
    for (const service of services) this.checks.set(service, check);
  }

  /** Returns why the option failed, or `null` when it works. */
  async run(service: AiService, option: string): Promise<string | null> {
    const check = this.checks.get(service);
    if (!check) return `No check is registered for ${service}`;

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('No answer in 20 seconds')),
        CHECK_TIMEOUT_MS,
      );
    });
    try {
      await Promise.race([check(option), timeout]);
      return null;
    } catch (error) {
      return (error as Error).message;
    } finally {
      clearTimeout(timer);
    }
  }
}
