import { IsMongoId, IsNotEmpty, IsString, Matches } from 'class-validator';
import { BCP47_PATTERN } from './subscribe-translation.dto';

/** A ChatRoom ObjectId, or a 1-to-1 LiveKit call room `call_<callerId>_<receiverId>`. */
export const TRANSLATION_ROOM_ID_PATTERN =
  /^(call_[a-f0-9]{24}_[a-f0-9]{24}|[a-f0-9]{24})$/i;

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
}
