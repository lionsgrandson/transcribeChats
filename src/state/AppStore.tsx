/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { db, defaultSettings } from '../data/db';
import { demoItems, demoSegments, demoTranscription } from '../data/demo';
import type {
  AnalysisResult,
  AppSettings,
  ExtractedItem,
  LanguageMode,
  LocalMediaAsset,
  Transcription,
  TranscriptionNote,
  TranscriptSegment
} from '../domain/types';
import { createId } from '../lib/id';
import { analyzeText } from '../services/analysis';
import { previewImport } from '../services/importer';
import { analyzeSalesWithOllama, analyzeWithOllama, checkWorker, transcribeWithWorker, TranscriptionRateLimitError } from '../services/worker';

interface AppStoreValue {
  loading: boolean;
  error?: string;
  online: boolean;
  workerReady: boolean | null;
  settings: AppSettings;
  transcriptions: Transcription[];
  segments: TranscriptSegment[];
  items: ExtractedItem[];
  notes: TranscriptionNote[];
  toast?: string;
  tSegments: (transcriptionId: string) => TranscriptSegment[];
  tItems: (transcriptionId: string) => ExtractedItem[];
  tNotes: (transcriptionId: string) => TranscriptionNote[];
  updateSettings: (patch: Partial<AppSettings>) => Promise<void>;
  createManual: (input: { title: string; text: string; languageMode: LanguageMode; context: string; recordedAt: string }) => Promise<string>;
  processMedia: (input: { title: string; blob: Blob; filename: string; languageMode: LanguageMode; context: string; recordedAt: string; sourceType: 'upload' | 'recording' }) => Promise<string>;
  retryTranscription: (id: string) => Promise<void>;
  updateTranscription: (id: string, patch: Partial<Transcription>) => Promise<void>;
  updateSegment: (id: string, text: string, speakerLabel?: string) => Promise<void>;
  updateItem: (id: string, patch: Partial<ExtractedItem>) => Promise<void>;
  updateItems: (updates: Array<{ id: string; patch: Partial<ExtractedItem> }>) => Promise<void>;
  deleteItem: (id: string) => Promise<void>;
  deleteItems: (ids: string[]) => Promise<void>;
  addItem: (transcriptionId: string, item: Partial<ExtractedItem> & Pick<ExtractedItem, 'kind' | 'title'>) => Promise<void>;
  importItems: (transcriptionId: string, values: AnalysisResult['items'], summary?: string) => Promise<void>;
  applyGeminiAnalysis: (transcriptionId: string, jobId: string, analysis: AnalysisResult) => Promise<void>;
  addNote: (transcriptionId: string, body: string) => Promise<void>;
  deleteTranscription: (id: string) => Promise<void>;
  runAnalysis: (id: string) => Promise<void>;
  runOllamaAnalysis: (id: string, provider?: 'ollama' | 'gemini') => Promise<AnalysisResult>;
  runSalesAnalysis: (id: string) => Promise<AnalysisResult>;
  loadDemo: () => Promise<void>;
  clearData: () => Promise<void>;
  sync: () => Promise<void>;
  refreshWorker: () => Promise<void>;
  showToast: (message: string) => void;
}

const AppStoreContext = createContext<AppStoreValue | null>(null);

function validDateOrUndefined(value?: string): string | undefined {
  return value && Number.isFinite(new Date(value).getTime()) ? new Date(value).toISOString() : undefined;
}

function normalizeStoredItem(item: ExtractedItem): ExtractedItem {
  return {
    ...item,
    title: typeof item.title === 'string' && item.title.trim() ? item.title : 'Untitled item',
    status: ['needs_review', 'open', 'completed', 'dismissed'].includes(item.status) ? item.status : 'needs_review',
    priority: ['none', 'low', 'medium', 'high', 'urgent'].includes(item.priority) ? item.priority : 'none',
    startsAt: validDateOrUndefined(item.startsAt),
    endsAt: validDateOrUndefined(item.endsAt),
    dueAt: validDateOrUndefined(item.dueAt),
    reminderAt: validDateOrUndefined(item.reminderAt),
    tags: Array.isArray(item.tags) ? item.tags.filter((value): value is string => typeof value === 'string') : [],
    sourceSegmentIds: Array.isArray(item.sourceSegmentIds) ? item.sourceSegmentIds.filter((value): value is string => typeof value === 'string') : [],
    confidence: Number.isFinite(item.confidence) ? Math.max(0, Math.min(1, item.confidence)) : 0.7,
    confirmed: Boolean(item.confirmed)
  };
}

