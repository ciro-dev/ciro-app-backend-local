import type {
  EngineCallbacks,
  EngineOptions,
  EngineSession,
  TranslationEngine,
} from '../translation-engine';

/** A session that does nothing by itself. A test drives it through `on`. */
export class FakeEngineSession implements EngineSession {
  readonly targets = new Set<string>();
  readonly audio: Buffer[] = [];
  closed = false;
  inputEnded = false;
  private finishInput?: () => void;

  constructor(
    readonly options: EngineOptions,
    readonly on: EngineCallbacks,
    private readonly engine: FakeEngine,
  ) {}

  addTarget(language: string): Promise<void> {
    if (this.engine.targetError) return Promise.reject(this.engine.targetError);
    this.targets.add(language);
    return Promise.resolve();
  }

  removeTarget(language: string): Promise<void> {
    this.targets.delete(language);
    return Promise.resolve();
  }

  sendAudio(pcm16k: Buffer): void {
    this.audio.push(pcm16k);
  }

  /** Resolves after {@link completeOutput}, or when closed. */
  endInput(): Promise<void> {
    this.inputEnded = true;
    if (this.closed) return Promise.resolve();
    return new Promise((resolve) => (this.finishInput = resolve));
  }

  completeOutput(): void {
    this.finishInput?.();
  }

  close(): Promise<void> {
    this.closed = true;
    this.finishInput?.();
    return Promise.resolve();
  }
}

/** An engine for tests of everything around the engines. */
export class FakeEngine implements TranslationEngine {
  readonly name = 'google';
  readonly sessions: FakeEngineSession[] = [];
  /** Option names that fail to start. */
  readonly broken = new Set<string>();
  /** Makes `addTarget` fail. */
  targetError?: Error;

  open(options: EngineOptions, on: EngineCallbacks): Promise<EngineSession> {
    if (this.broken.has(options.model.name)) {
      return Promise.reject(new Error(`${options.model.name} is down`));
    }
    const session = new FakeEngineSession(options, on, this);
    this.sessions.push(session);
    return Promise.resolve(session);
  }

  get last(): FakeEngineSession {
    return this.sessions[this.sessions.length - 1];
  }
}
