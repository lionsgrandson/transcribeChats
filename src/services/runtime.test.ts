import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

describe('hosted interface with local inference', () => {
  it('keeps hosted workspace isolation while enabling Docker over a stale cloud URL', async () => {
    vi.stubEnv('VITE_RUNTIME_MODE', 'hosted');
    vi.stubEnv('VITE_TRANSCRIPTION_ENGINE', 'local-worker');
    vi.stubEnv('VITE_CLOUD_TRANSCRIBE_URL', 'https://unavailable.example');
    const runtime = await import('./runtime');
    expect(runtime.hostedRuntime).toBe(true);
    expect(runtime.localWorkerEnabled).toBe(true);
    expect(runtime.cloudTranscription).toBe(false);
    expect(runtime.cloudTranscriptionUrl).toBeUndefined();
    expect(() => runtime.requireLocalWorker()).not.toThrow();
  });

  it('does not enable localhost for ordinary hosted cloud releases', async () => {
    vi.stubEnv('VITE_RUNTIME_MODE', 'hosted');
    vi.stubEnv('VITE_TRANSCRIPTION_ENGINE', 'cloud');
    vi.stubEnv('VITE_CLOUD_TRANSCRIBE_URL', 'https://cloud.example');
    const runtime = await import('./runtime');
    expect(runtime.localWorkerEnabled).toBe(false);
    expect(runtime.cloudTranscriptionUrl).toBe('https://cloud.example');
    expect(() => runtime.requireLocalWorker()).toThrow();
  });
});
