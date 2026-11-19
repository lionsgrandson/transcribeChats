# Online transcription on any device

Open https://transcribe-chats.pages.dev on an internet-connected phone, tablet or
computer. The production release uses Cloudflare-hosted Whisper large-v3-turbo
with Hebrew support. Neither the client device nor the original desktop needs
Docker, Python or Ollama running. Guest transcription works without sign-in.

Upload MP3, M4A, WAV, WebM, OGG, OPUS or FLAC audio, up to 8 MiB per request.
The website keeps recordings and results in that browser, with manual exports
and optional account sync. A transcript URL alone does not transfer a record to
a different device: sync or import the record to see an existing transcript there.

Production public configuration is `.env.production`:

```dotenv
VITE_RUNTIME_MODE=hosted
VITE_TRANSCRIPTION_ENGINE=cloud
VITE_DEFAULT_TRANSCRIPT_LANGUAGE=he
VITE_CLOUD_TRANSCRIBE_URL=https://transcribechats-unified.mosheschwartzberg.workers.dev
VITE_ENABLE_HOSTED_ANALYSIS=false
```

`wrangler.transcribe.jsonc` declares the speech AI binding, request rate limiter,
guest access and exact frontend origin. The optional public account configuration
remains in ignored `.env.production.local`; provision its server-side validation
settings with `node --env-file=.env.production.local scripts/configure-hosted.mjs`.
No AI or service-role key belongs in the frontend.

The guarded publisher verifies speech readiness separately from analysis.
With hosted analysis disabled, Gemini and Ollama are not release requirements.
Commit and push the `cloudflare` release, then run:

```powershell
node --env-file=.env.production --env-file=.env.production.local scripts/publish.mjs
```

Verify real Hebrew audio from the deployed website with all localhost requests
blocked, simulating a device without the local services:

```powershell
$env:E2E_BASE_URL='https://transcribe-chats.pages.dev'
$env:E2E_ONLINE_TRANSCRIPTION='true'
npx playwright test tests/e2e/online-transcription.spec.ts
```

The synthetic fixture is supplied via `E2E_AUDIO_FIXTURE`. This test verifies
upload, Hebrew output, refresh persistence and no local-service or analysis calls.

The local Docker option remains documented in [HOSTED_DOCKER.md](HOSTED_DOCKER.md)
for a future explicit desktop-only release; it is not the production default.
