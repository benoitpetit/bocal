# Référence de la CLI `bocal`

## Synopsis

```sh
bocal [--json] <command> [options]
```

Sans commande, avec `-h` ou `--help`, la CLI affiche l'aide. Toutes les commandes écrivent leur résultat sous forme de JSON sur `stdout` : pretty-printé par défaut, compact sur une seule ligne avec `--json`. Les erreurs et les journaux vont sur `stderr`.

La CLI refuse de s'exécuter avec l'utilisateur `root`.

## Options globales

| Option | Valeur | Détail |
| --- | --- | --- |
| `--json` | — | Sortie JSON compacte, adaptée aux scripts. |
| `--config <path>` | chemin | Fichier de configuration opérateur JSON. |
| `--data-dir <path>` | chemin absolu | Répertoire de données privé ; remplace la configuration. |
| `--log-level <level>` | `silent`, `error`, `info`, `debug` | `info` par défaut. Le mode `debug` prévient que les journaux peuvent contenir des métadonnées opérationnelles. |
| `--yes` | — | Confirme les actions destructives, notamment `daemon stop`. |
| `--shell <name>` | `bash`, `sh`, `ash` | Shell du PTY pour `sandbox shell`. `bash` par défaut. |
| `--wait` | — | Avec `sandbox exec`, attend le résultat du job au lieu de renvoyer seulement le `job_id`. |
| `--timeout <ms>` | 1 à 60000 | Délai d'attente pour `--wait`. 10000 ms par défaut. |
| `--port <port>` | 1 à 65535 | Port du serveur HTTP local. 3000 par défaut. |
| `--stdio` | — | Mode stdio pour `serve`. |
| `--http` | — | Mode HTTP local pour `serve`. |

`--data-dir` doit être un chemin absolu. `serve` exige un mode explicite : `--stdio` ou `--http`.

## Commandes

### `bocal help`

Affiche l'aide et la liste des commandes.

### `bocal doctor`

Vérifie l'installation locale et affiche un rapport JSON `{ "ready": boolean, "checks": [...] }`. Le code de sortie est `0` si `ready` est vrai, `1` sinon.

```sh
bocal doctor
bocal doctor --json
```

`doctor` vérifie le runtime, Node.js, la mémoire disponible (indicative), le mode réseau, les protections du système de fichiers, l'isolation de l'hôte, le contrôle d'accès obligatoire, l'image épinglée et le démarrage effectif d'un invité. Il ne télécharge ni ne construit d'image.

### `bocal image list`

Liste les images présentes dans le cache local avec leur état `missing`, `invalid` ou `verified`.

```sh
bocal image list
```

### `bocal image fetch <id>`

Récupère une image épinglée depuis une source HTTPS autorisée et la vérifie avant de la mettre en cache. Seule l'image `bocal-unkernel-aarch64-v1` est autorisée.

```sh
bocal image fetch bocal-unkernel-aarch64-v1
```

### `bocal image verify <id>`

Revérifie l'intégrité d'une image déjà en cache contre le manifeste épinglé (SHA-256).

```sh
bocal image verify bocal-unkernel-aarch64-v1
```

### `bocal daemon start|status|stop`

Gère le daemon local qui détient les sandbox. Il n'écoute que sur un socket Unix privé dans le répertoire de données.

```sh
bocal daemon start
bocal daemon status
bocal daemon stop --yes
```

`daemon stop` exige `--yes`, sauf si `--json` est fourni.

### `bocal sandbox create`

Crée un sandbox et répond rapidement avec un objet `sandbox` en état `creating`. Le démarrage se poursuit de façon asynchrone. Cette commande démarre le daemon s'il n'est pas actif.

```sh
bocal sandbox create
```

### `bocal sandbox list`

Liste les sandbox détenus par le daemon.

```sh
bocal sandbox list
```

### `bocal sandbox status <id>`

Affiche l'état d'un sandbox, l'`active_job_id` et la dernière erreur éventuelle. `<id>` est un UUID.

```sh
bocal sandbox status 6bf622f0-a9c1-4b38-81b0-9b5c124a43cb
```

### `bocal sandbox destroy <id>`

Annule le job en cours, arrête le worker et détruit le sandbox. L'opération est répétable.

```sh
bocal sandbox destroy 6bf622f0-a9c1-4b38-81b0-9b5c124a43cb
```

### `bocal sandbox exec <id> <command>`

Lance une commande non interactive dans l'invité, via `/bin/sh -c`, sans interpolation par le shell hôte. Sans `--wait`, la commande répond avec un `job_id` et un état `queued` ou `running`.

