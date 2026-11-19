// Website/account storage and inference location are independent. A hosted
// release contacts localhost only when explicitly built for the Docker engine.
export function isLocalOrigin(hostname: string = window.location.hostname): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' ||
    /^192\.168\./.test(hostname) || /^10\./.test(hostname) || /^172\.(1[6-9]|2\d|3[01])\./.test(hostname);
}

export const hostedRuntime = import.meta.env.VITE_RUNTIME_MODE === 'hosted' || !isLocalOrigin();
export const localWorkerEnabled = import.meta.env.VITE_TRANSCRIPTION_ENGINE === 'local-worker' ||
  (!hostedRuntime && !import.meta.env.VITE_CLOUD_TRANSCRIBE_URL?.trim());
export const cloudTranscription = !localWorkerEnabled && Boolean(import.meta.env.VITE_CLOUD_TRANSCRIBE_URL?.trim());
export const cloudTranscriptionUrl = cloudTranscription ? import.meta.env.VITE_CLOUD_TRANSCRIBE_URL?.trim() : undefined;
export const hostedAnalysisEnabled = import.meta.env.VITE_ENABLE_HOSTED_ANALYSIS !== 'false';

export function requireLocalWorker(): void {
  if (!localWorkerEnabled) throw new Error('This action requires the local Docker engine. Open the local application or a website configured for that engine.');
}
