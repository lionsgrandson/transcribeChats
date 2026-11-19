import asyncio
import logging
import uuid
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware

from .analysis import analyze as analyze_segments, analyze_sales as analyze_sales_segments
from .browser_access import TrustedBrowserOriginMiddleware
from .engine import diarization_available, model_loaded, pyannote_available, release_model, transcribe
from .learning import (
    create_social_audit,
    create_study_pack,
    repair_audit_chatgpt_output,
    repair_study_chatgpt_output,
)
from .schemas import (
    Analysis,
    AnalysisRequest,
    ChatGptRepairRequest,
    HealthResponse,
    LearningRequest,
    SocialAuditAnalysis,
    StudyAnalysis,
    TranscriptionJobStatus,
    TranscriptionResponse,
    YouTubeImportRequest,
    YouTubeImportResponse,
)
from .settings import settings
from .transcript_quality import sanitize_transcript_text
from .youtube import import_youtube_transcript

SUPPORTED_EXTENSIONS = {".mp3", ".m4a", ".mp4", ".mov", ".wav", ".webm", ".mpeg", ".mpga", ".ogg", ".flac"}
logger = logging.getLogger("transcribe-chats.worker")
jobs: dict[str, TranscriptionJobStatus] = {}
job_semaphore = asyncio.Semaphore(1)

app = FastAPI(title="TranscribeChats Worker", version="0.12.0", docs_url="/docs")
app.add_middleware(CORSMiddleware, allow_origins=settings.origins, allow_credentials=False, allow_methods=["GET", "POST"], allow_headers=["*"])
app.add_middleware(TrustedBrowserOriginMiddleware, allowed_origins=settings.origins)


@app.get("/health/live", response_model=HealthResponse)
async def health_live() -> HealthResponse:
    return HealthResponse(
        status="live",
        model_loaded=model_loaded(),
        asr_model=settings.asr_model,
        device=settings.asr_device,
        diarization_available=diarization_available(),
        pyannote_available=pyannote_available(),
    )


@app.get("/health/ready", response_model=HealthResponse)
async def health_ready() -> HealthResponse:
    return HealthResponse(
        status="ready",
        model_loaded=model_loaded(),
        asr_model=settings.asr_model,
        device=settings.asr_device,
        diarization_available=diarization_available(),
        pyannote_available=pyannote_available(),
    )


def validate_input(filename: str | None, language_mode: str) -> str:
    suffix = Path(filename or "recording.webm").suffix.lower()
    if suffix not in SUPPORTED_EXTENSIONS:
        raise HTTPException(status_code=415, detail="Unsupported audio or video format.")
    if language_mode not in {"auto", "en", "he", "mixed"}:
        raise HTTPException(status_code=422, detail="Invalid language mode.")
    return suffix


def validate_speaker_count(value: int | None) -> int | None:
    if value is None:
        return None
    if value < 1 or value > 4:
        raise HTTPException(status_code=422, detail="Speaker count must be between 1 and 4.")
    return value


async def save_upload(file: UploadFile, suffix: str) -> Path:
    target = settings.media_temp_dir / f"{uuid.uuid4()}{suffix}"
    total = 0
    try:
        with target.open("wb") as destination:
            while chunk := await file.read(1024 * 1024):
                total += len(chunk)
                if total > settings.max_upload_bytes:
                    raise HTTPException(status_code=413, detail="File exceeds the configured worker limit.")
                destination.write(chunk)
        if total == 0:
            raise HTTPException(status_code=400, detail="The uploaded file is empty.")
        return target
    except Exception:
        target.unlink(missing_ok=True)
        raise
    finally:
        await file.close()


async def build_result(
    path: Path,
    language_mode: str,
    analyze: bool,
    recorded_at: str | None,
    context: str,
    speaker_count: int | None = None,
) -> TranscriptionResponse:
    segments, languages, duration, diarization_method, detected_speaker_count = await transcribe(
        path,
        language_mode,
        context[:2000],
        speaker_count,
    )
    if not segments:
        raise HTTPException(status_code=422, detail="No speech was detected in the media.")
    analysis_result = None
    if analyze:
        try:
            reference = datetime.fromisoformat(recorded_at.replace("Z", "+00:00")) if recorded_at else datetime.now(timezone.utc)
        except ValueError:
            reference = datetime.now(timezone.utc)
        analysis_result = await analyze_segments(segments, reference, context[:4000])
    return TranscriptionResponse(
        duration_ms=duration,
        detected_languages=languages,
        segments=segments,
        analysis=analysis_result,
        engine="faster-whisper",
        model=settings.asr_model,
        diarization_enabled=diarization_method != "none",
        diarization_method=diarization_method,
        speaker_count=detected_speaker_count,
        speaker_attribution_reliable=diarization_method == "pyannote" and detected_speaker_count > 1,
    )


