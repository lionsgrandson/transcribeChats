import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobStatusSchema } from './worker';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetModules(); });

describe('Docker inference from the hosted app', () => {
  it('uploads Hebrew audio and polls the local job without cloud credentials', async () => {
    vi.stubEnv('VITE_RUNTIME_MODE', 'hosted');
    vi.stubEnv('VITE_TRANSCRIPTION_ENGINE', 'local-worker');
    vi.stubEnv('VITE_CLOUD_TRANSCRIBE_URL', 'https://unavailable.example');
    vi.resetModules();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ job_id: 'docker-job', status: 'queued', progress: 15, stage: 'Queued' }))
      .mockResolvedValueOnce(Response.json({ job_id: 'docker-job', status: 'ready', progress: 100, stage: 'Ready', result: {
        detected_languages: ['he'], segments: [{ sequence_no: 0, start_ms: 0, end_ms: 2000, text: 'שלום עולם', language: 'he' }], analysis: null,
      } }));
    vi.stubGlobal('fetch', fetchMock);
    const { transcribeWithWorker } = await import('./worker');
    const jobCreated = vi.fn();
    const result = await transcribeWithWorker('http://localhost:8787', new Blob(['synthetic']), 'hebrew.wav', 'he', '', '2026-11-19T10:00:00Z', vi.fn(), jobCreated, undefined, false);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['http://localhost:8787/v1/jobs', 'http://localhost:8787/v1/jobs/docker-job']);
    const upload = fetchMock.mock.calls[0][1];
    expect(upload.headers).toBeUndefined();
    expect(upload.body.get('language_mode')).toBe('he');
    expect(upload.body.get('analyze')).toBe('false');
    expect(jobCreated).toHaveBeenCalledWith('docker-job');
    expect(result.segments[0].text).toBe('שלום עולם');
  });

  it('explicitly selects Ollama for Hebrew analysis', async () => {
    vi.stubEnv('VITE_RUNTIME_MODE', 'hosted');
    vi.stubEnv('VITE_TRANSCRIPTION_ENGINE', 'local-worker');
    vi.resetModules();
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ summary: 'סיכום בעברית', items: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const { analyzeWithOllama } = await import('./worker');
    const analysis = await analyzeWithOllama('http://localhost:8787', [], '2026-11-19T10:00:00Z', 'השב בעברית');
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:8787/v1/analyze');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).provider).toBe('ollama');
    expect(analysis.summary).toBe('סיכום בעברית');
  });
});

describe('worker job response parsing', () => {
  it('accepts a completed transcription when optional analysis is null', () => {
    const parsed = jobStatusSchema.parse({
      job_id: 'job-1',
      status: 'ready',
      progress: 100,
      stage: 'Ready',
      error: null,
      result: {
        duration_ms: 6130,
        detected_languages: ['en'],
        segments: [{ sequence_no: 0, speaker_label: 'Speaker 1', start_ms: 0, end_ms: 5200, text: 'Hello.', language: 'en' }],
        analysis: null
      }
    });

    expect(parsed.result?.analysis).toBeNull();
    expect(parsed.result?.segments).toHaveLength(1);
  });
});
