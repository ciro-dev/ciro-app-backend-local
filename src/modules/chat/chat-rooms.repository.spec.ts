import type { Model } from 'mongoose';
import { ChatRoomsRepository } from './chat-rooms.repository';
import type { ChatRoomDocument } from './schemas/chat-room.schema';

describe('ChatRoomsRepository.isRoomMember', () => {
  const caller = '6b2937560cb8b870a43d0984';
  const receiver = '6b1ec3af7ab2730241797ef3';
  const stranger = '6b0000000000000000000001';
  const roomId = '6b29375600000000000000aa';

  let findOne: jest.Mock;
  let repository: ChatRoomsRepository;

  beforeEach(() => {
    findOne = jest.fn((filter: { participants: string }) => ({
      exec: () =>
        Promise.resolve(
          filter.participants === caller ? { _id: roomId } : null,
        ),
    }));
    repository = new ChatRoomsRepository({
      findOne,
    } as unknown as Model<ChatRoomDocument>);
  });

  it('looks up a chat room together with the user', async () => {
    await expect(repository.isRoomMember(caller, roomId)).resolves.toBe(true);
    await expect(repository.isRoomMember(stranger, roomId)).resolves.toBe(
      false,
    );
    expect(findOne).toHaveBeenLastCalledWith(
      { _id: roomId, participants: stranger },
      undefined,
    );
  });

  it('lets only the two sides into the room of a 1-to-1 call', async () => {
    const call = `call_${caller}_${receiver}`;

    await expect(repository.isRoomMember(caller, call)).resolves.toBe(true);
    await expect(repository.isRoomMember(receiver, call)).resolves.toBe(true);
    await expect(repository.isRoomMember(stranger, call)).resolves.toBe(false);
    expect(findOne).not.toHaveBeenCalled();
  });

  it.each([
    `user:${receiver}`,
    'session:abc',
    'call_everyone',
    `call_${caller}_${receiver}_x`,
    '',
    undefined,
    null,
    7,
    [roomId],
    { $ne: null },
  ])('refuses %j without a lookup', async (name) => {
    await expect(repository.isRoomMember(caller, name)).resolves.toBe(false);
    expect(findOne).not.toHaveBeenCalled();
  });
});
