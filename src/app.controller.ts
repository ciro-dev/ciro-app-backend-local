import {
  Controller,
  Get,
  Inject,
  ParseEnumPipe,
  Query,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import Redis from 'ioredis';
import { Connection } from 'mongoose';
import { AppService } from './app.service';

/** Shorter than the 5 seconds that Docker's health check waits. */
const HEALTH_TIMEOUT_MS = 3000;

enum AppPlatform {
  ios = 'ios',
  android = 'android',
}

@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    @InjectConnection() private readonly mongo: Connection,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
  ) {}

  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  /** 503 while MongoDB or Redis does not answer: nothing works without them. */
  @Get('health')
  async health() {
    const [mongodb, redis] = await Promise.all([
      answers(this.mongo.db?.command({ ping: 1 })),
      answers(this.redis.ping()),
    ]);
    if (!mongodb || !redis) {
      throw new ServiceUnavailableException({
        message: 'A database does not answer',
        error: 'UNHEALTHY',
        data: { mongodb, redis },
      });
    }
    return { status: 'ok', timestamp: new Date().toISOString() };
  }

  /**
   * The oldest build of the app that this server still works with. An older
   * one shows a page that leads to the store. 0 allows all. No login: an old
   * app may not be able to log in.
   */
  @Get('app/version')
  version(
    @Query('platform', new ParseEnumPipe(AppPlatform)) platform: AppPlatform,
  ) {
    const { env } = process;
    const [minimum, storeUrl] =
      platform === AppPlatform.ios
        ? [env.MIN_APP_BUILD_IOS, env.REELS_IOS_STORE_URL]
        : [env.MIN_APP_BUILD_ANDROID, env.REELS_ANDROID_STORE_URL];
    return { minimumBuild: Number(minimum) || 0, storeUrl: storeUrl || null };
  }
}

/** Both clients queue commands while they reconnect, so a wait needs an end. */
async function answers(ping: Promise<unknown> | undefined): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), HEALTH_TIMEOUT_MS);
  });
  const answer = Promise.resolve(ping).then(
    (reply) => reply !== undefined,
    () => false,
  );
  try {
    return await Promise.race([answer, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
