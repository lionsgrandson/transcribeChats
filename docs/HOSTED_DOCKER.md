# Optional website with local Docker inference

**Production now uses [fully online transcription](HOSTED_ONLINE.md).** This document describes the optional desktop-only engine configuration.

With local engine mode selected, the website uses the desktop
transcription process on the computer where the browser is open:

1. Audio/video is saved in the website's existing browser database.
2. The browser uploads it directly to `http://localhost:8787/v1/jobs` and polls
   that Docker job. Faster-Whisper `large-v3` runs on CUDA, with the same speaker
   separation as the desktop app. Hebrew is the default for new workspaces.
3. **Analyze with Ollama** sends the transcript to the same worker, explicitly
   selecting Ollama (`qwen3:30b`). Hebrew conversations receive Hebrew analysis.
   Transcription does not automatically run analysis, matching the desktop flow.

The website retains its HTTPS origin, guest/account database selection and
existing records. Engine choice does not migrate, delete, sign out or sync data.
It does not depend on the unavailable Cloudflare inference Worker.

## Run on this computer

Keep Docker Desktop and Ollama running. From this checkout:

```powershell
docker compose up -d --build transcription-worker
curl.exe http://localhost:8787/health/ready
```

The Compose project is named `transcribechats` and reuses its existing model
volume. Existing private pyannote/Ollama configuration belongs in ignored `.env`.
The published port is bound to `127.0.0.1`. CORS allows only the listed desktop
origins and `https://transcribe-chats.pages.dev`. Browser requests from other
origins are rejected before uploads or inference execute.

Open **Settings → Transcription engine → Check**. If Chrome asks to connect to
apps on this computer, allow it for this site. Do not disable browser security.
On another device, localhost refers to that other device; this setup needs the
browser and Docker on the same computer.

An existing `.env` that overrides `CORS_ORIGINS` must include
`https://transcribe-chats.pages.dev`, then recreate the worker with Compose.

## Build and release

Public `.env.production` selects `VITE_TRANSCRIPTION_ENGINE=local-worker`,
`VITE_WORKER_URL=http://localhost:8787`, `VITE_RUNTIME_MODE=hosted` and
`VITE_DEFAULT_TRANSCRIPT_LANGUAGE=he`. Inference location is separate from hosted
account/storage isolation. The explicit local engine wins over a stale cloud URL
override, including upload limits and Ollama controls.

Run `npm run check`, the Python worker tests and the relevant browser journeys.
The guarded publisher still requires a clean, committed `origin/cloudflare`
release. In local-engine mode it verifies Docker readiness and production CORS,
then publishes Pages without deploying or requiring Cloudflare AI/Gemini.
Optional public account configuration remains in ignored production overrides.

To release with the public defaults and existing public account overrides:

```powershell
node --env-file=.env.production --env-file=.env.production.local scripts/publish.mjs
```

Set `VITE_TRANSCRIPTION_ENGINE=cloud` and an HTTPS `VITE_CLOUD_TRANSCRIBE_URL` to
build a cloud-only release instead. It requires its own healthy hosted backend.
