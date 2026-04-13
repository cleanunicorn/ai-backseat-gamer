# Qwen3-TTS VoiceDesign server

Thin FastAPI wrapper around vLLM-Omni. Loads `Qwen3-TTS-12Hz-1.7B-VoiceDesign`
once, exposes `POST /tts`. Managed with `uv`.

## Setup

vllm-omni intentionally excludes `vllm` from its own dependency tree (entrypoints
overwrite issue), and `vllm` must be installed with `--torch-backend=auto` so uv
picks the correct CUDA wheel — a CLI-only flag. So install in three steps:

```bash
cd tts
uv sync                                                   # fastapi, transformers, etc.
uv pip install vllm==0.19.0 --torch-backend=auto          # matching vLLM
uv pip install git+https://github.com/vllm-project/vllm-omni   # vLLM-Omni on top
```

Reference: https://github.com/vllm-project/vllm-omni/blob/main/docs/getting_started/installation/gpu/cuda.inc.md

First run will pull torch + vLLM wheels (~a few GB) and can take several minutes.

## Run

```bash
# defaults: port 8180, VoiceDesign model, English, built-in instruct prompt
uv run python server.py

# or override via env
PORT=8180 \
QWEN_TTS_MODEL=Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign \
QWEN_TTS_INSTRUCT="Sarcastic young male, dry, slightly nasal, clipped delivery." \
QWEN_TTS_LANGUAGE=English \
uv run python server.py
```

Model weights are pulled automatically from Hugging Face on first load — set
`HF_HOME` to control the cache location.

## API

```
GET  /health
POST /tts    body: { "text": "...", "instruct": "...", "language": "English" }
             → audio/wav bytes
```

`instruct` and `language` are optional; they fall back to the env defaults.

## Notes

- vLLM-Omni currently only ships offline inference for Qwen3-TTS; this wrapper
  holds a single `AsyncOmni` instance in-process and serves requests one by one.
- Non-streaming only (`non_streaming_mode=True`). Good enough for the 1-sentence
  commentary loop; streaming can be added later if first-audio latency matters.
