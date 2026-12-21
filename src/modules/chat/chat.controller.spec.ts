import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ChatController } from './chat.controller';
import type { ChatService } from './chat.service';
import type { ChatGateway } from './chat.gateway';
import { MarkDeliveredHttpDto } from './dto/mark-delivered-http.dto';

describe('ChatController POST /chat/messages/delivered', () => {
  const roomId = '6b29375600000000000000aa';
  const req = { user: { userId: 'receiver-1' } };
  let markMessagesDelivered: jest.Mock;
  let emitDelivered: jest.Mock;
  let controller: ChatController;

  beforeEach(() => {
    markMessagesDelivered = jest.fn().mockResolvedValue(undefined);
    emitDelivered = jest.fn();
    controller = new ChatController(
      { markMessagesDelivered } as unknown as ChatService,
      { emitDelivered } as unknown as ChatGateway,
    );
  });

  it('marks the messages for the caller and tells the room', async () => {
    const result = await controller.markDelivered(req, {
      chatRoomId: roomId,
      clientMessageIds: ['c1', 'c2'],
    });

    expect(markMessagesDelivered).toHaveBeenCalledWith('receiver-1', roomId, [
      'c1',
      'c2',
    ]);
    expect(emitDelivered).toHaveBeenCalledWith(
      roomId,
      ['c1', 'c2'],
      'receiver-1',
    );
    expect(result).toEqual({
      chatRoomId: roomId,
      clientMessageIds: ['c1', 'c2'],
    });
  });

  it('accepts the single clientMessageId from the push data, without duplicates', async () => {
    await controller.markDelivered(req, {
      chatRoomId: roomId,
      clientMessageId: 'c1',
      clientMessageIds: ['c1'],
    });

    expect(markMessagesDelivered).toHaveBeenCalledWith('receiver-1', roomId, [
      'c1',
    ]);
  });

  it('rejects a body with no message ids', async () => {
    await expect(
      controller.markDelivered(req, { chatRoomId: roomId }),
    ).rejects.toThrow(BadRequestException);
    expect(markMessagesDelivered).not.toHaveBeenCalled();
  });

  it('does not emit when the caller is not in the room', async () => {
    markMessagesDelivered.mockRejectedValue(new ForbiddenException());

    await expect(
      controller.markDelivered(req, {
        chatRoomId: roomId,
        clientMessageId: 'c1',
      }),
    ).rejects.toThrow(ForbiddenException);
    expect(emitDelivered).not.toHaveBeenCalled();
  });

  describe('MarkDeliveredHttpDto', () => {
    const errorsFor = async (body: object) =>
      (await validate(plainToInstance(MarkDeliveredHttpDto, body))).map(
        (e) => e.property,
      );

    it('accepts a valid body', async () => {
      expect(
        await errorsFor({ chatRoomId: roomId, clientMessageIds: ['c1'] }),
      ).toEqual([]);
    });

    it('rejects a room id that is not an ObjectId (400, not a CastError)', async () => {
      expect(
        await errorsFor({ chatRoomId: 'room-1', clientMessageId: 'c1' }),
      ).toEqual(['chatRoomId']);
    });

    it('rejects empty ids and more than 500 ids', async () => {
      expect(
        await errorsFor({ chatRoomId: roomId, clientMessageIds: [''] }),
      ).toEqual(['clientMessageIds']);
      expect(
        await errorsFor({
          chatRoomId: roomId,
          clientMessageIds: Array.from({ length: 501 }, (_, i) => `c${i}`),
        }),
      ).toEqual(['clientMessageIds']);
    });
  });
});
