import { describe, expect, it, vi } from 'vitest';
import { CHUNK_SECONDS, HOSTED_REQUEST_BYTES, encodePcmWav, hostedAudioChunks, needsHostedChunking } from './hostedAudioChunks';

const mocks = vi.hoisted(() => ({
  duration: 60.01,
  disposed: vi.fn(),
  samples: [] as Array<{ buffer: { sampleRate: number; numberOfChannels: number; length: number; getChannelData: (channel: number) => Float32Array }; timestamp: number }>
}));
vi.mock('mediabunny', () => ({
  ALL_FORMATS: [],
  BlobSource: class {},
  Input: class {
    getPrimaryAudioTrack() { return { canDecode: async () => true, computeDuration: async () => mocks.duration }; }
    dispose() { mocks.disposed(); }
  },
  AudioBufferSink: class {
    async *buffers() { yield* mocks.samples; }
  }
}));

const sample = (timestamp: number, values: number[]) => ({
  timestamp,
  buffer: { sampleRate: 16_000, numberOfChannels: 1, length: values.length, getChannelData: () => new Float32Array(values) }
});
const collect = async (startIndex = 0) => {
  const chunks = [];
  for await (const chunk of hostedAudioChunks(new Blob(['test']), startIndex)) chunks.push(chunk);
  return chunks;
};

describe('hosted audio chunking', () => {
  it('produces independent PCM WAV files that stay below the request limit', () => {
    const wav = encodePcmWav(new Float32Array(CHUNK_SECONDS * 16_000));
    expect(wav.type).toBe('audio/wav');
    expect(wav.size).toBe(44 + CHUNK_SECONDS * 16_000 * 2);
    expect(wav.size).toBeLessThan(HOSTED_REQUEST_BYTES);
  });

  it('chunks long compressed audio even below the byte limit', async () => {
    mocks.duration = 61;
    expect(await needsHostedChunking(new Blob(['small but long']))).toBe(true);
    mocks.duration = 20;
    expect(await needsHostedChunking(new Blob(['short']))).toBe(false);
  });

  it('preserves offsets and samples across a chunk boundary', async () => {
    mocks.duration = 60.000125;
    mocks.samples = [sample(59.999875, [0.25, 0.5, 0.75, 1])];
    const chunks = await collect();
    expect(chunks.map(chunk => chunk.index)).toEqual([0, 1]);
    expect(chunks[1].startMs).toBe(60_000);
    expect(chunks[1].audio.size).toBe(48);
    expect(mocks.disposed).toHaveBeenCalled();
  });

  it('resumes from the first unsaved chunk without returning completed chunks', async () => {
    mocks.duration = 60.01;
    mocks.samples = [sample(59.999875, [0.25, 0.5, 0.75, 1])];
    const chunks = await collect(1);
    expect(chunks.map(chunk => chunk.index)).toEqual([1]);
    expect(chunks[0].audio.size).toBe(48);
    expect(await collect(2)).toEqual([]);
  });
});
