import { ALL_FORMATS, AudioBufferSink, BlobSource, Input } from 'mediabunny';

// Each independent WAV request is bounded; the original Blob is read incrementally.
export const HOSTED_REQUEST_BYTES = 8 * 1024 * 1024;
export const CHUNK_SECONDS = 60;
const OUTPUT_RATE = 16_000;

export interface HostedAudioChunk {
  index: number;
  startMs: number;
  endMs: number;
  totalMs: number;
  audio: Blob;
}

export function encodePcmWav(samples: Float32Array, rate = OUTPUT_RATE): Blob {
  const bytes = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(bytes);
  const ascii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  ascii(0, 'RIFF'); view.setUint32(4, bytes.byteLength - 8, true);
  ascii(8, 'WAVE'); ascii(12, 'fmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  ascii(36, 'data'); view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, value < 0 ? value * 32768 : value * 32767, true);
  }
  return new Blob([bytes], { type: 'audio/wav' });
}

async function resampleWav(samples: Float32Array, rate: number): Promise<Blob> {
  if (rate === OUTPUT_RATE) return encodePcmWav(samples);
  const length = Math.max(1, Math.round(samples.length * OUTPUT_RATE / rate));
  const context = new OfflineAudioContext(1, length, OUTPUT_RATE);
  const buffer = context.createBuffer(1, samples.length, rate);
  buffer.getChannelData(0).set(samples);
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
  source.start();
  const rendered = await context.startRendering();
  return encodePcmWav(rendered.getChannelData(0));
}

/** Compressed recordings can be long even when below the request byte limit. */
export async function needsHostedChunking(file: Blob): Promise<boolean> {
  if (file.size > HOSTED_REQUEST_BYTES) return true;
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryAudioTrack();
    return track !== null && track !== undefined && await track.computeDuration() > CHUNK_SECONDS;
  } catch {
    // Preserve the existing direct-upload path for short/unknown browser codecs.
    return false;
  } finally {
    input.dispose();
  }
}

/** Decode only a bounded window at a time; never arrayBuffer/decode the complete file. */
export async function* hostedAudioChunks(file: Blob, startIndex = 0): AsyncGenerator<HostedAudioChunk> {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track || !await track.canDecode()) throw new Error('This browser cannot decode the recording format for large-file transcription. Try a current Chrome or Edge browser, or the local engine.');
    const end = await track.computeDuration();
    if (!Number.isFinite(end) || end <= 0) throw new Error('Could not determine the recording duration.');
    const totalMs = Math.round(end * 1000);
    if (startIndex * CHUNK_SECONDS >= end) return;
    const sink = new AudioBufferSink(track);
    let index = startIndex;
    let rate = 0;
    let frames = 0;
    let pcm = new Float32Array(0);
    let filled = 0;
    const makeChunk = async (length: number): Promise<HostedAudioChunk> => {
      const startMs = index * CHUNK_SECONDS * 1000;
      return { index, startMs, endMs: Math.min(totalMs, startMs + Math.round(length * 1000 / rate)), totalMs, audio: await resampleWav(pcm.subarray(0, length), rate) };
    };
    for await (const { buffer, timestamp } of sink.buffers(Math.max(0, startIndex * CHUNK_SECONDS - 1))) {
      if (!rate) {
        rate = buffer.sampleRate;
        frames = Math.round(rate * CHUNK_SECONDS);
        pcm = new Float32Array(frames);
      }
      if (buffer.sampleRate !== rate) throw new Error('Audio sample rate changed within the recording; use the local engine.');
      const channels = Array.from({ length: buffer.numberOfChannels }, (_, channel) => buffer.getChannelData(channel));
      const position = Math.round(timestamp * rate);
      let offset = Math.max(0, index * frames + filled - position);
      while (offset < buffer.length) {
        const relative = position + offset - index * frames;
        if (relative >= frames) {
          yield await makeChunk(frames);
          index++; filled = 0; pcm.fill(0);
          continue;
        }
        const count = Math.min(buffer.length - offset, frames - relative);
        for (let n = 0; n < count; n++) {
          let sample = 0;
          for (const channel of channels) sample += channel[offset + n];
          pcm[relative + n] = sample / channels.length;
        }
        filled = Math.max(filled, relative + count);
        offset += count;
        if (filled === frames) {
          yield await makeChunk(frames);
          index++; filled = 0; pcm.fill(0);
        }
      }
    }
    if (filled) yield await makeChunk(filled);
  } finally {
    input.dispose();
  }
}
