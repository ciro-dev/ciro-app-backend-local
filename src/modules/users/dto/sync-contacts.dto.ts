import { IsArray, IsString, ArrayMaxSize, ArrayMinSize } from 'class-validator';

export const MAX_SYNCED_CONTACTS = 5000;

export class SyncContactsDto {
  /**
   * Array of phone numbers read from the device's contact list.
   * The backend will return which of these belong to registered app users.
   */
  @IsArray({ message: 'phoneNumbers must be an array.' })
  @ArrayMinSize(1, { message: 'phoneNumbers must contain at least 1 number.' })
  @ArrayMaxSize(MAX_SYNCED_CONTACTS)
  @IsString({ each: true, message: 'Each phone number must be a string.' })
  phoneNumbers: string[];
}