function makeItems(transcriptionId: string, result: AnalysisResult): ExtractedItem[] {
  const now = new Date().toISOString();
  return result.items.map((item) => normalizeStoredItem({ ...item, id: createId(), transcriptionId, createdAt: now, updatedAt: now }));
}

export function AppStoreProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [online, setOnline] = useState(navigator.onLine);
  const [workerReady, setWorkerReady] = useState<boolean | null>(null);
  const [settings, setSettings] = useState<AppSettings>(defaultSettings);
  const [transcriptions, setTranscriptions] = useState<Transcription[]>([]);
  const [segments, setSegments] = useState<TranscriptSegment[]>([]);
  const [items, setItems] = useState<ExtractedItem[]>([]);
  const [notes, setNotes] = useState<TranscriptionNote[]>([]);
  const [toast, setToast] = useState<string>();
  const activeProcessingIds = useRef(new Set<string>());
  const loadRevision = useRef(0);
  const retryTimers = useRef(new Map<string, number>());
  useEffect(() => () => {
    retryTimers.current.forEach((timer) => window.clearTimeout(timer));
    retryTimers.current.clear();
  }, []);

  const showToast = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => setToast(undefined), 3600);
  }, []);

  const reload = useCallback(async () => {
    const revision = ++loadRevision.current;
    try {
      const [storedSettings, storedTranscriptions, storedSegments, storedItems, storedNotes] = await Promise.all([
        db.settings.get('settings'), db.transcriptions.orderBy('updatedAt').reverse().toArray(),
        db.segments.toArray(), db.items.toArray(), db.notes.toArray()
      ]);
      if (revision !== loadRevision.current) return;
      setSettings(storedSettings ? { ...defaultSettings, ...storedSettings } : defaultSettings);
      setTranscriptions(storedTranscriptions);
      setSegments(storedSegments);
      setItems(storedItems.map(normalizeStoredItem));
      setNotes(storedNotes);
      if (!storedSettings) await db.settings.put(defaultSettings);
      setError(undefined);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Failed to load local data.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => { window.removeEventListener('online', onOnline); window.removeEventListener('offline', onOffline); };
  }, []);
  useEffect(() => {
    document.documentElement.lang = settings.locale;
    document.documentElement.dir = settings.locale === 'he' ? 'rtl' : 'ltr';
  }, [settings.locale]);
  useEffect(() => {
    if (!settings.remindersEnabled || !('Notification' in window)) return;
    const notify = () => {
      const now = Date.now();
      items.filter((item) => item.reminderAt && item.status !== 'completed').forEach((item) => {
        const reminder = new Date(item.reminderAt!).getTime();
        if (reminder <= now && reminder > now - 60_000 && Notification.permission === 'granted') {
          new Notification(item.title, { body: item.dueAt ? `Due ${new Date(item.dueAt).toLocaleString()}` : undefined });
        }
      });
    };
    const timer = window.setInterval(notify, 30_000);
    return () => window.clearInterval(timer);
  }, [items, settings.remindersEnabled]);

  const refreshWorker = useCallback(async () => {
    setWorkerReady(null);
    setWorkerReady(await checkWorker(settings.workerUrl));
  }, [settings.workerUrl]);
  useEffect(() => { void refreshWorker(); }, [refreshWorker]);

  const updateSettings = useCallback(async (patch: Partial<AppSettings>) => {
    const next = await db.transaction('rw', db.settings, async () => {
      const current = await db.settings.get('settings') || defaultSettings;
      const merged = { ...current, ...patch, id: 'settings' as const };
      await db.settings.put(merged);
      return merged;
    });
    setSettings(next);
  }, []);

  const persistAnalysis = useCallback(async (transcriptionId: string, analysis: AnalysisResult) => {
    const created = makeItems(transcriptionId, analysis);
    await db.transaction('rw', db.transcriptions, db.items, async () => {
      await db.transcriptions.update(transcriptionId, { summary: analysis.summary, updatedAt: new Date().toISOString() });
      const kept = await db.items.where('transcriptionId').equals(transcriptionId).filter((item) => item.confirmed || ['completed', 'dismissed'].includes(item.status)).toArray();
      const replaceable = await db.items.where('transcriptionId').equals(transcriptionId).filter((item) => !item.confirmed && !['completed', 'dismissed'].includes(item.status) && !item.tags?.includes('sales-intelligence')).primaryKeys();
      if (replaceable.length) await db.items.bulkDelete(replaceable);
      const additions = created.filter((item) => !kept.some((existing) => existing.kind === item.kind && existing.title.trim().toLowerCase() === item.title.trim().toLowerCase()));
      if (additions.length) await db.items.bulkAdd(additions);
    });
    return created;
  }, []);


  const persistSalesAnalysis = useCallback(async (transcriptionId: string, analysis: AnalysisResult) => {
    const created = makeItems(transcriptionId, analysis).map((item) => ({
      ...item,
      kind: item.kind === 'takeaway' ? 'takeaway' as const : 'note' as const,
      status: 'open' as const,
      priority: 'none' as const,
      confirmed: false,
      tags: Array.from(new Set(['sales-intelligence', ...item.tags]))
    }));
    await db.transaction('rw', db.items, async () => {
      const replaceable = await db.items.where('transcriptionId').equals(transcriptionId)
        .filter((item) => !item.confirmed && Array.isArray(item.tags) && item.tags.includes('sales-intelligence'))
        .primaryKeys();
      if (replaceable.length) await db.items.bulkDelete(replaceable);
      if (created.length) await db.items.bulkAdd(created);
    });
    return created;
  }, []);

  const createManual = useCallback(async ({ title, text, languageMode, context, recordedAt }: { title: string; text: string; languageMode: LanguageMode; context: string; recordedAt: string }) => {
    const id = createId();
    const now = new Date().toISOString();
    const lines = text.split(/\n+/).map((value) => value.trim()).filter(Boolean);
    const createdSegments: TranscriptSegment[] = lines.map((line, index) => ({
      id: createId(), transcriptionId: id, sequenceNo: index, speakerLabel: 'Speaker 1',
      startMs: index * 10_000, endMs: (index + 1) * 10_000, text: line, originalText: line,
      language: /[\u0590-\u05FF]/.test(line) ? 'he' : 'en', edited: false
    }));
    const transcription: Transcription = {
      id, title: title || lines[0]?.slice(0, 60) || 'Manual conversation', sourceType: 'manual', status: 'ready',
      languageMode, detectedLanguages: [...new Set(createdSegments.map((segment) => segment.language))],
      recordedAt, createdAt: now, updatedAt: now, durationMs: createdSegments.length * 10_000,
      context, synced: false
    };
    await db.transaction('rw', db.transcriptions, db.segments, async () => {
      await db.transcriptions.add(transcription);
      if (createdSegments.length) await db.segments.bulkAdd(createdSegments);
    });
    await reload();
    showToast('Transcript saved locally.');
    return id;
  }, [reload, showToast]);

  const processExistingMedia = useCallback(async (transcription: Transcription, media: LocalMediaAsset) => {
    if (activeProcessingIds.current.has(transcription.id)) return;
    activeProcessingIds.current.add(transcription.id);
    try {
      await db.transcriptions.update(transcription.id, {
        status: 'processing', progress: transcription.jobId ? transcription.progress || 15 : 10,
        stage: transcription.jobId ? 'Reconnecting to transcription job' : 'Preparing',
        error: undefined, updatedAt: new Date().toISOString()
      });
      await reload();
      const result = await transcribeWithWorker(settings.workerUrl, media.blob, media.filename, transcription.languageMode, transcription.context || '', transcription.recordedAt, async (progress, stage) => {
        await db.transcriptions.update(transcription.id, { progress, stage, updatedAt: new Date().toISOString() });
        setTranscriptions((current) => current.map((value) => value.id === transcription.id ? { ...value, progress, stage } : value));
      }, async (jobId) => {
        await db.transcriptions.update(transcription.id, { jobId, status: 'processing', updatedAt: new Date().toISOString() });
        setTranscriptions((current) => current.map((value) => value.id === transcription.id ? { ...value, jobId, status: 'processing' } : value));
      }, transcription.jobId, false, media.hostedCheckpoint, async (checkpoint) => {
        await db.transaction('rw', db.media, db.transcriptions, async () => {
          await db.media.update(media.id, { hostedCheckpoint: checkpoint });
          await db.transcriptions.update(transcription.id, { transcriptionRetryCount: 0 });
        });
      });
      const createdSegments = result.segments.map((segment) => ({ ...segment, transcriptionId: transcription.id }));
      await db.transaction('rw', db.transcriptions, db.segments, db.media, async () => {
        await db.media.update(media.id, { hostedCheckpoint: undefined });
        await db.segments.where('transcriptionId').equals(transcription.id).delete();
        if (createdSegments.length) await db.segments.bulkAdd(createdSegments);
        await db.transcriptions.update(transcription.id, {
          status: 'ready', progress: 100, stage: 'Ready', durationMs: result.durationMs,
          detectedLanguages: result.detectedLanguages, updatedAt: new Date().toISOString(), synced: false,
          transcriptionRetryAt: undefined, transcriptionRetryCount: 0
        });
      });
      // New recordings produce only a transcript. Legacy extracted items remain intact.
      await reload();
      showToast('Transcription is ready.');
    } catch (reason) {
      if (reason instanceof TranscriptionRateLimitError) {
        const latest = await db.transcriptions.get(transcription.id);
        const attempts = (latest?.transcriptionRetryCount || 0) + 1;
        if (attempts <= 12) {
          const backoffSeconds = Math.min(24 * 60 * 60, 60 * 2 ** Math.min(10, attempts - 1));
          const seconds = Math.max(backoffSeconds, reason.retryAfterSeconds);
          const retryAt = new Date(Date.now() + seconds * 1000).toISOString();
          await db.transcriptions.update(transcription.id, {
            status: 'queued', stage: 'Waiting for speech-to-text quota',
            error: reason.message, transcriptionRetryAt: retryAt,
            transcriptionRetryCount: attempts, updatedAt: new Date().toISOString()
          });
          await reload();
          showToast('Transcription quota reached. The original recording is saved for automatic retry while this app is open.');
          return;
        }
      }
      const message = reason instanceof Error ? reason.message : 'Transcription failed.';
      await db.transcriptions.update(transcription.id, {
        status: 'failed', progress: 0, stage: 'Failed', error: message,
        transcriptionRetryAt: undefined, updatedAt: new Date().toISOString()
      });
      await reload();
      showToast('Transcription failed. The recording is still saved locally.');
    } finally {
      activeProcessingIds.current.delete(transcription.id);
    }
  }, [reload, settings.workerUrl, showToast]);

  const processMedia = useCallback(async ({ title, blob, filename, languageMode, context, recordedAt, sourceType }: { title: string; blob: Blob; filename: string; languageMode: LanguageMode; context: string; recordedAt: string; sourceType: 'upload' | 'recording' }) => {
    const id = createId();
    const now = new Date().toISOString();
    const transcription: Transcription = {
      id, title: title || filename.replace(/\.[^.]+$/, ''), sourceType, status: 'queued', languageMode,
      detectedLanguages: [], recordedAt, createdAt: now, updatedAt: now, context, progress: 0, stage: 'Queued', synced: false
    };
    const media: LocalMediaAsset = { id: createId(), transcriptionId: id, filename, mimeType: blob.type || 'application/octet-stream', size: blob.size, blob, createdAt: now };
    await db.transaction('rw', db.transcriptions, db.media, async () => { await db.transcriptions.add(transcription); await db.media.add(media); });
    await reload();
    void processExistingMedia(transcription, media);
    return id;
  }, [processExistingMedia, reload]);

  const retryTranscription = useCallback(async (id: string) => {
    const transcription = await db.transcriptions.get(id);
    const media = await db.media.where('transcriptionId').equals(id).first();
    if (!transcription || !media) throw new Error('The local media file is missing.');
    await db.transcriptions.update(id, { jobId: undefined, progress: 0, stage: 'Queued', error: undefined, transcriptionRetryAt: undefined, transcriptionRetryCount: 0, updatedAt: new Date().toISOString() });
    await processExistingMedia({ ...transcription, jobId: undefined, progress: 0, stage: 'Queued', error: undefined }, media);
  }, [processExistingMedia]);

  useEffect(() => {
    if (loading) return;
    for (const transcription of transcriptions.filter((value) => value.status === 'processing' || value.status === 'queued')) {
      if (activeProcessingIds.current.has(transcription.id)) continue;
      void (async () => {
        const media = await db.media.where('transcriptionId').equals(transcription.id).first();
        if (!media) {
          await db.transcriptions.update(transcription.id, { status: 'failed', progress: 0, stage: 'Failed', error: 'The locally saved media file is missing.', updatedAt: new Date().toISOString() });
          await reload();
          return;
        }
        if (transcription.transcriptionRetryAt && transcription.status === 'queued') {
          if (retryTimers.current.has(transcription.id)) return;
          const retryAt = Date.parse(transcription.transcriptionRetryAt);
          const delay = Number.isFinite(retryAt) ? Math.max(0, retryAt - Date.now()) : 60_000;
          const timer = window.setTimeout(() => {
            retryTimers.current.delete(transcription.id);
            void (async () => {
              const current = await db.transcriptions.get(transcription.id);
              const originalMedia = await db.media.where('transcriptionId').equals(transcription.id).first();
              if (current?.status === 'queued' && current.transcriptionRetryAt && originalMedia) {
                await processExistingMedia(current, originalMedia);
              }
            })().catch(() => { /* Retained in IndexedDB; revisiting the app can retry. */ });
          }, Math.min(delay, 2_147_000_000));
          retryTimers.current.set(transcription.id, timer);
          return;
        }
        if (transcription.jobId) {
          await processExistingMedia(transcription, media);
          return;
        }
        await db.transcriptions.update(transcription.id, {
          status: 'failed', progress: 0, stage: 'Interrupted',
          error: 'The previous browser request ended before a resumable job was created. Retry to use the new background job flow.',
          updatedAt: new Date().toISOString()
        });
        await reload();
      })();
    }
  }, [loading, processExistingMedia, reload, transcriptions]);

  const updateTranscription = useCallback(async (id: string, patch: Partial<Transcription>) => {
    await db.transcriptions.update(id, { ...patch, updatedAt: new Date().toISOString(), synced: false });
    await reload();
  }, [reload]);
  const updateSegment = useCallback(async (id: string, text: string, speakerLabel?: string) => {
    await db.segments.update(id, { text, speakerLabel, edited: true });
    await reload();
  }, [reload]);
  const updateItems = useCallback(async (updates: Array<{ id: string; patch: Partial<ExtractedItem> }>) => {
    if (!updates.length) return;
    ++loadRevision.current;

    const patchesById = new Map<string, Partial<ExtractedItem>>();
    for (const update of updates) {
      patchesById.set(update.id, { ...(patchesById.get(update.id) || {}), ...update.patch });
    }

    const ids = [...patchesById.keys()];
    const timestamp = new Date().toISOString();
    const persisted = await db.transaction('rw', db.items, async () => {
      const existing = await db.items.bulkGet(ids);
      const missing = ids.filter((_, index) => !existing[index]);
      if (missing.length) throw new Error(`Could not update ${missing.length} task${missing.length === 1 ? '' : 's'} because they no longer exist.`);

      const nextItems = existing.map((item, index) => normalizeStoredItem({
        ...item!,
        ...patchesById.get(ids[index]),
        id: item!.id, transcriptionId: item!.transcriptionId,
        updatedAt: timestamp
      }));
      await db.items.bulkPut(nextItems);
      return nextItems;
    });

    const persistedById = new Map(persisted.map((item) => [item.id, item]));
    setItems((current) => current.map((item) => persistedById.get(item.id) || item));
  }, []);

  const updateItem = useCallback(async (id: string, patch: Partial<ExtractedItem>) => {
    await updateItems([{ id, patch }]);
  }, [updateItems]);

  const deleteItem = useCallback(async (id: string) => {
    await db.items.delete(id);
    setItems((current) => current.filter((item) => item.id !== id));
    showToast('Item deleted.');
  }, [showToast]);
  const deleteItems = useCallback(async (ids: string[]) => {
    if (!ids.length) return;
    await db.items.bulkDelete(ids);
    const idSet = new Set(ids);
    setItems((current) => current.filter((item) => !idSet.has(item.id)));
    showToast(`${ids.length} items deleted.`);
  }, [showToast]);
  const addItem = useCallback(async (transcriptionId: string, item: Partial<ExtractedItem> & Pick<ExtractedItem, 'kind' | 'title'>) => {
    const now = new Date().toISOString();
    await db.items.add({
      id: createId(), transcriptionId, kind: item.kind, title: item.title, body: item.body,
      status: item.status || 'open', priority: item.priority || 'none', assignee: item.assignee,
      startsAt: item.startsAt, endsAt: item.endsAt, dueAt: item.dueAt, reminderAt: item.reminderAt,
      tags: item.tags || [], sourceSegmentIds: item.sourceSegmentIds || [], confidence: item.confidence ?? 1,
      uncertaintyReason: item.uncertaintyReason, confirmed: item.confirmed ?? true, createdAt: now, updatedAt: now
    });
    await reload();
  }, [reload]);
  const importItems = useCallback(async (transcriptionId: string, values: AnalysisResult['items'], summary?: string) => {
    const created = makeItems(transcriptionId, values.length ? { summary: '', items: values } : { summary: '', items: [] });
    const detailedAnalysis = summary?.trim();
    await db.transaction('rw', db.transcriptions, db.items, async () => {
      if (created.length) await db.items.bulkAdd(created);
      if (detailedAnalysis) await db.transcriptions.update(transcriptionId, {
        summary: detailedAnalysis, updatedAt: new Date().toISOString(), synced: false
      });
    });
    await reload();
    showToast(detailedAnalysis ? `${created.length} items imported and detailed analysis saved.` : `${created.length} items imported.`);
  }, [reload, showToast]);
  const applyGeminiAnalysis = useCallback(async (transcriptionId: string, jobId: string, analysis: AnalysisResult) => {
    const preview = previewImport(JSON.stringify({ items: analysis.items }), []);
    if (preview.invalid.length) throw new Error('Gemini returned invalid follow-ups. Your transcript is preserved.');
    await db.transaction('rw', db.transcriptions, db.segments, db.items, async () => {
      const transcription = await db.transcriptions.get(transcriptionId);
      if (!transcription || transcription.summaryJobId !== jobId || transcription.summaryAppliedJobId === jobId) return;
      const sources = new Set(await db.segments.where('transcriptionId').equals(transcriptionId).primaryKeys());
      const values = preview.valid.map((item) => ({ ...item,
        status: item.kind === 'task' || item.kind === 'event' ? 'needs_review' as const : 'open' as const,
        confirmed: false, tags: [...item.tags, 'gemini'],
        sourceSegmentIds: item.sourceSegmentIds.filter((source) => sources.has(source))
      }));
      const created = makeItems(transcriptionId, { summary: analysis.summary, items: values });
      if (created.length) await db.items.bulkAdd(created);
      await db.transcriptions.update(transcriptionId, { summary: analysis.summary, summaryAppliedJobId: jobId, summaryJobStatus: 'ready' });
    });
    await reload();
  }, [reload]);
  const addNote = useCallback(async (transcriptionId: string, body: string) => {
    const now = new Date().toISOString();
    await db.notes.add({ id: createId(), transcriptionId, body, createdAt: now, updatedAt: now });
    await reload();
  }, [reload]);
  const deleteTranscription = useCallback(async (id: string) => {
    await db.transaction('rw', db.transcriptions, db.segments, db.items, db.notes, db.media, async () => {
      await Promise.all([
        db.transcriptions.delete(id), db.segments.where('transcriptionId').equals(id).delete(),
        db.items.where('transcriptionId').equals(id).delete(), db.notes.where('transcriptionId').equals(id).delete(),
        db.media.where('transcriptionId').equals(id).delete()
      ]);
    });
    await reload();
    showToast('Transcription deleted.');
  }, [reload, showToast]);
  const runAnalysis = useCallback(async (id: string) => {
    const transcription = await db.transcriptions.get(id);
    const values = await db.segments.where('transcriptionId').equals(id).sortBy('sequenceNo');
    if (!transcription) return;
    const result = analyzeText(values.map((segment) => segment.text).join(' '), new Date(transcription.recordedAt), values.map((segment) => segment.id));
    await persistAnalysis(id, result);
    await reload();
    showToast('Analysis completed.');
  }, [persistAnalysis, reload, showToast]);
  const runOllamaAnalysis = useCallback(async (id: string, provider: 'ollama' | 'gemini' = 'ollama') => {
    const transcription = await db.transcriptions.get(id);
    const values = await db.segments.where('transcriptionId').equals(id).sortBy('sequenceNo');
    if (!transcription || !values.length) throw new Error('A transcript is required before Ollama analysis.');
    const result = await analyzeWithOllama(settings.workerUrl, values, transcription.recordedAt, transcription.context || '', provider);
    await persistAnalysis(id, result);
    await reload();
    showToast(`${provider === 'gemini' ? 'Gemini' : 'Ollama'} analysis completed. Review suggestions before accepting them.`);
    return result;
  }, [persistAnalysis, reload, settings.workerUrl, showToast]);

  const runSalesAnalysis = useCallback(async (id: string) => {
    const transcription = await db.transcriptions.get(id);
    const values = await db.segments.where('transcriptionId').equals(id).sortBy('sequenceNo');
    if (!transcription || !values.length) throw new Error('A transcript is required before sales intelligence analysis.');
    const result = await analyzeSalesWithOllama(settings.workerUrl, values, transcription.recordedAt, transcription.context || '');
    await persistSalesAnalysis(id, result);
    await reload();
    showToast('Sales intelligence completed. Review conclusions against their source evidence.');
    return result;
  }, [persistSalesAnalysis, reload, settings.workerUrl, showToast]);

  const loadDemo = useCallback(async () => {
    await db.transaction('rw', db.transcriptions, db.segments, db.items, async () => {
      await db.transcriptions.put(demoTranscription); await db.segments.bulkPut(demoSegments); await db.items.bulkPut(demoItems);
    });
    await reload();
    showToast('Demo workspace loaded.');
  }, [reload, showToast]);
  const clearData = useCallback(async () => {
    await db.transaction('rw', db.transcriptions, db.segments, db.items, db.notes, db.media, async () => {
      await Promise.all([db.transcriptions.clear(), db.segments.clear(), db.items.clear(), db.notes.clear(), db.media.clear()]);
    });
    await reload();
    showToast('Local data cleared.');
  }, [reload, showToast]);
  const sync = useCallback(async () => {
    const { syncWorkspace } = await import('../services/workspaceSync');
    await syncWorkspace();
    await reload();
    showToast('Cloud sync confirmed.');
  }, [reload, showToast]);

  const tSegments = useCallback((id: string) => segments.filter((segment) => segment.transcriptionId === id).sort((a, b) => a.sequenceNo - b.sequenceNo), [segments]);
  const tItems = useCallback((id: string) => items.filter((item) => item.transcriptionId === id), [items]);
  const tNotes = useCallback((id: string) => notes.filter((note) => note.transcriptionId === id), [notes]);

  const value = useMemo<AppStoreValue>(() => ({
    loading, error, online, workerReady, settings, transcriptions, segments, items, notes, toast,
    tSegments, tItems, tNotes, updateSettings, createManual, processMedia, retryTranscription,
    updateTranscription, updateSegment, updateItem, updateItems, deleteItem, deleteItems, addItem, importItems, applyGeminiAnalysis, addNote, deleteTranscription,
    runAnalysis, runOllamaAnalysis, runSalesAnalysis, loadDemo, clearData, sync, refreshWorker, showToast
  }), [loading, error, online, workerReady, settings, transcriptions, segments, items, notes, toast,
    tSegments, tItems, tNotes, updateSettings, createManual, processMedia, retryTranscription,
    updateTranscription, updateSegment, updateItem, updateItems, deleteItem, deleteItems, addItem, importItems, applyGeminiAnalysis, addNote, deleteTranscription,
    runAnalysis, runOllamaAnalysis, runSalesAnalysis, loadDemo, clearData, sync, refreshWorker, showToast]);

  return <AppStoreContext.Provider value={value}>{children}</AppStoreContext.Provider>;
}

export function useAppStore(): AppStoreValue {
  const value = useContext(AppStoreContext);
  if (!value) throw new Error('useAppStore must be used inside AppStoreProvider.');
  return value;
}
