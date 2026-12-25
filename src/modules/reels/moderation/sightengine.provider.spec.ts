import type { HttpService } from '@nestjs/axios';
import type { ConfigService } from '@nestjs/config';
import type FormData from 'form-data';
import { Readable } from 'stream';
import { of, throwError } from 'rxjs';
import { SightengineModerationProvider } from './sightengine.provider';

jest.mock('fs', () => ({
  ...jest.requireActual<typeof import('fs')>('fs'),
  createReadStream: () => Readable.from(['video']),
}));

/** A frame with nothing bad in it, with the fields of Sightengine's docs. */
const cleanFrame = () => ({
  info: { id: 'med_1', position: 0 },
  nudity: { sexual_activity: 0.01, sexual_display: 0.01, erotica: 0.01 },
  offensive: {
    nazi: 0.01,
    asian_swastika: 0.01,
    confederate: 0.01,
    supremacist: 0.01,
    terrorist: 0.01,
    middle_finger: 0.01,
  },
  gore: { prob: 0.01 },
  weapon: { classes: { firearm: 0.01, firearm_toy: 0.01, knife: 0.01 } },
  recreational_drug: { prob: 0.01 },
});

type Frame = ReturnType<typeof cleanFrame>;
type Match = { type: string; intensity: string };

describe('SightengineModerationProvider', () => {
  let frames: unknown[];
  let text: unknown;
  let post: jest.Mock;
  let settings: Record<string, string>;
  let provider: SightengineModerationProvider;

  /** What a form sends, by field. */
  const fieldsOf = async (form: FormData): Promise<string> => {
    const chunks: Buffer[] = [];
    // The form is an old-style stream, which `for await` cannot read.
    await new Promise((resolve, reject) => {
      form.on('data', (chunk: Buffer | string) =>
        chunks.push(Buffer.from(chunk)),
      );
      form.on('end', resolve);
      form.on('error', reject);
      form.resume();
    });
    return Buffer.concat(chunks).toString();
  };

  beforeEach(() => {
    frames = [cleanFrame(), cleanFrame()];
    text = { status: 'success', profanity: { matches: [] } };
    settings = {
      SIGHTENGINE_API_USER: 'user',
      SIGHTENGINE_API_SECRET: 's3cret',
    };
    post = jest.fn((url: string) =>
      of({ data: url.includes('/video/') ? { data: { frames } } : text }),
    );
    provider = new SightengineModerationProvider(
      { post } as unknown as HttpService,
      { get: (key: string) => settings[key] } as unknown as ConfigService,
    );
  });

  it('approves a clean video and description', async () => {
    await expect(provider.analyze('a.mp4', 'My dinner')).resolves.toEqual({
      verdict: 'clean',
      providerRef: 'sightengine',
    });
  });

  it('asks for the documented models and text rules', async () => {
    await provider.analyze('a.mp4', 'My dinner');

    const [[videoUrl, videoForm], [textUrl, textForm]] = post.mock.calls as [
      string,
      FormData,
    ][];
    expect(videoUrl).toBe(
      'https://api.sightengine.com/1.0/video/check-sync.json',
    );
    expect(await fieldsOf(videoForm)).toContain(
      'nudity-2.1,offensive-2.0,gore-2.0,weapon,recreational_drug',
    );
    expect(textUrl).toBe('https://api.sightengine.com/1.0/text/check.json');
    const sent = await fieldsOf(textForm);
    expect(sent).toMatch(/name="mode"\s+rules\s/);
    expect(sent).toMatch(/name="lang"\s+en\s/);
    expect(sent).toMatch(/name="categories"\s+profanity\s/);
    expect(sent).toMatch(/name="text"\s+My dinner\s/);
  });

  it.each<[string, (frame: Frame) => unknown]>([
    ['nudity', (f) => (f.nudity.sexual_activity = 0.9)],
    ['nudity', (f) => (f.nudity.sexual_display = 0.9)],
    ['nudity', (f) => (f.nudity.erotica = 0.9)],
    ['offensive', (f) => (f.offensive.nazi = 0.9)],
    ['offensive', (f) => (f.offensive.confederate = 0.9)],
    ['offensive', (f) => (f.offensive.supremacist = 0.9)],
    ['offensive', (f) => (f.offensive.terrorist = 0.9)],
    ['offensive', (f) => (f.offensive.middle_finger = 0.9)],
    ['gore', (f) => (f.gore.prob = 0.9)],
    ['weapon', (f) => (f.weapon.classes.firearm = 0.9)],
    ['drugs', (f) => (f.recreational_drug.prob = 0.9)],
  ])('rejects a video for %s in one frame (%#)', async (category, change) => {
    const bad = cleanFrame();
    change(bad);
    frames = [cleanFrame(), bad];

    await expect(provider.analyze('a.mp4', '')).resolves.toMatchObject({
      verdict: 'flagged',
      flaggedSource: 'video',
      categories: [category],
    });
  });

  it('allows a kitchen knife, a toy gun and a temple', async () => {
    const fine = cleanFrame();
    fine.weapon.classes.knife = 0.99;
    fine.weapon.classes.firearm_toy = 0.99;
    fine.offensive.asian_swastika = 0.99;
    frames = [fine];

    await expect(provider.analyze('a.mp4', '')).resolves.toMatchObject({
      verdict: 'clean',
    });
  });

  it.each([
    ['no frames', []],
    ['a frame without scores', [{}]],
    [
      'a renamed field',
      [{ ...cleanFrame(), offensive: { prob: 0.01 } as unknown }],
    ],
  ])('gives no verdict for %s', async (_, answer) => {
    frames = answer;
    await expect(provider.analyze('a.mp4', '')).rejects.toThrow(/Sightengine/);
  });

  it.each<[string, Match[], string]>([
    ['sexual', [{ type: 'sexual', intensity: 'medium' }], 'flagged'],
    ['hateful', [{ type: 'discriminatory', intensity: 'high' }], 'flagged'],
    ['mildly sexual', [{ type: 'sexual', intensity: 'low' }], 'clean'],
    ['rude', [{ type: 'insult', intensity: 'high' }], 'clean'],
  ])('for a %s description: %#', async (_, matches, verdict) => {
    text = { profanity: { matches } };
    await expect(provider.analyze('a.mp4', 'Words')).resolves.toMatchObject({
      verdict,
    });
  });

  it('gives no verdict when the text was not checked', async () => {
    text = { status: 'success' };
    await expect(provider.analyze('a.mp4', 'Words')).rejects.toThrow(
      'Sightengine checked no text',
    );
  });

  it("passes on Sightengine's own words, without the credentials", async () => {
    post.mockReturnValue(
      throwError(() =>
        Object.assign(new Error('Request failed with status code 400'), {
          config: { data: 's3cret' },
          response: { data: { error: { message: 'Unknown model' } } },
        }),
      ),
    );

    const error: Error = await provider.check().then(
      () => new Error('no error'),
      (e: Error) => e,
    );
    expect(error.message).toBe('Sightengine refused: Unknown model');
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error)))
      .not // all of it
      .toContain('s3cret');
  });

  it('needs the credentials', async () => {
    settings = {};
    await expect(provider.check()).rejects.toThrow(/not configured/);
    expect(post).not.toHaveBeenCalled();
  });
});
