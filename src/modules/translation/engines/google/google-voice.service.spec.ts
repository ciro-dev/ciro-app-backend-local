import type { TextToSpeechClient } from '@google-cloud/text-to-speech';
import {
  GoogleVoiceService,
  speechParts,
  withoutWavHeader,
} from './google-voice.service';

function wav(pcm: Buffer, extraChunk = false): Buffer {
  const chunk = (id: string, data: Buffer) => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(data.length);
    return Buffer.concat([Buffer.from(id), size, data]);
  };
  return Buffer.concat([
    Buffer.from('RIFF0000WAVE'),
    chunk('fmt ', Buffer.alloc(16)),
    ...(extraChunk ? [chunk('LIST', Buffer.alloc(10))] : []),
    chunk('data', pcm),
  ]);
}

describe('GoogleVoiceService', () => {
  it('asks for 24 kHz PCM in the right voice, and drops the WAV header', async () => {
    const pcm = Buffer.from([1, 2, 3, 4]);
    const synthesizeSpeech = jest
      .fn()
      .mockResolvedValue([{ audioContent: wav(pcm) }]);
    const service = new GoogleVoiceService({
      synthesizeSpeech,
    } as unknown as TextToSpeechClient);

    expect(await service.synthesize('مرحبا', 'ar-EG', 'wavenet')).toEqual(pcm);
    expect(synthesizeSpeech).toHaveBeenCalledWith({
      input: { text: 'مرحبا' },
      voice: { languageCode: 'ar-XA', name: 'ar-XA-Wavenet-A' },
      audioConfig: { audioEncoding: 'LINEAR16', sampleRateHertz: 24000 },
    });
  });

  it('fails when the reply has no audio', async () => {
    const service = new GoogleVoiceService({
      synthesizeSpeech: jest.fn().mockResolvedValue([{}]),
    } as unknown as TextToSpeechClient);
    await expect(service.synthesize('a', 'en', 'wavenet')).rejects.toThrow(
      'No audio',
    );
  });

  it('finds the audio behind other chunks, and leaves plain PCM alone', () => {
    const pcm = Buffer.from([9, 8, 7, 6]);
    expect(withoutWavHeader(wav(pcm, true))).toEqual(pcm);
    expect(withoutWavHeader(pcm)).toEqual(pcm);
  });

  it('splits long text at sentences, then commas, then spaces', () => {
    expect(speechParts('Short.', 20)).toEqual(['Short.']);
    expect(speechParts('One two. Three four. Five', 22)).toEqual([
      'One two. Three four.',
      'Five',
    ]);
    expect(speechParts('one two, three four five', 20)).toEqual([
      'one two,',
      'three four five',
    ]);
    expect(speechParts('one two three four', 10)).toEqual([
      'one two',
      'three four',
    ]);
    expect(speechParts('aaaaaaaaaaaa', 5).join('')).toBe('aaaaaaaaaaaa');
    expect(speechParts('  ', 5)).toEqual([]);
  });
});
