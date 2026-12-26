import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { configureApp } from './configure-app';

@Module({})
class EmptyModule {}

describe('configureApp', () => {
  it('lets a slow phone finish an upload of 10 minutes', async () => {
    const app = await NestFactory.create<NestExpressApplication>(EmptyModule, {
      logger: false,
    });
    configureApp(app);

    const server = app.getHttpServer();
    expect(server.requestTimeout).toBeGreaterThan(10 * 60 * 1000);
    // Node swaps the two limits when this one is higher.
    expect(server.headersTimeout).toBeLessThan(server.requestTimeout);
    await app.close();
  });
});
