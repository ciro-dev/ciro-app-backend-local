import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { IsOwnUpload } from './own-upload.decorator';

class Dto {
  @IsOwnUpload()
  url: string;
}

const check = (url: unknown) => {
  const dto = plainToInstance(Dto, { url });
  return validateSync(dto).length === 0 ? dto.url : 'refused';
};

describe('IsOwnUpload', () => {
  it.each([
    ['/uploads/a-1.jpg', '/uploads/a-1.jpg'],
    ['/uploads/reels/thumbs/a_1.png', '/uploads/reels/thumbs/a_1.png'],
    ['', ''],
    // Only the path stays, so this can never open the other website.
    ['https://evil.example.test/uploads/a.jpg', '/uploads/a.jpg'],
  ])('takes %j as %j', (url, stored) => {
    expect(check(url)).toBe(stored);
  });

  it.each([
    'https://evil.example.test/a.jpg',
    'https://evil.example.test/?x=/uploads/a.jpg',
    '//evil.example.test/uploads/a.jpg',
    '/uploads/../.env',
    '/uploads/a.jpg?next=https://evil.example.test',
    '/uploads/',
    'uploads/a.jpg',
    'file:///uploads/a.jpg',
    7,
    null,
    { path: '/uploads/a.jpg' },
  ])('refuses %j', (url) => {
    expect(check(url)).toBe('refused');
  });
});
