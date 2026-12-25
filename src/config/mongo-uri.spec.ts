import { ConfigService } from '@nestjs/config';
import { mongoUri } from './mongo-uri';

describe('mongoUri', () => {
  const NAMES = ['MONGODB_URI', 'MONGODB_URI_REPLICA'] as const;
  const before = { ...process.env };

  beforeEach(() => NAMES.forEach((name) => delete process.env[name]));
  afterAll(() => {
    process.env = before;
  });

  it('uses MONGODB_URI, which docker-compose.yml sets', () => {
    process.env.MONGODB_URI = 'mongodb://new';
    process.env.MONGODB_URI_REPLICA = '';
    expect(mongoUri(new ConfigService())).toBe('mongodb://new');
  });

  it('keeps the database of a server that has the older setting', () => {
    process.env.MONGODB_URI = 'mongodb://new';
    process.env.MONGODB_URI_REPLICA = 'mongodb://old';
    expect(mongoUri(new ConfigService())).toBe('mongodb://old');
  });

  it('names the setting when it is missing', () => {
    expect(() => mongoUri(new ConfigService())).toThrow('MONGODB_URI');
  });
});
