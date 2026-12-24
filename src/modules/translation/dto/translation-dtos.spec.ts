import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ChangeTargetLanguageDto } from './change-target-language.dto';
import { SubscribeTranslationDto } from './subscribe-translation.dto';

// The order matters: the gateway loads both files, and a constant that one
// takes from the other would be undefined in its decorators.
describe.each([
  ['translation:subscribe', SubscribeTranslationDto],
  ['translation:changeLanguage', ChangeTargetLanguageDto],
])('%s payload', (_event, Dto) => {
  const payload = {
    roomId: `call_${'a'.repeat(24)}_${'b'.repeat(24)}`,
    speakerId: 'a'.repeat(24),
    targetLanguage: 'ar-EG',
  };
  const wrongFields = async (changes: object) =>
    (await validate(plainToInstance(Dto, { ...payload, ...changes }))).map(
      (error) => error.property,
    );

  it.each([{}, { mode: 'captions' }, { mode: 'voice' }])(
    'accepts %j',
    async (changes) => {
      await expect(wrongFields(changes)).resolves.toEqual([]);
    },
  );

  it.each([
    ['mode', { mode: 'video' }],
    ['targetLanguage', { targetLanguage: 'not a language' }],
    ['roomId', { roomId: 'room' }],
  ])('refuses a wrong %s', async (field, changes) => {
    await expect(wrongFields(changes)).resolves.toEqual([field]);
  });
});
