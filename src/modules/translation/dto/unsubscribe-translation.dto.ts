import { IsMongoId, IsNotEmpty, IsString, Matches } from 'class-validator';
import { TRANSLATION_ROOM_ID_PATTERN } from './change-target-language.dto';

export class UnsubscribeTranslationDto {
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
}
