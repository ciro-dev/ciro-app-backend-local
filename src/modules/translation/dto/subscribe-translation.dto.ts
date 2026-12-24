import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
} from 'class-validator';
import {
  BCP47_PATTERN,
  TRANSLATION_MODES,
  TRANSLATION_ROOM_ID_PATTERN,
  type TranslationMode,
} from './translation-fields';

export class SubscribeTranslationDto {
  /** Chat room (call) the speaker and listener share. */
  @IsNotEmpty()
  @Matches(TRANSLATION_ROOM_ID_PATTERN, {
    message: 'id not allowed',
  })
  roomId: string;

  /** LiveKit/user identity of the speaker to translate. */
  @IsNotEmpty()
  @IsString()
  speakerId: string;

  /** BCP-47 language code the listener wants captions in (FR-002). */
  @IsNotEmpty()
  @IsString()
  @Matches(BCP47_PATTERN, {
    message: 'targetLanguage must be a valid BCP-47 language code',
  })
  targetLanguage: string;

  /** Left out by app versions without voice mode: `captions`. */
  @IsOptional()
  @IsIn(TRANSLATION_MODES)
  mode?: TranslationMode;
}
