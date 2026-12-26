import { ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import type { ServerResponse } from 'http';
import { join } from 'path';
import { isMediaFile } from './common/files/upload-options';
import { GlobalResponseInterceptor } from './common/interceptors/global-response.interceptor';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';

/**
 * Everything the HTTP server does around the modules. main.ts and the server
 * test share it, so the test checks the setup that really runs.
 */
export function configureApp(app: NestExpressApplication): void {
  // Node cuts a request off after 5 minutes, file included. The app gives the
  // upload of a reel 10 minutes, so its own limit must be reached first.
  app.getHttpServer().requestTimeout = 15 * 60 * 1000;

  // Nginx is the only way in, and it adds the caller's address to
  // X-Forwarded-For. Without this every user has Nginx's address and shares
  // one rate limit. Exactly 1: callers can invent the addresses before it.
  app.set('trust proxy', 1);

  // `docker stop` sends SIGTERM. This lets modules close their connections and
  // finish their jobs instead of being cut off.
  app.enableShutdownHooks();

  // EdfaPay posts its callbacks as form data: Nest's urlencoded parser and
  // the routes' ProviderCallbackInterceptor (multipart) read them.

  // 1. Attack surface reduction (HTTP headers). Before the static files, so
  // that they get the headers too: `nosniff` stops a browser from opening an
  // uploaded file as a web page.
  app.use(helmet());

  // Serve /uploads as a static folder so Flutter can fetch media via GET /uploads/<file>.
  app.useStaticAssets(join(process.cwd(), 'uploads'), {
    prefix: '/uploads',
    index: false,
    setHeaders: (res: ServerResponse, path: string) => {
      // The dashboards show these pictures from another address.
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      if (!isMediaFile(path)) {
        res.setHeader('Content-Disposition', 'attachment');
      }
    },
  });

  // 2. Strict CORS
  app.enableCors({
    origin: process.env.FRONTEND_URL || 'http://localhost:3000',
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    credentials: true,
  });

  // 3. Global Validation Pipeline
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // Strips non-whitelisted properties from DTOs
      forbidNonWhitelisted: true, // Rejects raw requests containing unknown properties
      transform: true, // Transforms payloads to class instances
      transformOptions: {
        enableImplicitConversion: true,
      },
    }),
  );

  // 4. Global Interceptors & Filters
  app.useGlobalInterceptors(new GlobalResponseInterceptor());
  app.useGlobalFilters(new GlobalExceptionFilter());

  // NOTE: Rate Limiting with Redis is best configured using ThrottlerModule directly
  // in the AppModule rather than here for better Dependency Injection lifecycle support.
}
