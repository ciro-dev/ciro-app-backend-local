import { Logger } from '@nestjs/common';
import { SPEECH_LOUDNESS } from '../google/silence-gate';
import { isSameLanguage } from '../languages';
import { loudness } from '../pcm';
import type { EngineCallbacks } from '../translation-engine';
import {
  CHUNK_MS,
  type LiveConnection,
  type LiveConnectionCallbacks,
} from './live-connection';
import { SentenceBuffer } from './sentence-buffer';

/** A pause this long is a good moment to change connections. */
const PAUSE_MS = 500;
/** Change without a pause when the old connection has this long left. */
const MIN_TIME_LEFT_MS = 10_000;

interface Link {
  /** `undefined` until it is open. */
  connection?: LiveConnection;
  /** All of its output has arrived. */
  finished: boolean;
  /** Output that waits until the connections before this one have finished. */
  held: (() => void)[];
}

/**
 * One target language of a Gemini session. When the server announces the end
 * of a connection, a new one opens and takes over at the next pause. The old
 * one still delivers what it was saying, and the new one's output waits for it.
 */
export class GeminiTarget {
  private readonly logger = new Logger(GeminiTarget.name);
  /** Oldest first. Only the first one's output is passed on. */
  private readonly links: Link[] = [];
  /** Gets the audio. `undefined` while the next connection is still opening. */
  private current?: Link;
  /** Takes over from {@link current} at the next pause. */
  private next?: Link;
  private changeAt = Infinity;
  private quietMs = 0;
  private readonly waiting: Buffer[] = [];
  private readonly source: SentenceBuffer;
  private readonly translated: SentenceBuffer;
  private closed = false;
  private sourceLanguage?: string;

  constructor(
    private readonly language: string,
    private readonly wantAudio: boolean,
    private readonly connect: (
      on: LiveConnectionCallbacks,
    ) => Promise<LiveConnection>,
    private readonly on: EngineCallbacks,
  ) {
    this.source = new SentenceBuffer((text, isFinal) =>
      this.on.onSourceText(text, isFinal, this.sourceLanguage),
    );
    this.translated = new SentenceBuffer((text, isFinal) =>
      this.on.onTranslatedText(this.language, text, isFinal),
    );
  }

  async open(): Promise<void> {
    this.current = await this.openLink();
    this.sendWaiting();
  }

  send(chunk: Buffer): void {
    if (this.closed) return;
    this.quietMs =
      loudness(chunk) > SPEECH_LOUDNESS ? 0 : this.quietMs + CHUNK_MS;

    if (
      this.next &&
      (this.quietMs >= PAUSE_MS || Date.now() >= this.changeAt)
    ) {
      this.changeOver();
    }
    if (this.current?.connection) this.current.connection.send(chunk);
    else this.waiting.push(chunk);
  }

  async endInput(): Promise<void> {
    // The next connection may still be opening, with audio waiting for it.
    while (!this.closed && !this.current) {
      await new Promise((resolve) => setTimeout(resolve, CHUNK_MS));
    }
    this.next?.connection?.close();
    this.drop(this.next);
    this.next = undefined;
    await Promise.all(this.links.map((link) => this.drain(link)));
    this.source.flush();
    this.translated.flush();
  }

  close(): void {
    this.closed = true;
    this.source.clear();
    this.translated.clear();
    for (const link of this.links.splice(0)) link.connection?.close();
  }

  private async openLink(): Promise<Link> {
    const link: Link = { finished: false, held: [] };
    this.links.push(link);
    try {
      link.connection = await this.connect({
        onInputText: (text, language) =>
          this.pass(link, () => {
            this.sourceLanguage = language ?? this.sourceLanguage;
            this.source.push(text);
            // The model stays silent for speech that needs no translation.
            if (language && isSameLanguage(language, this.language)) {
              this.translated.push(text);
            }
          }),
        onOutputText: (text) =>
          this.pass(link, () => this.translated.push(text)),
        onAudio: (pcm24k) => {
          if (!this.wantAudio) return;
          this.pass(link, () => this.on.onAudio(this.language, pcm24k));
        },
        onGoAway: (timeLeftMs) => void this.replace(link, timeLeftMs),
        onClosed: (reason) => this.handleClosed(link, reason),
      });
    } catch (error) {
      this.drop(link);
      throw error;
    }
    if (this.closed || link.finished) link.connection.close();
    return link;
  }

  private pass(link: Link, output: () => void): void {
    if (this.closed) return;
    if (link === this.links[0]) output();
    else link.held.push(output);
  }

  /** Opens the connection that takes over from `link`. */
  private async replace(link: Link, timeLeftMs: number): Promise<void> {
    if (this.closed || link !== this.current || this.changeAt !== Infinity) {
      return;
    }
    this.changeAt = Date.now() + Math.max(0, timeLeftMs - MIN_TIME_LEFT_MS);
    try {
      this.next = await this.openLink();
      // The old connection ended first: don't wait for a pause.
      if (!this.current) this.changeOver();
    } catch (error) {
      if (!this.closed) this.fail((error as Error).message);
    }
  }

  private changeOver(): void {
    const old = this.current;
    this.current = this.next;
    this.next = undefined;
    this.changeAt = Infinity;
    this.sendWaiting();
    if (old) void this.drain(old);
  }

  private sendWaiting(): void {
    for (const chunk of this.waiting.splice(0)) {
      this.current?.connection?.send(chunk);
    }
  }

  private async drain(link: Link): Promise<void> {
    await link.connection?.drain();
    this.finish(link);
  }

  private handleClosed(link: Link, reason: string): void {
    if (this.closed || link.finished) return;
    if (link === this.current) {
      // Without an announcement there is no connection to take over.
      if (this.changeAt === Infinity) {
        this.fail(reason);
        return;
      }
      this.current = undefined;
    }
    if (link === this.next) {
      this.next = undefined;
      this.changeAt = Infinity;
    }
    this.finish(link);
    if (!this.current && this.next) this.changeOver();
  }

  private finish(link: Link): void {
    if (this.closed || link.finished) return;
    link.finished = true;
    while (this.links[0]?.finished) {
      this.links.shift();
      // The next connection starts a new sentence.
      this.translated.flush();
      this.source.flush();
      for (const output of this.links[0]?.held.splice(0) ?? []) output();
    }
  }

  private drop(link: Link | undefined): void {
    const at = link ? this.links.indexOf(link) : -1;
    if (at >= 0) this.links.splice(at, 1);
  }

  private fail(reason: string): void {
    this.logger.warn(`Gemini session to ${this.language} ended: ${reason}`);
    this.on.onError('service_outage');
  }
}
