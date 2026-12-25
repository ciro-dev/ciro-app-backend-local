import {
  IsString,
  IsNotEmpty,
  IsArray,
  ArrayMinSize,
  IsOptional,
} from 'class-validator';
import { IsOwnUpload } from '../../../common/files/own-upload.decorator';

export class CreateGroupDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  /**
   * Phone numbers of initial participants (creator is added automatically).
   * Must have at least 1 other participant.
   */
  @IsArray()
  @ArrayMinSize(1, {
    message: 'A group must have at least 1 other participant.',
  })
  @IsString({ each: true })
  participants: string[];

  /** The `fileUrl` that `POST /chat/upload` returned. */
  @IsOptional()
  @IsOwnUpload()
  avatarUrl?: string;
}

/** Body of `PATCH /chat/group/:roomId`: only the fields sent are changed. */
export class UpdateGroupDto {
  @IsOptional()
  @IsString()
  name?: string;

  /** The `fileUrl` that `POST /chat/upload` returned, or "" for no picture. */
  @IsOptional()
  @IsOwnUpload()
  avatarUrl?: string;
}

export class AddParticipantsDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'Provide at least 1 phone number to add.' })
  @IsString({ each: true })
  phoneNumbersToAdd: string[];
}

export class RemoveParticipantDto {
  @IsString()
  @IsNotEmpty()
  phoneNumberToRemove: string;
}
