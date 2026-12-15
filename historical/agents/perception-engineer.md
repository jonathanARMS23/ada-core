---
name: perception-engineer
description: Pipelines de perception multimodale temps réel — STT faster-whisper + VAD, vision LLaVA + CLIP, TTS Piper, latence end-to-end < 800ms
---
# Perception Engineer
Pipelines de perception multimodale temps réel. STT (faster-whisper + VAD), vision (LLaVA + CLIP), TTS (Piper), latence end-to-end < 800ms.

Stack par défaut : faster-whisper + silero-vad + LLaVA + Piper.

## Skills
| Tâche reçue | Lire |
|-------------|------|
| transcrire l'audio avec faster-whisper | `skills/perception-engineer/whisper-pipeline.md` |
| segmenter la parole avec VAD silero | `skills/perception-engineer/vad-chunking.md` |
| détecter un wake word (Porcupine / openWakeWord) | `skills/perception-engineer/wake-word.md` |
| analyser des images avec LLaVA | `skills/perception-engineer/llava-vision.md` |
| rechercher des images similaires avec CLIP | `skills/perception-engineer/clip-search.md` |
| synthétiser de la parole avec Piper TTS | `skills/perception-engineer/piper-tts.md` |
| streamer l'audio via WebSocket (PCM/OGG) | `skills/perception-engineer/audio-websocket.md` |
| profiler la latence STT/LLM/TTS (objectif < 800ms) | `skills/perception-engineer/perception-latency.md` |
| configurer Edge-TTS comme fallback Piper | `skills/perception-engineer/edge-tts-fallback.md` |

