import type { GoogleGenAI, LiveConnectParameters } from '@google/genai';
import { MODEL_OPTIONS } from '../model-options';
import { tone } from '../testing/fake-stt';
import {
  UnsupportedLanguageError,
  type EngineCallbacks,
  type EngineSession,
} from '../translation-engine';
import { GeminiEngine } from './gemini.engine';

const SPEECH = tone(100, 5000);
const SILENCE = tone(100, 0);
const VOICE = tone(100, 3000, 24);
const QUIET_VOICE = tone(100, 0, 24);

/** One fake Live connection. */
class FakeLive {
  readonly sent: Buffer[] = [];
  closed = false;

  constructor(readonly params: LiveConnectParameters) {}

  sendRealtimeInput({ audio }: { audio: { data: string } }): void {
    this.sent.push(Buffer.from(audio.data, 'base64'));
  }

  close(): void {
    this.closed = true;
    this.serverCloses(1000, '');
  }

  serverCloses(code: number, reason: string): void {
    this.params.callbacks.onclose?.({ code, reason } as CloseEvent);
  }

  private message(message: object): void {
    this.params.callbacks.onmessage(message as never);
  }

  hears(text: string, languageCode = 'ar'): void {
    this.message({
      serverContent: { inputTranscription: { text, languageCode } },
    });
  }

  says(text: string): void {
    this.message({ serverContent: { outputTranscription: { text } } });
  }

  speaks(pcm: Buffer): void {
    this.message({
      serverContent: {
        modelTurn: {
          parts: [
            {
              inlineData: {
                mimeType: 'audio/pcm;rate=24000',
                data: pcm.toString('base64'),
              },
            },
          ],
        },
      },
    });
  }

  goesAway(timeLeft: string): void {
    this.message({ goAway: { timeLeft } });
  }
}

