# ADA Core historique

Pour un premier essai déterministe sans compte ni clé, suivez le [guide de cinq minutes](../README.md#essayez-en-5-minutes).

Ce paquet Node 22.14+ embarque le coordinateur historique, ses pipelines, le routage et les ressources d’agents et de skills sélectionnées. L’interface CLI du cœur historique couvre la planification et l’exécution locale par un adaptateur, l’état, l’annulation et la reprise.

```sh
npm install --offline --ignore-scripts /chemin/byarms-ada-core-historical-0.2.0-internal.7.tgz
npx --no-install ada-core-historical run ./profil solo codex 'Rédiger une section de documentation'
npx --no-install ada-core-historical plan ./profil api-design
npx --no-install ada-core-historical run ./profil api-design ./adaptateur.cjs 'Concevoir une API'
npx --no-install ada-core-historical status ./profil ID_DU_RUN
npx --no-install ada-core-historical cancel ./profil ID_DU_RUN
npx --no-install ada-core-historical resume ./profil ID_DU_RUN ./adaptateur.cjs
```

Utiliser un profil dédié au cœur historique. L’adaptateur est un module CommonJS local de confiance qui exporte une fonction asynchrone. Il reçoit la phase, le prompt, le prompt de l’agent, le signal d’annulation et les identifiants du run et de la tentative. Il renvoie un objet avec `summary` et, éventuellement, `tokens`, `cost` et `outputs` au format du coordinateur. Il peut appeler `recordCompletion(result)` lorsqu’il dispose d’une confirmation durable du résultat. Il doit respecter le signal d’annulation et laisser la tentative sans reçu si son résultat est incertain.

Le reçu permet de terminer le rapprochement après un arrêt entre la confirmation et l’écriture de l’état du coordinateur. En l’absence de reçu, la CLI signale une intervention requise et ne soumet pas la phase à l’adaptateur une seconde fois. L’annulation est définitive pour le run. Le candidat propose également l’adaptateur intégré `codex`. Avec une session Codex CLI authentifiée, remplacer le chemin de l’adaptateur local par `codex` dans les commandes `run` et `resume`. Il utilise un répertoire de travail temporaire, une session éphémère et le bac à sable en lecture seule. Les phases à effet de bord, de snapshot ou de compensation sont refusées avant leur démarrage par cet adaptateur. Les descriptions et prompts d’agents des phases exécutées sont transmis au fournisseur.

En cas d’annulation, le processus local du fournisseur est arrêté. Le fournisseur peut avoir reçu la demande avant l’annulation. La CLI ne resoumet pas une tentative dont le résultat reste incertain.

Commandes locales supplémentaires : `help`, `version`, `agents`, `classify <description>`. L’adaptateur `ollama` utilise le serveur en boucle locale et le modèle déjà installé indiqué par `ADA_CORE_OLLAMA_MODEL`. `ADA_CORE_OLLAMA_URL` permet de choisir son port. Les poids du modèle restent hors du paquet.

Le profil dédié est le premier argument des commandes locales de données :

- `bank ./profil stats` et `memory ./profil search 'requête'` accèdent à la banque historique.
- `skill ./profil list` liste les manifestes embarqués et les skills installés du profil.
- `plugins ./profil list` consulte le registre local. L’installation accepte un chemin local et conserve les vérifications de signature du gestionnaire historique.
- `control ./profil protocol`, `list` et `next <runId>` utilisent le coordinateur local. Ces commandes ne démarrent aucun serveur.

`control ./profil serve` lance au premier plan le transport JSON-RPC historique sur un socket Unix dédié au Core, avec HMAC par profil et protection contre le rejeu. Le registre autonome expose la santé, les capacités, les pipelines, les skills et la consultation des runs. Les mutations et l’exécution restent pilotées par la CLI et son journal de tentatives. Arrêter le serveur avec Ctrl+C.

Le moteur de transformations déterministes est accessible via `codemod <intention> <fichier...> --dry-run --json`. Omettre `--dry-run` applique les modifications aux fichiers indiqués.

`bench ./profil catalog` liste le catalogue synthétique historique. `plan`, `score`, `report` et `reset --force` s'appuient sur les résultats du profil. Certaines évaluations nécessitent PostgreSQL ou Docker. Le score TypeScript nécessite `typescript`, `class-validator` et `reflect-metadata` dans le répertoire `node_modules` désigné par `ADA_CORE_BENCH_NODE_MODULES`. Exécuter les évaluations de code sur des livrables de confiance dans un environnement de test.

`solo-preview ./profil run 'Une tâche'` utilise le même runtime que le ticket solo dans Jira. Les commandes `status`, `cancel` et `resume` acceptent les identifiants de ces runs. La base SQLite existante du profil reste lisible. `run-openai --allow-network` requiert une clé configurée et un consentement explicite.
