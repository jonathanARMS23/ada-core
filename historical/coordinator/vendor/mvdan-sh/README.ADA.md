# `mvdan-sh` — copie vendorée

Parseur AST shell utilisé par `coordinator/shell-ast.js` (garde de sécurité
`hooks/pre-bash.js`). C'est le build JavaScript de [`mvdan/sh`][up] — le même
parseur que `shfmt`.

- **Version** : 0.10.1
- **Licence** : BSD-3-Clause (voir `LICENSE`, conservé verbatim comme l'exige la
  licence)
- **Amont** : https://github.com/mvdan/sh · https://www.npmjs.com/package/mvdan-sh
- **Contenu** : `index.js` uniquement (1,5 Mo, aucune dépendance transitive)

## Pourquoi vendoré et pas en dépendance npm

`install.sh` ne lance **jamais** `npm install` pour `.claude/` : les profils
clients sont peuplés par `rsync --files-from=<manifeste>`, et le manifeste est
dérivé de `git ls-files` (`scripts/generate-ada-manifest.js`). Or
`node_modules/` est gitignoré — une dépendance npm ne serait donc **jamais
copiée** vers un profil installé.

La conséquence serait un verrouillage total : `hooks/pre-bash.js` charge le
parseur en **fail-closed**, donc un module manquant ne dégrade pas la sécurité,
il bloque *toutes* les commandes Bash de l'utilisateur.

Vendorer le fichier le fait voyager comme n'importe quel autre fichier d'ADA :
aucune modification d'`install.sh` ni d'`install.ps1`, pas de réseau à
l'installation, comportement identique sur macOS/Linux/Windows, et l'invariant
« aucun `npm install` pour `.claude/` » est préservé.

## Pourquoi sous `coordinator/` et pas `.claude/vendor/`

Les installeurs ne synchronisent qu'une **liste nommée** de dirs système :
`system_dirs=(coordinator hooks workers tests bin docs scripts plugins-examples
lib commands)` (`install.sh:859`) et le `$SystemDirs` identique
(`install.ps1:121`). Un `.claude/vendor/` serait présent dans le manifeste mais
**jamais copié**, faute d'être dans cette liste — même symptôme final que la
dépendance npm. Le placer sous `coordinator/` (dir déjà synchronisé, et le seul
consommateur du parseur) évite de modifier les DEUX installeurs, donc d'en
oublier un.

## Mettre à jour

```sh
npm pack mvdan-sh@<version>          # récupère le tarball
tar -xzOf mvdan-sh-<version>.tgz package/index.js > index.js
tar -xzOf mvdan-sh-<version>.tgz package/LICENSE  > LICENSE
node .claude/tests/run-all.js        # la suite doit rester verte
node .claude/scripts/generate-ada-manifest.js   # réenregistre le hash
```

⚠ Le paquet npm `mvdan-sh` est marqué **deprecated** en amont (mvdan/sh#1145 :
build JS « very outdated », l'auteur oriente vers `sh-syntax`). Choix assumé et
documenté dans l'en-tête de `coordinator/shell-ast.js` : la dépréciation porte
sur la maintenance du binding, pas sur la justesse de la grammaire bash, qui est
figée. Chemin de migration si nécessaire : `sh-syntax` (même AST, mais API
asynchrone — il faudrait rendre le hook asynchrone).

[up]: https://github.com/mvdan/sh
