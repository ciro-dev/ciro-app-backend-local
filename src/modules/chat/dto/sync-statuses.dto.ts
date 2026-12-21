import { ArrayMaxSize, IsArray, IsNotEmpty, IsString } from 'class-validator';

/** Body of `POST /chat/messages/sync-statuses`. */
export class SyncStatusesDto {
  @IsNotEmpty()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  clientMessageIds: string[];
}
