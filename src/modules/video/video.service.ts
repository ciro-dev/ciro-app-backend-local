import { Injectable, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccessToken } from 'livekit-server-sdk';
import { CHAT_CONFIG } from '../chat/chat.config';
import { ChatRoomsRepository } from '../chat/chat-rooms.repository';

@Injectable()
export class VideoService {
  constructor(
    private configService: ConfigService,
    private chatRoomsRepository: ChatRoomsRepository,
  ) {}

  async generateRoomToken(
    userId: string,
    userName: string,
    roomId: string,
  ): Promise<string> {
    // INV-9: only a participant gets a token, for chat rooms and for 1-to-1
    // call rooms ("call_A_B") alike.
    if (!(await this.chatRoomsRepository.isRoomMember(userId, roomId))) {
      throw new ForbiddenException('You are not a participant of this room.');
    }

    const apiKey = this.configService.get<string>('LIVEKIT_API_KEY');
    const apiSecret = this.configService.get<string>('LIVEKIT_API_SECRET');

    const at = new AccessToken(apiKey, apiSecret, {
      identity: userId,
      name: userName,
      ttl: CHAT_CONFIG.CALL_TOKEN_TTL,
    });

    at.addGrant({
      roomJoin: true,
      room: roomId,
      canPublish: true,
      canSubscribe: true,
    });

    return await at.toJwt();
  }
}
