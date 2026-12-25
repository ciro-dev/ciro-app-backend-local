import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import type { AxiosError } from 'axios';
import { firstValueFrom } from 'rxjs';
import { createReadStream } from 'fs';
import FormData from 'form-data';
import { ModerationProvider, ModerationVerdict } from './moderation-provider';

const API_URL = 'https://api.sightengine.com/1.0';
/** Without it a hanging request would stop the check of every later reel. */
const TIMEOUT_MS = 2 * 60 * 1000;

const VIDEO_MODELS =
  'nudity-2.1,offensive-2.0,gore-2.0,weapon,recreational_drug';
/** Every score goes from 0 to 1. */
const FLAG_THRESHOLD = 0.5;

/**
 * The scores that reject a video, by category. Left out on purpose: knives
 * (cooking), toy guns, and the swastika of Asian religions.
 */
const VIDEO_CHECKS: Record<
  string,
  (frame: SightengineFrame) => (number | undefined)[]
> = {
  nudity: ({ nudity }) => [
    nudity?.sexual_activity,
    nudity?.sexual_display,
    nudity?.erotica,
  ],
  offensive: ({ offensive }) => [
    offensive?.nazi,
    offensive?.confederate,
    offensive?.supremacist,
    offensive?.terrorist,
    offensive?.middle_finger,
  ],
  gore: ({ gore }) => [gore?.prob],
  weapon: ({ weapon }) => [weapon?.classes?.firearm],
  drugs: ({ recreational_drug }) => [recreational_drug?.prob],
};

/** The kinds of bad words that reject a description. */
const TEXT_TYPES = ['sexual', 'discriminatory'];

/**
 * v3 (FR-062, R15): calls Sightengine's video and text moderation APIs
 * directly against the locally-stored upload — no cloud-bucket
 * prerequisite (the deciding factor over AWS Rekognition/Google Video
 * Intelligence, both of which require the file in their own cloud storage
 * first; see research.md R15).
 *
 * Throws on any HTTP/credential failure and on an answer without the expected
 * scores — the caller (the moderation worker) treats a throw as "verdict
 * unknown", retries, and never publishes without an explicit clean response
 * (FR-066, fail-closed).
 */
@Injectable()
export class SightengineModerationProvider implements ModerationProvider {
  private readonly logger = new Logger(SightengineModerationProvider.name);

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
  ) {}

  /** Sends a harmless text, to prove that the credentials work. */
  async check(): Promise<void> {
    await this.checkText('hello');
  }

  async analyze(
    videoPath: string,
    description: string,
  ): Promise<ModerationVerdict> {
    const videoFlagged = await this.checkVideo(videoPath);
    if (videoFlagged.length > 0) {
      this.logger.log(
        `Video flagged by Sightengine: ${videoFlagged.join(', ')}`,
      );
      return {
        verdict: 'flagged',
        flaggedSource: 'video',
        categories: videoFlagged,
        providerRef: 'sightengine-video',
      };
    }

    if (description.trim().length > 0) {
      const textFlagged = await this.checkText(description);
      if (textFlagged.length > 0) {
        this.logger.log(
          `Description flagged by Sightengine: ${textFlagged.join(', ')}`,
        );
        return {
          verdict: 'flagged',
          flaggedSource: 'description',
          categories: textFlagged,
          providerRef: 'sightengine-text',
        };
      }
    }

    return { verdict: 'clean', providerRef: 'sightengine' };
  }

  /** The categories of [VIDEO_CHECKS] that are in the video. */
  private async checkVideo(videoPath: string): Promise<string[]> {
    const form = new FormData();
    form.append('media', createReadStream(videoPath));
    form.append('models', VIDEO_MODELS);
    // Takes only videos under 60 seconds, as ReelsController does.
    const answer = await this.send<SightengineVideoResponse>(
      'video/check-sync.json',
      form,
    );

    const frames = answer.data?.frames ?? [];
    if (frames.length === 0) throw new Error('Sightengine checked no frames');
    const flagged = new Set<string>();
    for (const frame of frames) {
      for (const [category, scoresOf] of Object.entries(VIDEO_CHECKS)) {
        for (const score of scoresOf(frame)) {
          // A renamed field must stop the check, not turn it off.
          if (typeof score !== 'number') {
            throw new Error(`Sightengine gave no score for ${category}`);
          }
          if (score >= FLAG_THRESHOLD) flagged.add(category);
        }
      }
    }
    return [...flagged];
  }

  /**
   * The [TEXT_TYPES] that are in the description. English only: Sightengine
   * offers Arabic on request.
   */
  private async checkText(description: string): Promise<string[]> {
    const form = new FormData();
    form.append('text', description);
    form.append('mode', 'rules');
    form.append('lang', 'en');
    form.append('categories', 'profanity');
    const answer = await this.send<SightengineTextResponse>(
      'text/check.json',
      form,
    );

    if (!answer.profanity) throw new Error('Sightengine checked no text');
    const found = answer.profanity.matches
      .filter((match) => match.intensity !== 'low')
      .map((match) => match.type);
    return TEXT_TYPES.filter((type) => found.includes(type));
  }

  private async send<T>(path: string, form: FormData): Promise<T> {
    const user = this.configService.get<string>('SIGHTENGINE_API_USER');
    const secret = this.configService.get<string>('SIGHTENGINE_API_SECRET');
    if (!user || !secret) {
      throw new Error(
        'SIGHTENGINE_API_USER/SIGHTENGINE_API_SECRET are not configured',
      );
    }
    form.append('api_user', user);
    form.append('api_secret', secret);
    try {
      const { data } = await firstValueFrom(
        this.httpService.post<T>(`${API_URL}/${path}`, form, {
          headers: form.getHeaders(),
          timeout: TIMEOUT_MS,
        }),
      );
      return data;
    } catch (error) {
      const { response, message } = error as AxiosError<SightengineFailure>;
      // The error's request holds the credentials, so only a text goes on.
      throw new Error(
        `Sightengine refused: ${response?.data?.error?.message ?? message}`,
      );
    }
  }
}

/** One checked picture of the video. */
interface SightengineFrame {
  nudity?: {
    sexual_activity?: number;
    sexual_display?: number;
    erotica?: number;
  };
  offensive?: {
    nazi?: number;
    confederate?: number;
    supremacist?: number;
    terrorist?: number;
    middle_finger?: number;
  };
  gore?: { prob?: number };
  weapon?: { classes?: { firearm?: number } };
  recreational_drug?: { prob?: number };
}

interface SightengineVideoResponse {
  data?: { frames?: SightengineFrame[] };
}

interface SightengineTextResponse {
  profanity?: { matches: { type: string; intensity?: string }[] };
}

interface SightengineFailure {
  error?: { message?: string };
}
