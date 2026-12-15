# ADA Core

ADA Core est le moteur solo de ByARMS. Il requiert Node.js 22.14 ou supérieur et utilise les modules de Node, dont SQLite. Le paquet se compose du runtime, de la CLI et de l’adaptateur texte OpenAI.

```sh
node cli.js run "Produis un résultat de recette"
node cli.js status RUN_ID
node cli.js cancel RUN_ID
node cli.js resume RUN_ID
npm test
```

Une installation de l’archive privée rend la commande `ada-core` disponible. Par défaut, le runtime écrit dans `~/.ada/solo-preview`. Définir `ADA_SOLO_STATE_DIR` permet de choisir un autre répertoire. Les instructions et les résultats sont conservés dans cette base locale.

Pour le fournisseur OpenAI, charger `OPENAI_API_KEY` dans l’environnement, puis utiliser `ada-core run-openai --allow-network "Texte à envoyer"`. La commande transmet ce texte au fournisseur. L’adaptateur lance un processus Node séparé qui reçoit la clé sur son entrée standard. Le processus a des droits Node restreints et exécute une requête texte sans outils. Ce contrôle ne constitue pas un confinement système pour des extensions ou du code tiers.

Une demande déjà journalisée comme envoyée est traitée comme potentiellement exécutée. La reprise refuse une nouvelle requête si le résultat est incertain. Le résultat d’une simulation est enregistré dans la même transaction que son point de reprise.

Le code est sous licence Apache-2.0. Les fichiers LICENSE et NOTICE accompagnent le paquet. Ce candidat est conservé localement pour validation.

## Cœur historique

Le [code et la CLI du cœur historique](historical/README.md) sont disponibles dans `historical/`. Les [recettes hors ligne](historical/tests/README.md) couvrent son installation et ses pipelines.
