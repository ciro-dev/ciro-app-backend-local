import { NoFilesInterceptor } from '@nestjs/platform-express';

/**
 * Payment providers post their callbacks as form data. Nest's own parsers
 * read urlencoded and JSON bodies; this reads multipart text fields and
 * refuses files. The limits keep a callback small.
 */
export const ProviderCallbackInterceptor = NoFilesInterceptor({
  limits: { fields: 64, fieldNameSize: 100, fieldSize: 8 * 1024, parts: 64 },
});
