import { IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class DeleteForEveryoneDto {
  @IsNotEmpty()
  @IsString()
  clientMessageId: string;

  /**
   * Ignored for routing: the broadcast goes to the room stored on the deleted
   * message. Accepted so older/newer clients that send it are not rejected.
   */
  @IsOptional()
  @IsString()
  chatRoomId?: string;
}
