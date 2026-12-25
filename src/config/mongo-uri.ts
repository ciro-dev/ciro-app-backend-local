import type { ConfigService } from '@nestjs/config';

/**
 * The address of the database, for the server and for the scripts.
 * MONGODB_URI_REPLICA is the older name of this setting. It wins, so a server
 * that has both keeps the database it uses today.
 */
export function mongoUri(config: ConfigService): string {
  return (
    config.get<string>('MONGODB_URI_REPLICA') ||
    config.getOrThrow<string>('MONGODB_URI')
  );
}
