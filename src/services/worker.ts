import { z } from 'zod';
import { hostedRuntime, requireLocalWorker } from './runtime';
import type { AnalysisResult, HostedChunkCheckpoint, LanguageMode, TranscriptSegment } from '../domain/types';
import { supabase } from './supabase';
import { HOSTED_REQUEST_BYTES, hostedAudioChunks, needsHostedChunking } from './hostedAudioChunks';

export const workerResponseSchema = z.object({
  duration_ms: z.number().nonnegative().optional(),
  detected_languages: z.array(z.string()).default([]),
  segments: z.array(z.object({
    id: z.string().optional(), sequence_no: z.number(), speaker_label: z.string().default('Speaker 1'),
    start_ms: z.number(), end_ms: z.number(), text: z.string(), language: z.string().default('auto'),
    confidence: z.number().optional()
  })),
  analysis: z.object({ summary: z.string().default(''), items: z.array(z.record(z.string(), z.unknown())).default([]) }).nullish()
});

export const jobStatusSchema = z.object({
  job_id: z.string(),
  status: z.enum(['queued', 'processing', 'ready', 'failed']),
  progress: z.number().min(0).max(100),
  stage: z.string(),
  result: workerResponseSchema.nullish(),
  error: z.string().nullish()
});

export class TranscriptionRateLimitError extends Error {
  constructor(public retryAfterSeconds: number, message: string) {
    super(message);
    this.name = 'TranscriptionRateLimitError';
  }
}

export interface WorkerResult {
  durationMs?: number;
  detectedLanguages: string[];
  segments: Omit<TranscriptSegment, 'transcriptionId'>[];
  analysis?: AnalysisResult;
}

