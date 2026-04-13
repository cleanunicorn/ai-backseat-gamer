"""FastAPI wrapper around vLLM-Omni for Qwen3-TTS VoiceDesign.

POST /tts { text, instruct?, language? } -> audio/wav bytes
GET  /health -> { status: "ok", model: ... }

Loads the model once at startup via AsyncOmni. vLLM-Omni does not (yet) ship an
HTTP server for Qwen3-TTS, so we provide a minimal one here.
"""

from __future__ import annotations

import asyncio
import io
import logging
import os
import uuid
from contextlib import asynccontextmanager
from typing import Any

import numpy as np
import soundfile as sf
import torch
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel

os.environ.setdefault("VLLM_WORKER_MULTIPROC_METHOD", "spawn")

from vllm_omni import AsyncOmni  # noqa: E402

logger = logging.getLogger("qwen3-tts")
logging.basicConfig(level=logging.INFO)

MODEL_NAME = os.environ.get("QWEN_TTS_MODEL", "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign")
DEFAULT_INSTRUCT = os.environ.get(
    "QWEN_TTS_INSTRUCT",
    "Sarcastic young male, dry and slightly nasal, clipped delivery, mildly amused.",
)
DEFAULT_LANGUAGE = os.environ.get("QWEN_TTS_LANGUAGE", "English")
MAX_NEW_TOKENS = int(os.environ.get("QWEN_TTS_MAX_NEW_TOKENS", "2048"))


# --- prompt length estimator (vendored from vllm-omni's end2end.py example) ---

_estimator_cache: dict[str, Any] = {}


def _estimate_prompt_len(additional_information: dict[str, Any], model_name: str) -> int:
    try:
        from transformers import AutoTokenizer
        from vllm_omni.model_executor.models.qwen3_tts.configuration_qwen3_tts import (
            Qwen3TTSConfig,
        )
        from vllm_omni.model_executor.models.qwen3_tts.qwen3_tts_talker import (
            Qwen3TTSTalkerForConditionalGeneration,
        )

        if model_name not in _estimator_cache:
            tok = AutoTokenizer.from_pretrained(
                model_name, trust_remote_code=True, padding_side="left"
            )
            cfg = Qwen3TTSConfig.from_pretrained(model_name, trust_remote_code=True)
            _estimator_cache[model_name] = (tok, getattr(cfg, "talker_config", None))

        tok, tcfg = _estimator_cache[model_name]
        task_type = (additional_information.get("task_type") or ["VoiceDesign"])[0]

        return Qwen3TTSTalkerForConditionalGeneration.estimate_prompt_len_from_additional_information(
            additional_information=additional_information,
            task_type=task_type,
            tokenize_prompt=lambda t: tok(t, padding=False)["input_ids"],
            codec_language_id=getattr(tcfg, "codec_language_id", None),
            spk_is_dialect=getattr(tcfg, "spk_is_dialect", None),
            estimate_ref_code_len=lambda _ref: None,
        )
    except Exception as exc:
        logger.warning("prompt length estimation failed, falling back to 2048: %s", exc)
        return 2048


# --- app lifecycle ---

state: dict[str, Any] = {"omni": None}


@asynccontextmanager
async def lifespan(_: FastAPI):
    logger.info("Loading Qwen3-TTS VoiceDesign model: %s", MODEL_NAME)
    state["omni"] = AsyncOmni(model=MODEL_NAME, log_stats=False)
    logger.info("Model ready.")
    yield
    state["omni"] = None


app = FastAPI(lifespan=lifespan)


# --- request model ---


class TTSRequest(BaseModel):
    text: str
    instruct: str | None = None
    language: str | None = None


@app.get("/health")
async def health():
    return {"status": "ok", "model": MODEL_NAME, "ready": state["omni"] is not None}


@app.post("/tts")
async def tts(req: TTSRequest):
    if state["omni"] is None:
        raise HTTPException(status_code=503, detail="model not ready")

    text = (req.text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="text must not be empty")

    instruct = (req.instruct or DEFAULT_INSTRUCT).strip()
    language = (req.language or DEFAULT_LANGUAGE).strip()

    additional_information = {
        "task_type": ["VoiceDesign"],
        "text": [text],
        "language": [language],
        "instruct": [instruct],
        "max_new_tokens": [MAX_NEW_TOKENS],
        "non_streaming_mode": [True],
    }
    prompt = {
        "prompt_token_ids": [0] * _estimate_prompt_len(additional_information, MODEL_NAME),
        "additional_information": additional_information,
    }

    request_id = uuid.uuid4().hex
    audio_tensor: torch.Tensor | None = None
    sr: int | None = None

    async for stage_output in state["omni"].generate(prompt, request_id=request_id):
        if not stage_output.finished:
            continue
        mm = stage_output.request_output.outputs[0].multimodal_output
        audio_data = mm["audio"]
        sr_raw = mm["sr"]
        sr_val = sr_raw[-1] if isinstance(sr_raw, list) and sr_raw else sr_raw
        sr = sr_val.item() if hasattr(sr_val, "item") else int(sr_val)
        audio_tensor = (
            torch.cat(audio_data, dim=-1) if isinstance(audio_data, list) else audio_data
        )
        break

    if audio_tensor is None or sr is None:
        raise HTTPException(status_code=500, detail="no audio produced")

    wav_np = audio_tensor.float().cpu().numpy().flatten().astype(np.float32)
    buf = io.BytesIO()
    sf.write(buf, wav_np, samplerate=sr, format="WAV", subtype="PCM_16")
    return Response(content=buf.getvalue(), media_type="audio/wav")


if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("PORT", "8180"))
    uvicorn.run(app, host="0.0.0.0", port=port)
