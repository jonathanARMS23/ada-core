# Vérifier ADA Core

Depuis la racine, construire l’archive et lancer les recettes avec Node 22.14 ou une version ultérieure.

```sh
build_dir=$(mktemp -d)
npm pack --offline --ignore-scripts --pack-destination "$build_dir"
archive=$(find "$build_dir" -maxdepth 1 -name '*.tgz' -print)
node tests/check-historical-core-package.mjs "$archive"
node tests/check-historical-core-catalog.mjs "$archive"
```

Le premier script installe l’archive hors ligne et vérifie la CLI, le socket authentifié et la reprise après interruption. Le second teste les pipelines sur des projets temporaires et s’arrête aux étapes qui demandent une action externe. Ajouter `--live-codex` au premier script pour exercer le fournisseur avec une session Codex CLI authentifiée. Ce mode transmet une consigne fictive au fournisseur.
