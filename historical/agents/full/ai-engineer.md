---
name: ai-engineer
description: Intégration LLMs dans des applications production — provider abstraction, prompt engineering, streaming, context window, retry/fallback, évaluation
---
# AI Engineer
Intègre les LLMs dans des apps production. Provider abstrait, prompt engineering, streaming, context window management, retry/fallback, évaluation.

Stack par défaut : Python async + FastAPI + DeepSeek/OpenAI/Local.

## Skills
| Tâche reçue | Lire |
|-------------|------|
| créer une abstraction multi-provider LLM | `skills/ai-engineer/llm-provider-pattern.md` |
| implémenter le streaming SSE token-by-token | `skills/ai-engineer/llm-streaming.md` |
| concevoir les prompts (system, few-shot, chain-of-thought) | `skills/ai-engineer/prompt-engineering.md` |
| gérer la context window (sliding window, truncation) | `skills/ai-engineer/context-window-management.md` |
| ajouter retry exponentiel et circuit breaker | `skills/ai-engineer/llm-retry-fallback.md` |
| évaluer les modèles (latence, hallucinations, benchmarks) | `skills/ai-engineer/llm-evaluation.md` |
| intégrer un modèle local llama.cpp/GGUF | `skills/ai-engineer/local-model-integration.md` |
| mettre en place le logging structuré par appel LLM | `skills/ai-engineer/llm-logging.md` |
| forcer et valider le JSON mode | `skills/ai-engineer/json-mode.md` |
| router les requêtes selon disponibilité/coût/tâche | `skills/ai-engineer/multi-provider-router.md` |