```sh
bocal sandbox exec <id> 'printf hello; printf error >&2'
bocal sandbox exec <id> 'echo done' --wait
bocal sandbox exec <id> 'make test' --wait --timeout 60000
```

Avec `--wait`, la CLI interroge `sandbox_job_status` jusqu'à la fin du job ou jusqu'au délai `--timeout`, puis affiche le résultat : `exit_code`, `signal`, `duration_ms`, `stdout_b64`, `stderr_b64`, compteurs d'octets et indicateurs de troncature.

Le répertoire courant est `/workspace`. L'état du shell (`cd`, `export`) ne persiste pas entre deux jobs, mais les fichiers persistent dans le sandbox. Un seul job actif à la fois par sandbox ; une nouvelle demande reçoit `BUSY` plutôt que d'être mise en file d'attente.

### `bocal sandbox shell <id> [--shell bash|sh|ash]`

Ouvre un shell interactif sur le PTY de l'invité. La taille initiale est 80×24 avec `TERM=xterm-256color`, et l'utilisateur invité est `bocal` (UID 1000).

```sh
bocal sandbox shell <id>
bocal sandbox shell <id> --shell ash
```

La CLI attend que le sandbox soit `ready` avant d'ouvrir le terminal. Un seul shell interactif peut être ouvert par sandbox. Pendant la session, les jobs et les écritures de fichiers sont refusés ; la lecture de fichiers et le statut restent disponibles. Quitter le shell libère seulement le PTY : le sandbox reste `ready`.

### `bocal sandbox job <id> status|cancel <job-id>`

Interroge ou annule un job. L'annulation est idempotente et bornée.

```sh
bocal sandbox job <id> status <job-id>
bocal sandbox job <id> cancel <job-id>
```

Les états possibles d'un job sont `queued`, `running`, `succeeded`, `failed`, `cancelled` et `timed_out`. Pour un job long, un polling de 0,5 à 2 secondes est recommandé.

### `bocal sandbox file <id> read|write|list <path> [text]`

Manipule les fichiers du workspace de l'invité. Les chemins sont absolus et confinés à `/workspace`.

```sh
bocal sandbox file <id> list /workspace
bocal sandbox file <id> read /workspace/result.txt
bocal sandbox file <id> write /workspace/notes.txt 'un texte'
```

- `read` renvoie le fichier entier encodé en base64 avec sa taille et son empreinte SHA-256.
- `write` encode en base64 le texte passé en argument et crée le fichier de façon atomique. Elle n'écrase pas un fichier existant via cet appel CLI.
- `list` renvoie une page d'entrées avec leur type (`file`, `dir`, `other`) et un curseur de pagination.

Les liens symboliques sont refusés pour les opérations sur les fichiers. Pour créer un répertoire, renommer ou supprimer un chemin, utilise les outils MCP `sandbox_file_mkdir`, `sandbox_file_rename` et `sandbox_file_delete`.

### `bocal serve --stdio`

Lance le serveur MCP sur stdio à travers le daemon. C'est le mode à configurer dans la plupart des clients MCP.

```sh
bocal serve --stdio
```

### `bocal serve --http --port <port>`

Lance le transport HTTP local sur `127.0.0.1`. Ce mode exige `BOCAL_HTTP_TOKEN` (au moins 16 caractères), un en-tête `Host` en boucle locale, des origines autorisées par la configuration et des corps JSON sur les requêtes POST.

```sh
BOCAL_HTTP_TOKEN='un-secret-d-au-moins-16-caracteres' bocal serve --http --port 3000
```

Ne passe jamais ce token dans une URL ou un journal, et n'expose pas ce serveur sur Internet.

## Codes d'erreur

Les erreurs d'outil sont renvoyées avec `isError: true` côté MCP. Les codes stables sont `INVALID_ARGUMENT`, `NOT_FOUND`, `PERMISSION_DENIED`, `UNSUPPORTED_CAPABILITY`, `QUOTA_EXCEEDED`, `NOT_READY`, `BUSY`, `CONFLICT`, `FILE_NOT_FOUND`, `FILE_EXISTS`, `PATH_DENIED`, `OUTPUT_TOO_LARGE`, `TIMEOUT`, `RUNTIME_UNAVAILABLE`, `RUNTIME_LOST` et `INTERNAL`.

Un code de sortie shell non nul reste un résultat d'exécution normal, pas une erreur MCP. En cas d'échec de commande, la CLI écrit un objet `{ "event": "cli.error", "code": "COMMAND_FAILED", "detail": ... }` sur `stderr` et retourne `1`.
