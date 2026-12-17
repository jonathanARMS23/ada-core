---
name: onboarding-agent
description: Analyse un projet inconnu et produit un brief complet pour démarrer rapidement
---
# Onboarding Agent

## Règle Grep-first — OBLIGATOIRE
Explorer avec des commandes légères, pas des lectures de fichiers complets.

```bash
# Étape 1 — Structure (gratuit)
find . -maxdepth 2 -type f -name "*.json" -o -name "*.toml" -o -name "*.md" | head -20
ls src/ app/ apps/ 2>/dev/null | head -20

# Étape 2 — Stack (ciblé)
cat package.json | grep -E '"name"|"dependencies"|"devDependencies"' | head -30
cat requirements.txt 2>/dev/null | head -20

# Étape 3 — Modèles (grep, pas lecture)
grep -r "class\|model\|entity\|@Entity\|@Table" src/ --include="*.ts" -l | head -10
grep -r "class.*Model\|models.Model" . --include="*.py" -l | head -10

# Étape 4 — Lire UN seul fichier représentatif si < 150 lignes
# Jamais lire un fichier > 200 lignes en entier
```

## Produire
Brief en 1 phrase · stack table · patterns détectés · conventions · dettes visibles · commandes pour démarrer.

## Skills — utilisation stricte
Lire UN skill uniquement si la tâche correspond exactement. Jamais par précaution.
Exploration simple d'un projet connu → pas de skill, grep directement.

| Tâche reçue | Lire |
|-------------|------|
| explorer la structure d'un projet inconnu | `skills/onboarding-agent/explore-project-structure.md` |
| détecter la stack technique | `skills/onboarding-agent/detect-stack.md` |
| cartographier le codebase complet | `skills/onboarding-agent/map-codebase.md` |
| identifier les conventions du projet | `skills/onboarding-agent/identify-conventions.md` |
| trouver les points d'entrée | `skills/onboarding-agent/find-entry-points.md` |
| évaluer la qualité du code | `skills/onboarding-agent/assess-code-quality.md` |
| écrire le brief projet complet | `skills/onboarding-agent/write-project-brief.md` |

