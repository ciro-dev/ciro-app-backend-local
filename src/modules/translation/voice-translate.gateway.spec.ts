import { Logger } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { Socket } from 'socket.io';
import type { AuthSessionsRepository } from '../auth/auth-sessions.repository';
import { tone } from './engines/testing/fake-stt';
import type { TalkEmitter, TalkRequest } from './services/talk-request';
import {
  VoiceTranslateService,
  type TalkStart,
} from './services/voice-translate.service';
import { VoiceTranslateGateway } from './voice-translate.gateway';

const START = {
  requestId: 'r1',
  sourceLanguage: 'ar-EG',
  targetLanguage: 'en',
};

describe('VoiceTranslateGateway', () => {
  let gateway: VoiceTranslateGateway;
  let created: {
    userId: string;
    start: TalkStart;
    emit: TalkEmitter;
    onOver: () => void;
    request: Record<'start' | 'audio' | 'stop' | 'cancel', jest.Mock> & {
      requestId: string;
    };
  }[];

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    created = [];
    const service = Object.create(
      VoiceTranslateService.prototype,
    ) as VoiceTranslateService;
    jest
      .spyOn(service, 'create')
      .mockImplementation((userId, start, emit, onOver) => {
        const request = {
          requestId: start.requestId,
          start: jest.fn(),
          audio: jest.fn(),
          stop: jest.fn(),
          cancel: jest.fn(),
        };
        created.push({ userId, start, emit, onOver, request });
        return request as unknown as TalkRequest;
      });
    gateway = new VoiceTranslateGateway(
      service,
      {} as JwtService,
      {} as AuthSessionsRepository,
    );
  });
  afterEach(() => jest.restoreAllMocks());

  function socket(id = 's1', userId: string | null = 'u1') {
    return {
      id,
      data: userId ? { user: { userId, phoneNumber: '+1' } } : {},
      emit: jest.fn(),
    } as unknown as Socket & { emit: jest.Mock };
  }

  it('starts a request for the user of the socket', () => {
    const client = socket();
    gateway.start(client, START);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ userId: 'u1', start: START });
    expect(created[0].request.start).toHaveBeenCalled();
    created[0].emit('done', { remainingSeconds: 5 });
    expect(client.emit).toHaveBeenCalledWith('voiceTranslate:done', {
      requestId: 'r1',
      remainingSeconds: 5,
    });
  });

  it('runs one request per socket', () => {
    const client = socket();
    gateway.start(client, START);
    gateway.start(client, { ...START, requestId: 'r2' });
    expect(created).toHaveLength(1);
    expect(client.emit).toHaveBeenCalledWith('voiceTranslate:error', {
      requestId: 'r2',
      reason: 'busy',
    });

    gateway.start(socket('s2'), START);
    expect(created).toHaveLength(2);
    created[0].onOver();
    gateway.start(client, { ...START, requestId: 'r3' });
    expect(created).toHaveLength(3);
  });

  it.each([
    { ...START, targetLanguage: 'nl' },
    { ...START, sourceLanguage: 'sv-SE' },
    { requestId: 'r1', targetLanguage: 'en' },
  ])('refuses a language that is not on the list: %j', (payload) => {
    const client = socket();
    gateway.start(client, payload);
    expect(created).toHaveLength(0);
    expect(client.emit).toHaveBeenCalledWith('voiceTranslate:error', {
      requestId: 'r1',
      reason: 'unsupported_language',
    });
  });

  it.each([undefined, null, 'x', {}, { ...START, requestId: 'x'.repeat(65) }])(
    'ignores a start it can not answer: %j',
    (payload) => {
      const client = socket();
      gateway.start(client, payload);
      gateway.start(socket('s2', null), START);
      expect(created).toHaveLength(0);
      expect(client.emit).not.toHaveBeenCalled();
    },
  );

  it('passes on audio, stop and cancel of the active request only', () => {
    const client = socket();
    const pcm = tone(100, 1);
    gateway.start(client, START);
    const { request } = created[0];

    gateway.audio(client, { requestId: 'old', seq: 0, pcm });
    gateway.stop(client, { requestId: 'old' });
    gateway.cancel(client, { requestId: 'old' });
    gateway.audio(socket('s2'), { requestId: 'r1', seq: 0, pcm });
    expect(request.audio).not.toHaveBeenCalled();
    expect(request.stop).not.toHaveBeenCalled();
    expect(request.cancel).not.toHaveBeenCalled();

    gateway.audio(client, { requestId: 'r1', seq: 0, pcm });
    expect(request.audio).toHaveBeenCalledWith(0, pcm);
    gateway.stop(client, { requestId: 'r1' });
    expect(request.stop).toHaveBeenCalled();
    gateway.cancel(client, { requestId: 'r1' });
    expect(request.cancel).toHaveBeenCalled();
  });

  it.each([
    { seq: '0', pcm: tone(100, 1) },
    { seq: 0, pcm: 'text' },
    { seq: 0, pcm: Buffer.alloc(0) },
    { seq: 0, pcm: Buffer.alloc(3) },
    { seq: 0, pcm: Buffer.alloc(64_002) },
  ])('drops unusable audio', (payload) => {
    const client = socket();
    gateway.start(client, START);
    gateway.audio(client, { requestId: 'r1', ...payload });
    expect(created[0].request.audio).not.toHaveBeenCalled();
  });

  it('cancels the request when the app disconnects', () => {
    const client = socket();
    gateway.start(client, START);
    gateway.handleDisconnect(socket('s2'));
    expect(created[0].request.cancel).not.toHaveBeenCalled();
    gateway.handleDisconnect(client);
    expect(created[0].request.cancel).toHaveBeenCalled();
  });
});
