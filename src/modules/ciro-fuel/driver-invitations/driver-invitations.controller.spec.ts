import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { Types } from 'mongoose';
import { DriverInvitationsController } from './driver-invitations.controller';
import { DriverInvitationsService } from './driver-invitations.service';
import { CreateDriverInvitationDto } from './dto/create-driver-invitation.dto';
import { DriverInvitationMapper } from './mapper/driver-invitation.mapper';
import { DriverInvitationStatus } from './enum/driver-invitation-status.enum';

describe('DriverInvitationsController', () => {
  let controller: DriverInvitationsController;
  let driverInvitationsService: {
    create: jest.Mock;
    createBatch: jest.Mock;
    findPage: jest.Mock;
    findSentPage: jest.Mock;
    findReceivedPage: jest.Mock;
    findOneFor: jest.Mock;
    acceptInvitation: jest.Mock;
    rejectInvitation: jest.Mock;
    cancelInvitation: jest.Mock;
    remove: jest.Mock;
  };

  const id = '507f1f77bcf86cd799439011';
  const userId = '507f1f77bcf86cd799439021';
  const req = { user: { userId } };
  const now = new Date('2026-01-01T00:00:00.000Z');
  const invitation = {
    _id: new Types.ObjectId(id),
    owner: new Types.ObjectId(userId),
    driver: new Types.ObjectId('507f191e810c19729de860ea'),
    car: new Types.ObjectId('507f1f77bcf86cd799439012'),
    status: DriverInvitationStatus.SENT,
    createdAt: now,
    updatedAt: now,
  };
  const createDto: CreateDriverInvitationDto = {
    driver: '507f191e810c19729de860ea',
    car: '507f1f77bcf86cd799439012',
  };
  const query = { limit: 10, status: DriverInvitationStatus.SENT };
  const page = { items: [invitation], nextCursor: 'next' };
  const expectedPage = {
    items: [DriverInvitationMapper.toResponseDto(invitation)],
    nextCursor: 'next',
  };

  beforeEach(async () => {
    driverInvitationsService = {
      create: jest.fn(),
      createBatch: jest.fn(),
      findPage: jest.fn(),
      findSentPage: jest.fn(),
      findReceivedPage: jest.fn(),
      findOneFor: jest.fn(),
      acceptInvitation: jest.fn(),
      rejectInvitation: jest.fn(),
      cancelInvitation: jest.fn(),
      remove: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [DriverInvitationsController],
      providers: [
        {
          provide: DriverInvitationsService,
          useValue: driverInvitationsService,
        },
        // AdminKeyGuard on the admin routes is instantiated with the module.
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: 'REDIS_CLIENT', useValue: {} },
      ],
    }).compile();

    controller = module.get<DriverInvitationsController>(
      DriverInvitationsController,
    );
  });

  it('creates an invitation from the caller', async () => {
    driverInvitationsService.create.mockResolvedValue(invitation);

    await expect(controller.create(req, createDto)).resolves.toEqual(
      DriverInvitationMapper.toResponseDto(invitation),
    );
    expect(driverInvitationsService.create).toHaveBeenCalledWith(
      userId,
      createDto,
    );
  });

  it('lists a page of sent invitations', async () => {
    driverInvitationsService.findSentPage.mockResolvedValue(page);

    await expect(controller.findSent(req, query)).resolves.toEqual(
      expectedPage,
    );
    expect(driverInvitationsService.findSentPage).toHaveBeenCalledWith(
      userId,
      query,
    );
  });

  it('lists a page of received invitations', async () => {
    driverInvitationsService.findReceivedPage.mockResolvedValue(page);

    await expect(controller.findReceived(req, query)).resolves.toEqual(
      expectedPage,
    );
    expect(driverInvitationsService.findReceivedPage).toHaveBeenCalledWith(
      userId,
      query,
    );
  });

  it('gets an invitation the caller is part of', async () => {
    driverInvitationsService.findOneFor.mockResolvedValue(invitation);

    await expect(controller.findOne(req, id)).resolves.toEqual(
      DriverInvitationMapper.toResponseDto(invitation),
    );
    expect(driverInvitationsService.findOneFor).toHaveBeenCalledWith(
      id,
      userId,
    );
  });

  it('invites a batch of drivers with a limit', async () => {
    const batchId = new Types.ObjectId('507f1f77bcf86cd799439051');
    const batch = { _id: batchId, maxAccepted: 3 };
    const batchDto = {
      car: '507f1f77bcf86cd799439012',
      drivers: ['507f191e810c19729de860ea'],
      maxAccepted: 1,
    };
    const batched = { ...invitation, batch: batchId };
    driverInvitationsService.createBatch.mockResolvedValue({
      batch,
      invitations: [batched],
    });

    await expect(controller.createBatch(req, batchDto)).resolves.toEqual({
      batchId: batchId.toHexString(),
      maxAccepted: 3,
      invitations: [
        {
          ...DriverInvitationMapper.toResponseDto(invitation),
          batchId: batchId.toHexString(),
        },
      ],
    });
    expect(driverInvitationsService.createBatch).toHaveBeenCalledWith(
      userId,
      batchDto,
    );
  });

  it('accepts an invitation as the caller', async () => {
    const accepted = { ...invitation, status: DriverInvitationStatus.ACCEPTED };
    driverInvitationsService.acceptInvitation.mockResolvedValue(accepted);

    await expect(controller.acceptInvitation(req, id)).resolves.toEqual(
      DriverInvitationMapper.toResponseDto(accepted),
    );
    expect(driverInvitationsService.acceptInvitation).toHaveBeenCalledWith(
      id,
      userId,
    );
  });

  it('rejects an invitation as the caller', async () => {
    const rejected = { ...invitation, status: DriverInvitationStatus.REJECTED };
    driverInvitationsService.rejectInvitation.mockResolvedValue(rejected);

    await expect(controller.rejectInvitation(req, id)).resolves.toEqual(
      DriverInvitationMapper.toResponseDto(rejected),
    );
    expect(driverInvitationsService.rejectInvitation).toHaveBeenCalledWith(
      id,
      userId,
    );
  });

  it('cancels an invitation as the caller', async () => {
    driverInvitationsService.cancelInvitation.mockResolvedValue(invitation);

    await expect(controller.cancel(req, id)).resolves.toEqual(
      DriverInvitationMapper.toResponseDto(invitation),
    );
    expect(driverInvitationsService.cancelInvitation).toHaveBeenCalledWith(
      id,
      userId,
    );
  });

  it('admin-lists a page of invitations', async () => {
    driverInvitationsService.findPage.mockResolvedValue(page);

    await expect(controller.findAll(query)).resolves.toEqual(expectedPage);
    expect(driverInvitationsService.findPage).toHaveBeenCalledWith(query);
  });

  it('admin-removes an invitation', async () => {
    driverInvitationsService.remove.mockResolvedValue(invitation);

    await expect(controller.adminRemove(id)).resolves.toEqual(
      DriverInvitationMapper.toResponseDto(invitation),
    );
    expect(driverInvitationsService.remove).toHaveBeenCalledWith(id);
  });
});
