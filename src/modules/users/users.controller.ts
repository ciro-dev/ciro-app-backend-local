import {
  Controller,
  Delete,
  Get,
  Post,
  Put,
  Body,
  Param,
  UseGuards,
  Request,
  HttpCode,
  HttpStatus,
  BadRequestException,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { UsersService } from './users.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { requireRealPicture } from '../../common/files/upload-options';
import { SyncContactsDto } from './dto/sync-contacts.dto';
import { UpdateMeDto } from './dto/update-me.dto';
import { ChangeCiroIdDto } from './dto/change-ciro-id.dto';
import { UpdatePrivacyDto } from './dto/update-privacy.dto';
import { UpdateNotificationSettingsDto } from './dto/update-notification-settings.dto';
import { avatarUploadOptions } from './avatar-storage';
import type { AuthedRequest } from '../../common/types/authed-request';

@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  /**
   * GET /users/me
   *
   * Returns the logged-in user's own profile. Secrets (password, tokens,
   * payment customer id) and internal lists are never included.
   *
   * Protected: requires a valid JWT (logged-in users only).
   */
  @UseGuards(JwtAuthGuard)
  @Get('me')
  async getMe(@Request() req: AuthedRequest) {
    const user = await this.usersService.getMe(req.user.userId);
    return { message: 'Current user retrieved.', data: user };
  }

  /**
   * PUT /users/me
   *
   * Updates the logged-in user's editable profile fields (name, bio,
   * avatarUrl, email, language) and returns the updated profile, same shape as
   * GET /users/me. Any other field in the body is rejected with 400.
   *
   * Protected: requires a valid JWT (logged-in users only).
   */
  @UseGuards(JwtAuthGuard)
  @Put('me')
  async updateMe(@Request() req: AuthedRequest, @Body() dto: UpdateMeDto) {
    const user = await this.usersService.updateMe(req.user.userId, dto);
    return { message: 'Profile updated.', data: user };
  }

  /**
   * PUT /users/me/ciro-id
   *
   * Changes the logged-in user's ciroId, at most once every 15 days, and
   * returns the updated profile (same shape as GET /users/me). Uppercase
   * letters become lowercase. 409 `CIRO_ID_CHANGE_TOO_SOON` (with
   * `data.nextChangeAt`) or `CIRO_ID_TAKEN`.
   *
   * Protected: requires a valid JWT (logged-in users only).
   */
  @UseGuards(JwtAuthGuard)
  @Put('me/ciro-id')
  async changeCiroId(
    @Request() req: AuthedRequest,
    @Body() dto: ChangeCiroIdDto,
  ) {
    const user = await this.usersService.changeCiroId(
      req.user.userId,
      dto.ciroId,
    );
    return { message: 'Ciro ID updated.', data: user };
  }

  /**
   * GET /users/ciro-id/:ciroId
   *
   * Finds a user by ciroId (any letter case) and returns their public
   * profile: _id, name, ciroId, avatarUrl and bio. Their privacy settings
   * apply to the photo and bio. 404 if there is no such user or either user
   * blocked the other.
   *
   * Protected: requires a valid JWT (logged-in users only).
   */
  @UseGuards(JwtAuthGuard)
  @Get('ciro-id/:ciroId')
  async getByCiroId(
    @Request() req: AuthedRequest,
    @Param('ciroId') ciroId: string,
  ) {
    const user = await this.usersService.getByCiroId(req.user.userId, ciroId);
    return { message: 'User retrieved.', data: user };
  }

  /**
   * GET /users/ciro-id/:ciroId/:code
   *
   * Opens a profile link (a scanned QR code): `profileLink` ends with
   * `/u/:ciroId/:code`. Same response as GET /users/ciro-id/:ciroId, and also
   * 404 once the user has changed the ciroId the link was made for, even if
   * someone else has that ciroId now.
   *
   * Protected: requires a valid JWT (logged-in users only).
   */
  @UseGuards(JwtAuthGuard)
  @Get('ciro-id/:ciroId/:code')
  async getByProfileLink(
    @Request() req: AuthedRequest,
    @Param('ciroId') ciroId: string,
    @Param('code') code: string,
  ) {
    const user = await this.usersService.getByCiroId(
      req.user.userId,
      ciroId,
      code,
    );
    return { message: 'User retrieved.', data: user };
  }

  /**
   * POST /users/me/avatar
   *
   * Multipart upload, field `file`: JPEG, PNG, WebP or HEIC, at most 5 MB.
   * Stores it under `/uploads/avatars/`, sets it as the avatar, deletes the
   * previous uploaded avatar, and returns the profile (same shape as
   * GET /users/me). To remove the avatar, send `avatarUrl: ""` to PUT /users/me.
   *
   * Protected: requires a valid JWT (logged-in users only).
   */
  @UseGuards(JwtAuthGuard)
  @Post('me/avatar')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor('file', avatarUploadOptions))
  async uploadAvatar(
    @Request() req: AuthedRequest,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('No file provided');
    await requireRealPicture(file);
    const user = await this.usersService.setAvatar(
      req.user.userId,
      file.filename,
    );
    return { message: 'Avatar updated.', data: user };
  }

  /**
   * GET /users/me/privacy
   *
   * Who may see the user's last seen, profile photo, about and status:
   * `everyone`, `contacts` or `nobody` each.
   *
   * Protected: requires a valid JWT (logged-in users only).
   */
  @UseGuards(JwtAuthGuard)
  @Get('me/privacy')
  async getPrivacy(@Request() req: AuthedRequest) {
    const privacy = await this.usersService.getPrivacy(req.user.userId);
    return { message: 'Privacy settings retrieved.', data: privacy };
  }

  /**
   * PUT /users/me/privacy
   *
   * Changes only the keys sent (lastSeen, profilePhoto, about, status) and
   * returns all four.
   *
   * Protected: requires a valid JWT (logged-in users only).
   */
  @UseGuards(JwtAuthGuard)
  @Put('me/privacy')
  async updatePrivacy(
    @Request() req: AuthedRequest,
    @Body() dto: UpdatePrivacyDto,
  ) {
    const privacy = await this.usersService.updatePrivacy(req.user.userId, dto);
    return { message: 'Privacy settings updated.', data: privacy };
  }

  /**
   * GET /users/me/notification-settings
   *
   * Push switches: messages, calls, status, app (true = on).
   *
   * Protected: requires a valid JWT (logged-in users only).
   */
  @UseGuards(JwtAuthGuard)
  @Get('me/notification-settings')
  async getNotificationSettings(@Request() req: AuthedRequest) {
    const settings = await this.usersService.getNotificationSettings(
      req.user.userId,
    );
    return { message: 'Notification settings retrieved.', data: settings };
  }

  /**
   * PUT /users/me/notification-settings
   *
   * Changes only the switches sent and returns all four.
   *
   * Protected: requires a valid JWT (logged-in users only).
   */
  @UseGuards(JwtAuthGuard)
  @Put('me/notification-settings')
  async updateNotificationSettings(
    @Request() req: AuthedRequest,
    @Body() dto: UpdateNotificationSettingsDto,
  ) {
    const settings = await this.usersService.updateNotificationSettings(
      req.user.userId,
      dto,
    );
    return { message: 'Notification settings updated.', data: settings };
  }

  /**
   * POST /users/sync-contacts
   *
   * Accepts a list of phone numbers from the device's contact book.
   * Returns only the subset of those numbers that are registered app users,
   * with safe public profile fields only.
   *
   * Protected: requires a valid JWT (logged-in users only).
   */
  @UseGuards(JwtAuthGuard)
  @Post('sync-contacts')
  @HttpCode(HttpStatus.OK)
  async syncContacts(
    @Request() req: AuthedRequest,
    @Body() dto: SyncContactsDto,
  ) {
    const registeredContacts = await this.usersService.syncContacts(
      req.user.userId,
      dto.phoneNumbers,
    );

    return {
      message: `Found ${registeredContacts.length} registered contact(s).`,
      data: registeredContacts,
    };
  }

  /**
   * Deletes the numbers of the caller's address book: they turned contact
   * sync off. From then on nobody counts as their contact, so everything they
   * show only to contacts is hidden.
   */
  @UseGuards(JwtAuthGuard)
  @Delete('me/contacts')
  async deleteContacts(@Request() req: AuthedRequest) {
    await this.usersService.deleteContacts(req.user.userId);
    return { message: 'Contacts deleted.', data: null };
  }
}
