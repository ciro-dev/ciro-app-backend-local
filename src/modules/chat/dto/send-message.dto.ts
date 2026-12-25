import {
  IsString,
  IsNotEmpty,
  IsMongoId,
  IsOptional,
  IsEnum,
  IsObject,
} from 'class-validator';
import { Transform } from 'class-transformer';
import {
  IsOwnUpload,
  ownUploadPath,
} from '../../../common/files/own-upload.decorator';
import { MessageType } from '../schemas/message.schema';

/** The app opens the thumbnail by itself, so the same rule as for `fileUrl`. */
function withOwnThumbnail(metadata: unknown): unknown {
  if (typeof metadata !== 'object' || metadata === null) return metadata;
  if (!('thumbnailUrl' in metadata)) return metadata;
  return {
    ...metadata,
    thumbnailUrl: ownUploadPath(metadata.thumbnailUrl) ?? '',
  };
}

export class SendMessageDto {
  @IsNotEmpty()
  @IsMongoId()
  chatRoomId: string;

  /**
   * Text body. Optional for file/image/voice messages where content can be
   * an empty string or a caption. Required only for text type.
   */
  @IsOptional()
  @IsString()
  content?: string;

  @IsNotEmpty()
  @IsString()
  clientMessageId: string;

  @IsOptional()
  @IsEnum(MessageType)
  type?: MessageType;

  /**
   * Relative URL returned by POST /chat/upload.
   * Must be present for image, file, and voice_note types.
   */
  @IsOptional()
  @IsOwnUpload()
  fileUrl?: string;

  /**
   * Flexible metadata bag:
   *   { fileName, fileSize, mimeType }  for image/file
   *   { contactName, contactPhone }     for contact
   *   { duration }                      for voice_note
   * A `thumbnailUrl` that is not a file on this server is emptied.
   */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => withOwnThumbnail(value))
  @IsObject()
  metadata?: Record<string, unknown>;
}
