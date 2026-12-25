import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { join } from 'path';
import { mkdirSync } from 'fs';
import { RedisIoAdapter } from './common/adapters/redis-io.adapter';
import { configureApp } from './configure-app';

async function bootstrap() {
  // Ensure the uploads directory exists before accepting requests.
  mkdirSync(join(process.cwd(), 'uploads'), { recursive: true });

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });

  // Configure WebSocket Redis Adapter
  const redisIoAdapter = new RedisIoAdapter(app);
  app.useWebSocketAdapter(redisIoAdapter);

  configureApp(app);

  const port = process.env.PORT || 3000;
  await app.listen(port, '0.0.0.0');
  console.log(`🚀 Chat API is running on: http://localhost:${port}`);
}
void bootstrap();