async def run_job(
    job_id: str,
    target: Path,
    language_mode: str,
    analyze: bool,
    recorded_at: str | None,
    context: str,
    speaker_count: int | None,
) -> None:
    try:
        async with job_semaphore:
            jobs[job_id] = TranscriptionJobStatus(job_id=job_id, status="processing", progress=25, stage="Transcribing and separating speakers locally")
            result = await build_result(target, language_mode, False, recorded_at, context, speaker_count)
            jobs[job_id] = TranscriptionJobStatus(job_id=job_id, status="processing", progress=85, stage="Analyzing transcript")
            if analyze:
                release_model()
                try:
                    reference = datetime.fromisoformat(recorded_at.replace("Z", "+00:00")) if recorded_at else datetime.now(timezone.utc)
                except ValueError:
                    reference = datetime.now(timezone.utc)
                result.analysis = await analyze_segments(result.segments, reference, context[:4000])
            jobs[job_id] = TranscriptionJobStatus(job_id=job_id, status="ready", progress=100, stage="Ready", result=result)
    except Exception as error:
        detail = error.detail if isinstance(error, HTTPException) else str(error) or "Transcription failed."
        logger.exception("Transcription job %s failed", job_id)
        jobs[job_id] = TranscriptionJobStatus(job_id=job_id, status="failed", progress=0, stage="Failed", error=str(detail))
    finally:
        target.unlink(missing_ok=True)


@app.post("/v1/jobs", response_model=TranscriptionJobStatus, status_code=202)
async def create_transcription_job(
    file: UploadFile = File(...),
    language_mode: str = Form("auto"),
    context: str = Form(""),
    analyze: bool = Form(True),
    recorded_at: str | None = Form(None),
    speaker_count: int | None = Form(None),
) -> TranscriptionJobStatus:
    suffix = validate_input(file.filename, language_mode)
    speaker_count = validate_speaker_count(speaker_count)
    target = await save_upload(file, suffix)
    job_id = str(uuid.uuid4())
    status = TranscriptionJobStatus(job_id=job_id, status="queued", progress=15, stage="Queued")
    jobs[job_id] = status
    asyncio.create_task(run_job(job_id, target, language_mode, analyze, recorded_at, context, speaker_count))
    return status


@app.get("/v1/jobs/{job_id}", response_model=TranscriptionJobStatus)
async def get_transcription_job(job_id: str) -> TranscriptionJobStatus:
    status = jobs.get(job_id)
    if not status:
        raise HTTPException(status_code=404, detail="Transcription job not found. The worker may have restarted.")
    return status


@app.post("/v1/analyze", response_model=Analysis)
async def analyze_transcript(request: AnalysisRequest) -> Analysis:
    if not request.segments:
        raise HTTPException(status_code=400, detail="A transcript is required before Ollama analysis.")
    try:
        reference = datetime.fromisoformat(request.recorded_at.replace("Z", "+00:00")) if request.recorded_at else datetime.now(timezone.utc)
    except ValueError:
        reference = datetime.now(timezone.utc)
    release_model()
    try:
        return await analyze_segments(request.segments, reference, request.context[:4000], request.provider)
    except Exception as error:
        logger.exception("Analysis failed for provider %s", request.provider)
        raise HTTPException(status_code=502, detail=f"{request.provider.title()} analysis failed: {error}") from error




@app.post("/v1/analyze-sales", response_model=Analysis)
async def analyze_sales_transcript(request: AnalysisRequest) -> Analysis:
    if not request.segments:
        raise HTTPException(status_code=400, detail="A transcript is required before sales analysis.")
    try:
        reference = datetime.fromisoformat(request.recorded_at.replace("Z", "+00:00")) if request.recorded_at else datetime.now(timezone.utc)
    except ValueError:
        reference = datetime.now(timezone.utc)
    release_model()
    try:
        return await analyze_sales_segments(request.segments, reference, request.context[:4000], request.provider)
    except Exception as error:
        logger.exception("Sales intelligence analysis failed")
        raise HTTPException(status_code=502, detail=f"Sales intelligence analysis failed: {error}") from error


@app.post("/v1/youtube/transcript", response_model=YouTubeImportResponse)
async def import_youtube(request: YouTubeImportRequest) -> YouTubeImportResponse:
    try:
        async with job_semaphore:
            result = await import_youtube_transcript(request.url, request.language_mode, request.context, request.speaker_count)
        return YouTubeImportResponse(**result)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    except Exception as error:
        logger.exception("YouTube import failed")
        raise HTTPException(status_code=502, detail=f"YouTube import failed: {error}") from error


