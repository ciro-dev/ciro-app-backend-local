import {
  ArrayMaxSize,
  IsArray,
  IsMongoId,
  IsNotEmpty,
  IsOptional,
  IsString,
} from 'class-validator';

/**
 * Body of `POST /chat/messages/delivered`. Same fields as the socket's
 * `MarkDeliveredDto`, but stricter: over HTTP a bad room id must be a 400,
 * not a Mongo CastError (500). Send `clientMessageIds`, or one
 * `clientMessageId` as it comes in the push `data`.
 */
export class MarkDeliveredHttpDto {
  @IsMongoId()
  chatRoomId: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  clientMessageId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  clientMessageIds?: string[];
}
