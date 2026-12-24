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

export class ChangeTargetLanguageDto {
  /** Chat room (call) the speaker and listener share. */
  @IsNotEmpty()
  @Matches(TRANSLATION_ROOM_ID_PATTERN, {
    message: 'id not allowed',
  })
  roomId: string;

  /** LiveKit/user identity of the speaker being translated. */
  @IsNotEmpty()
  @IsString()
  speakerId: string;

  /** New BCP-47 target language for this listener (FR-002). */
  @IsNotEmpty()
  @IsString()
  @Matches(BCP47_PATTERN, {
    message: 'targetLanguage must be a valid BCP-47 language code',
  })
  targetLanguage: string;

  /** Switches between text and voice during the call. Left out: `captions`. */
  @IsOptional()
  @IsIn(TRANSLATION_MODES)
  mode?: TranslationMode;
}