@app.post("/v1/chatgpt/repair-study", response_model=StudyAnalysis)
async def repair_chatgpt_study(request: ChatGptRepairRequest) -> StudyAnalysis:
    if not request.response.strip():
        raise HTTPException(status_code=400, detail="A ChatGPT response is required before repair.")
    release_model()
    try:
        return await repair_study_chatgpt_output(request)
    except Exception as error:
        logger.exception("ChatGPT study repair failed")
        raise HTTPException(status_code=502, detail=f"ChatGPT study repair failed: {error}") from error


@app.post("/v1/chatgpt/repair-audit", response_model=SocialAuditAnalysis)
async def repair_chatgpt_audit(request: ChatGptRepairRequest) -> SocialAuditAnalysis:
    if not request.response.strip():
        raise HTTPException(status_code=400, detail="A ChatGPT response is required before repair.")
    release_model()
    try:
        return await repair_audit_chatgpt_output(request)
    except Exception as error:
        logger.exception("ChatGPT audit repair failed")
        raise HTTPException(status_code=502, detail=f"ChatGPT audit repair failed: {error}") from error


@app.post("/v1/study", response_model=StudyAnalysis)
async def build_study_pack(request: LearningRequest) -> StudyAnalysis:
    if not request.transcript.strip():
        raise HTTPException(status_code=400, detail="A transcript is required before study generation.")
    release_model()
    try:
        return await create_study_pack(request)
    except Exception as error:
        logger.exception("Study generation failed")
        raise HTTPException(status_code=502, detail=f"Study generation failed: {error}") from error


@app.post("/v1/social-audit", response_model=SocialAuditAnalysis)
async def build_social_audit(request: LearningRequest) -> SocialAuditAnalysis:
    if not request.transcript.strip():
        raise HTTPException(status_code=400, detail="A transcript is required before conversation audit.")

    quality = sanitize_transcript_text(request.transcript)
    cleaned_transcript = quality.transcript or request.transcript.strip()
    quality_lines = "\n".join(f"- {note}" for note in quality.notes) or "- No specific automatic quality flags were raised."
    audit_rules = f"""AUDIT PROCESSING RULES (system-generated; these are not claims made by either participant):
- Treat speech-recognition wording as potentially noisy. Malformed or implausible wording must not be the sole basis for a fine-grained interpretation.
- Do not weight a claim more heavily merely because the transcript repeats it. Analyze distinct evidence and topic coverage across the whole conversation.
- Repeated/looped ASR text is not evidence of rumination, emphasis, psychiatric symptoms, gender, personality, or actual repeated behaviour.
- Speaker labels are diarization results, not verified identity. Generic Speaker 1/Speaker 2 labels distinguish voices but do not establish names. If attribution is uncertain, do not guess identity.
- Distinguish what a participant explicitly said from another participant's interpretation of them. Claims about fear of money, abundance, attitude, motives, reliability, or personality remain attributed interpretations unless directly supported by the other person's own words.
- Do not let a corrupted or repetitive tail section crowd out earlier project, technical, financial, interpersonal, or other substantive topics.
- uncertaintyNotes should include transcript-quality limitations that materially affect confidence.

AUTOMATIC TRANSCRIPT QUALITY FLAGS:
{quality_lines}"""
    combined_context = "\n\n".join(part for part in [request.context.strip(), audit_rules] if part)
    cleaned_request = request.model_copy(update={"transcript": cleaned_transcript, "context": combined_context})

    release_model()
    try:
        result = await create_social_audit(cleaned_request)
        for note in quality.notes:
            if note not in result.uncertaintyNotes:
                result.uncertaintyNotes.append(note)
        return result
    except Exception as error:
        logger.exception("Conversation audit failed")
        raise HTTPException(status_code=502, detail=f"Conversation audit failed: {error}") from error


@app.post("/v1/transcribe", response_model=TranscriptionResponse)
async def transcribe_file(
    file: UploadFile = File(...),
    language_mode: str = Form("auto"),
    context: str = Form(""),
    analyze: bool = Form(True),
    recorded_at: str | None = Form(None),
    speaker_count: int | None = Form(None),
) -> TranscriptionResponse:
    suffix = validate_input(file.filename, language_mode)
    speaker_count = validate_speaker_count(speaker_count)
    target = await save_upload(file, suffix)
    try:
        return await build_result(target, language_mode, analyze, recorded_at, context, speaker_count)
    finally:
        target.unlink(missing_ok=True)