describe('GeminiEngine', () => {
  let connections: FakeLive[];
  let connect: jest.Mock;
  let events: string[];
  let session: EngineSession;

  beforeEach(() => {
    jest.useFakeTimers();
    connections = [];
    events = [];
    connect = jest.fn((params: LiveConnectParameters) => {
      const live = new FakeLive(params);
      connections.push(live);
      return Promise.resolve(live);
    });
  });
  afterEach(async () => {
    await session.close();
    jest.useRealTimers();
  });

  async function open(targets: string[], wantAudio = true): Promise<void> {
    const engine = new GeminiEngine({
      live: { connect },
    } as unknown as GoogleGenAI);
    session = await engine.open(
      { model: MODEL_OPTIONS['gemini-live'], wantAudio },
      {
        onSourceText: (text, isFinal, language) =>
          events.push(`source ${text} ${isFinal} ${language}`),
        onTranslatedText: (target, text, isFinal) =>
          events.push(`${target} ${text} ${isFinal}`),
        onAudio: (target, pcm) => events.push(`${target} audio ${pcm.length}`),
        onError: (reason) => events.push(`error ${reason}`),
      },
    );
    for (const target of targets) await session.addTarget(target);
  }

  /** Sends chunks at the speed of speech. */
  async function say(pcm: Buffer, chunks = 1): Promise<void> {
    for (let i = 0; i < chunks; i++) {
      session.sendAudio(pcm);
      await jest.advanceTimersByTimeAsync(100);
    }
  }

  it('opens one connection per target, with a fixed voice', async () => {
    await open(['en', 'zh']);
    expect(connections.map((c) => c.params.model)).toEqual([
      'gemini-4-live-translate',
      'gemini-4-live-translate',
    ]);
    expect(connections[1].params.config).toEqual({
      responseModalities: ['AUDIO'],
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      translationConfig: {
        targetLanguageCode: 'zh-Hans',
        echoTargetLanguage: false,
      },
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
      },
    });
  });

  it('sends silence too, in 100 ms chunks', async () => {
    await open(['en']);
    session.sendAudio(tone(250, 0));
    session.sendAudio(tone(50, 5000));
    expect(connections[0].sent.map((c) => c.length)).toEqual([
      3200, 3200, 3200,
    ]);
  });

  it('keeps the connection alive while the microphone is muted', async () => {
    await open(['en']);
    await say(SPEECH);
    await jest.advanceTimersByTimeAsync(2_000);
    expect(connections[0].sent.length).toBeGreaterThan(15);
    expect(connections[0].sent[10]).toEqual(SILENCE);
  });

  it('passes on text and audio, and the source text once', async () => {
    await open(['en', 'fr']);
    for (const live of connections) live.hears('مرحبا');
    connections[0].says('Hello.');
    connections[0].speaks(VOICE);
    expect(events).toEqual([
      'source مرحبا false ar',
      'en Hello. true',
      `en audio ${VOICE.length}`,
    ]);
  });

  it('returns no audio for captions', async () => {
    await open(['en'], false);
    connections[0].speaks(VOICE);
    expect(events).toEqual([]);
  });

  it('shows speech that is already in the target language', async () => {
    await open(['en']);
    connections[0].hears('Good morning.', 'en');
    expect(events).toEqual([
      'source Good morning. true en',
      'en Good morning. true',
    ]);
  });

  it('refuses a language the model lacks', async () => {
    await open([]);
    await expect(session.addTarget('nl')).rejects.toThrow(
      UnsupportedLanguageError,
    );
    expect(connect).not.toHaveBeenCalled();
  });

  it("gives Google's reason when the setup is refused", async () => {
    await open([]);
    connect.mockImplementation((params: LiveConnectParameters) => {
      params.callbacks.onclose?.({
        code: 1008,
        reason: 'Permission denied',
      } as CloseEvent);
      return new Promise(() => undefined);
    });
    await expect(session.addTarget('en')).rejects.toThrow(
      '1008 Permission denied',
    );
  });

  it('gives up when the model does not answer', async () => {
    await open([]);
    connect.mockReturnValue(new Promise(() => undefined));
    const adding = expect(session.addTarget('en')).rejects.toThrow('in time');
    await jest.advanceTimersByTimeAsync(10_000);
    await adding;
  });

  it('ends only after 2.5 s without audible speech or new text', async () => {
    await open(['en']);
    await say(SPEECH);
    const ended = jest.fn();
    void session.endInput().then(ended);

    await jest.advanceTimersByTimeAsync(2_000);
    connections[0].says('Hello');
    await jest.advanceTimersByTimeAsync(2_000);
    connections[0].speaks(VOICE);
    // Gemini never stops sending audio. Silence must not keep it open.
    for (let i = 0; i < 24; i++) {
      connections[0].speaks(QUIET_VOICE);
      await jest.advanceTimersByTimeAsync(100);
    }
    expect(ended).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(300);
    expect(ended).toHaveBeenCalled();
    expect(events).toContain('en Hello true');
    expect(connections[0].closed).toBe(true);
    // Silence went in the whole time.
    expect(connections[0].sent.length).toBeGreaterThan(60);
  });

  it('changes connections in a pause after goAway, and loses nothing', async () => {
    await open(['en']);
    await say(SPEECH, 3);
    connections[0].goesAway('50s');
    await jest.advanceTimersByTimeAsync(0);
    expect(connections).toHaveLength(2);

    await say(SPEECH, 3);
    expect(connections[1].sent).toHaveLength(0);
    await say(SILENCE, 5);
    await say(SPEECH, 2);
    expect(connections[1].sent.filter((c) => c.equals(SPEECH))).toHaveLength(2);

    // The new one answers first. The old one still has something to say.
    connections[1].says('Second.');
    connections[0].says('First.');
    expect(events).toEqual(['en First. true']);
    await jest.advanceTimersByTimeAsync(3_000);
    expect(events).toEqual(['en First. true', 'en Second. true']);
    expect(connections[0].closed).toBe(true);
    expect(connections[1].closed).toBe(false);
  });

  it('changes without a pause shortly before the end', async () => {
    await open(['en']);
    connections[0].goesAway('12s');
    await say(SPEECH, 19);
    expect(connections[1].sent).toHaveLength(0);
    await say(SPEECH, 3);
    expect(connections[1].sent.length).toBeGreaterThan(0);
  });

  it('holds the audio when the old connection ends before the new one is open', async () => {
    await open(['en']);
    let finish: () => void = () => undefined;
    connect.mockImplementation((params: LiveConnectParameters) => {
      const live = new FakeLive(params);
      connections.push(live);
      return new Promise((resolve) => (finish = () => resolve(live)));
    });
    connections[0].goesAway('1s');
    connections[0].serverCloses(1000, 'bye');
    await say(SPEECH, 4);
    finish();
    await jest.advanceTimersByTimeAsync(0);
    expect(connections[1].sent).toHaveLength(4);
    expect(events).toEqual([]);
  });

  it('reports a connection that ends without notice', async () => {
    await open(['en']);
    connections[0].serverCloses(1011, 'internal error');
    expect(events).toEqual(['error service_outage']);
  });

  it('sends nothing after close', async () => {
    await open(['en']);
    await session.close();
    connections[0].says('late.');
    expect(events).toEqual([]);
    expect(connections[0].closed).toBe(true);
  });

  it('refuses to open on a server without a Google project', async () => {
    await expect(
      new GeminiEngine(null).open(
        { model: MODEL_OPTIONS['gemini-live'], wantAudio: true },
        {} as EngineCallbacks,
      ),
    ).rejects.toThrow('Gemini needs GOOGLE_PROJECT_ID');
  });
});
