import { resolve } from 'path';
import { chatFilePath } from './chat-media';

const NAME = '3f0e4c1a-7b5d-4e2f-9a6b-0c1d2e3f4a5b.jpg';

describe('chatFilePath', () => {
  it('finds a file that the chat upload stored', () => {
    expect(chatFilePath(`/uploads/${NAME}`)).toBe(resolve('uploads', NAME));
  });

  it.each([
    undefined,
    '',
    { $ne: null },
    `/uploads/avatars/${NAME}`,
    `/uploads/reels/videos/${NAME}`,
    `/uploads/../${NAME}`,
    `/uploads/${NAME}/../../package.json`,
    `/uploads/${NAME.toUpperCase()}`,
    `https://example.test/uploads/${NAME}`,
    '/uploads/car-model.png',
  ])('refuses everything else: %j', (url) => {
    expect(chatFilePath(url)).toBeNull();
  });
});