export async function transcribeWithWorker(
  workerUrl: string,
  file: Blob,
  filename: string,
  languageMode: LanguageMode,
  context: string,
  recordedAt: string,
  onProgress: (progress: number, stage: string) => void | Promise<void>,
  onJobCreated: (jobId: string) => void | Promise<void>,
  existingJobId?: string,
  runDefaultAnalysis = true,
  existingCheckpoint?: HostedChunkCheckpoint,
  onChunkSaved?: (checkpoint: HostedChunkCheckpoint) => Promise<void>
): Promise<WorkerResult> {
  // Prefer Cloudflare Workers AI when the trusted, build-time hosted endpoint is set.
  // Never forward Supabase credentials to a user-editable worker URL.
  const hostedUrl = import.meta.env.VITE_CLOUD_TRANSCRIBE_URL?.trim();
  if (hostedUrl) {
    if (!supabase) throw new Error('Hosted transcription requires configured Supabase authentication.');
    const { data, error } = await supabase.auth.getSession();
    if (error || !data.session?.access_token) throw new Error('Sign in from Settings before transcribing.');
    if (!/\.(mp3|m4a|wav|webm|ogg|opus|flac|mpeg)$/i.test(filename)) throw new Error('Hosted transcription requires audio. Video uploads need the local engine.');
    const send = async (audio: Blob, name: string, chunked = false) => {
      const { data: current, error: authError } = await supabase!.auth.getSession();
      if (authError || !current.session?.access_token) throw new Error('Sign in from Settings before transcribing.');
      const form = new FormData();
      form.append('file', audio, name);
      form.append('language_mode', languageMode);
      form.append('context', context);
      form.append('recorded_at', recordedAt);
      const response = await fetch(`${hostedUrl.replace(/\/$/, '')}/v1/transcribe`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${current.session.access_token}` },
        body: form
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string; retryAfterSeconds?: number } | null;
        if (response.status === 429) {
          const retry = Number(response.headers.get('Retry-After')) || body?.retryAfterSeconds || 60;
          const safeRetry = Math.min(24 * 60 * 60, Math.max(60, Number.isFinite(retry) ? retry : 60));
          throw new TranscriptionRateLimitError(safeRetry, body?.error || 'Transcription quota reached.');
        }
        // The existing Worker returns 422 when inference returns no text. A silent
        // interval in a long recording is valid; other failures remain retryable.
        if (chunked && response.status === 422 && body?.error === 'No speech detected or transcription failed.') {
          return workerResponseSchema.parse({ segments: [], detected_languages: [] });
        }
        throw new Error(body?.error || `Hosted transcription failed (HTTP ${response.status}).`);
      }
      return workerResponseSchema.parse(await response.json());
    };
    const mapSegments = (parsed: z.infer<typeof workerResponseSchema>, offset = 0, sequenceOffset = 0) => parsed.segments.map((segment, index) => ({
      id: segment.id || crypto.randomUUID(), sequenceNo: sequenceOffset + index,
      speakerLabel: segment.speaker_label, startMs: offset + segment.start_ms, endMs: offset + segment.end_ms,
      text: segment.text, originalText: segment.text, language: segment.language,
      confidence: segment.confidence, edited: false
    }));
    if (!existingCheckpoint && !await needsHostedChunking(file)) {
      await onProgress(15, 'Uploading audio securely');
      const parsed = await send(file, filename);
      await onProgress(95, 'Saving transcript locally');
      return { durationMs: parsed.duration_ms, detectedLanguages: parsed.detected_languages, segments: mapSegments(parsed),
        analysis: (parsed.analysis ?? undefined) as AnalysisResult | undefined };
    }

    // A hosted job ID marks a browser-resumable job, not a server-side queue.
    if (!existingJobId) await onJobCreated('hosted-chunks:' + crypto.randomUUID());
    let checkpoint: HostedChunkCheckpoint = existingCheckpoint ?? { nextIndex: 0, durationMs: 0, detectedLanguages: [], segments: [] };
    await onProgress(15, 'Preparing large recording');
    for await (const chunk of hostedAudioChunks(file, checkpoint.nextIndex)) {
      if (chunk.audio.size > HOSTED_REQUEST_BYTES) throw new Error('Internal audio chunk exceeds the hosted request limit.');
      await onProgress(Math.min(94, 15 + 79 * chunk.startMs / chunk.totalMs), `Transcribing audio part ${chunk.index + 1}`);
      const parsed = await send(chunk.audio, `part-${chunk.index + 1}.wav`, true);
      const mapped = mapSegments(parsed, chunk.startMs, checkpoint.segments.length).map(segment => ({
        ...segment,
        startMs: Math.max(chunk.startMs, Math.min(chunk.endMs, segment.startMs)),
        endMs: Math.max(chunk.startMs, Math.min(chunk.endMs, segment.endMs))
      }));
      checkpoint = {
        nextIndex: chunk.index + 1,
        durationMs: chunk.totalMs,
        detectedLanguages: [...new Set([...checkpoint.detectedLanguages, ...parsed.detected_languages])],
        segments: [...checkpoint.segments, ...mapped]
      };
      await onChunkSaved?.(checkpoint);
      await onProgress(Math.min(94, 15 + 79 * chunk.endMs / chunk.totalMs), `Saved audio part ${chunk.index + 1}`);
    }
    if (!checkpoint.segments.length) throw new Error('No speech detected in the recording.');
    await onProgress(95, 'Saving transcript locally');
    return { durationMs: checkpoint.durationMs, detectedLanguages: checkpoint.detectedLanguages, segments: checkpoint.segments };
  }
  requireLocalWorker();
  const baseUrl = workerUrl.replace(/\/$/, '');
  let jobId = existingJobId;
  if (!jobId) {
    const form = new FormData();
    form.append('file', file, filename);
    form.append('language_mode', languageMode);
    form.append('context', context);
    form.append('recorded_at', recordedAt);
    form.append('analyze', runDefaultAnalysis ? 'true' : 'false');
    await onProgress(12, 'Uploading to transcription engine');
    const response = await fetch(`${baseUrl}/v1/jobs`, { method: 'POST', body: form });
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(detail || `Worker returned ${response.status}`);
    }
    const accepted = jobStatusSchema.parse(await response.json());
    jobId = accepted.job_id;
    await onJobCreated(jobId);
    await onProgress(accepted.progress, accepted.stage);
  }

  let lastProgress = -1;
  let lastStage = '';
  let parsed: z.infer<typeof workerResponseSchema> | undefined;
  while (!parsed) {
    const response = await fetch(`${baseUrl}/v1/jobs/${jobId}`, { cache: 'no-store' });
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(detail || `Worker returned ${response.status}`);
    }
    const job = jobStatusSchema.parse(await response.json());
    if (job.progress !== lastProgress || job.stage !== lastStage) {
      lastProgress = job.progress;
      lastStage = job.stage;
      await onProgress(job.progress, job.stage);
    }
    if (job.status === 'failed') throw new Error(job.error || 'Transcription failed.');
    if (job.status === 'ready') {
      if (!job.result) throw new Error('The transcription job completed without a result.');
      parsed = job.result;
      break;
    }
    await new Promise((resolve) => window.setTimeout(resolve, 2_000));
  }

  return {
    durationMs: parsed.duration_ms,
    detectedLanguages: parsed.detected_languages,
    segments: parsed.segments.map((segment) => ({
      id: segment.id || crypto.randomUUID(), sequenceNo: segment.sequence_no,
      speakerLabel: segment.speaker_label, startMs: segment.start_ms, endMs: segment.end_ms,
      text: segment.text, originalText: segment.text, language: segment.language,
      confidence: segment.confidence, edited: false
    })),
    analysis: (parsed.analysis ?? undefined) as AnalysisResult | undefined
  };
}

export async function checkWorker(workerUrl: string): Promise<boolean> {
  if (hostedRuntime && !import.meta.env.VITE_CLOUD_TRANSCRIBE_URL) return false;
  try {
    const url = import.meta.env.VITE_CLOUD_TRANSCRIBE_URL?.trim() || workerUrl;
    const response = await fetch(`${url.replace(/\/$/, '')}/health/ready`, { signal: AbortSignal.timeout(3000) });
    return response.ok;
  } catch {
    return false;
  }
}

export async function analyzeWithOllama(workerUrl: string, segments: TranscriptSegment[], recordedAt: string, context: string, provider: 'ollama' | 'gemini' = 'ollama'): Promise<AnalysisResult> {
  requireLocalWorker();
  const response = await fetch(`${workerUrl.replace(/\/$/, '')}/v1/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider,
      recorded_at: recordedAt,
      context,
      segments: segments.map((segment) => ({
        id: segment.id,
        sequence_no: segment.sequenceNo,
        speaker_label: segment.speakerLabel,
        start_ms: segment.startMs,
        end_ms: segment.endMs,
        text: segment.text,
        language: segment.language,
        confidence: segment.confidence
      }))
    })
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(detail || `Ollama analysis returned ${response.status}`);
  }
  const parsed = z.object({ summary: z.string(), items: z.array(z.record(z.string(), z.unknown())).default([]) }).parse(await response.json());
  return parsed as AnalysisResult;
}

export async function analyzeSalesWithOllama(workerUrl: string, segments: TranscriptSegment[], recordedAt: string, context: string): Promise<AnalysisResult> {
  requireLocalWorker();
  const response = await fetch(`${workerUrl.replace(/\/$/, '')}/v1/analyze-sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: 'ollama',
      recorded_at: recordedAt,
      context,
      segments: segments.map((segment) => ({
        id: segment.id,
        sequence_no: segment.sequenceNo,
        speaker_label: segment.speakerLabel,
        start_ms: segment.startMs,
        end_ms: segment.endMs,
        text: segment.text,
        language: segment.language,
        confidence: segment.confidence
      }))
    })
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(detail || `Sales intelligence returned ${response.status}`);
  }
  const parsed = z.object({ summary: z.string(), items: z.array(z.record(z.string(), z.unknown())).default([]) }).parse(await response.json());
  return parsed as AnalysisResult;
}
