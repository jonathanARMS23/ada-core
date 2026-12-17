# ADA Core

**Orchestrez vos tâches de développement assistées par IA, avec un état que vous pouvez inspecter et reprendre depuis votre terminal.**

ADA Core est le moteur open source de ByARMS. Il transforme une demande en tâche solo ou en pipeline, sélectionne des agents et conserve l’état des tentatives sur votre poste. Vous pouvez examiner le plan, suivre une phase et reprendre une exécution interrompue à partir d’un reçu enregistré.

[Essai CLI](#essayez-en-5-minutes) · [Documentation du Core](historical/README.md) · [ADA SaaS](#ada-saas-pour-les-équipes) · [Contribuer](CONTRIBUTING.md)

## Essayez en 5 minutes

L’essai requiert Node.js 22.14+, npm et un terminal macOS ou Linux. L’essai utilise un adaptateur de démonstration déterministe. Il fonctionne hors ligne après le clonage, sans compte, clé API ni modèle installé.

```sh
git clone https://github.com/jonathanARMS23/ada-core.git
cd ada-core/historical
work=$(mktemp -d)
npm pack --offline --ignore-scripts --pack-destination "$work"
npm install --prefix "$work" --offline --ignore-scripts --no-audit --no-fund "$work"/*.tgz

ada="$work/node_modules/.bin/ada-core-historical"
profile="$work/profile"
adapter="$work/node_modules/@byarms/ada-core-historical/examples/offline-review.cjs"

"$ada" plan "$profile" review
"$ada" run "$profile" review "$adapter" 'Examiner un projet fictif' > "$work/run.ndjson"
run_id=$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8").split("\n")[0]).runId)' "$work/run.ndjson")
"$ada" status "$profile" "$run_id"
"$ada" resume "$profile" "$run_id" "$adapter"
```

Le plan affiche les phases `diff` et `review`. Le statut final affiche `completed` et le résultat simulé de chaque phase. Reprendre ce run terminé laisse ces deux phases intactes. Le profil et l’installation de l’essai sont dans le dossier temporaire indiqué par `$work`.

## Ce que le moteur apporte

- **Planification inspectable.** Explorez les pipelines de revue, test, conception d’API ou migration et consultez leurs phases avant de lancer un run.
- **État local et reprise.** Le moteur rapproche une tentative interrompue de son reçu. Si le résultat reste incertain, il s’arrête pour intervention, sans renvoyer la demande automatiquement.
- **Fournisseurs interchangeables.** Après l’essai, utilisez Codex CLI avec une session authentifiée, un modèle installé dans Ollama ou un adaptateur CommonJS local de confiance. Les adaptateurs intégrés du coordinateur traitent les phases compatibles avec l’exécution en lecture seule. [Contrat et commandes](historical/README.md)

```mermaid
flowchart LR
    A[CLI ou produit ADA] --> B[Coordinateur ADA Core]
    B --> C[Adaptateur fournisseur]
    C --> D[Reçu de tentative]
    D --> E[État local du run]
    E --> B
```

## ADA SaaS pour les équipes

ADA SaaS est l’offre commerciale de ByARMS. Elle s’appuie sur ADA Core et ajoute l’espace de travail ADA Desktop, les services de compte et la collaboration autour des projets. ADA Jira, ADA Confluence, ADA Design, ADA Git, les automatisations et l’accès Remote font partie du périmètre commercial propriétaire.

![Aperçu de la création de tâche et des paramètres dans ADA Desktop](docs/assets/ada-saas-desktop.png)

*Illustration basée sur deux captures d’ADA Desktop, avec le profil de compte retiré.*

## Licence

ADA Core est distribué sous [Apache-2.0](LICENSE). Les notices des composants hérités et tiers figurent dans [NOTICE](NOTICE) et [les notices du cœur historique](historical/NOTICE). Consultez la [politique de sécurité](SECURITY.md) pour signaler un problème.
