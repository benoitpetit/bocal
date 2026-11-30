# Bocal — guide utilisateur

Bocal donne à un client MCP des espaces de travail Linux jetables qui s'exécutent localement sur ta machine. Tu peux les piloter avec la CLI `bocal` ou connecter un client MCP au serveur local.

Le runtime utilise un noyau Unkernel avec un invité Alpine Linux AArch64, exécuté dans un worker Node distinct. La plateforme vérifiée est **Linux x86_64 avec Node.js 24 ou plus récent**. Aucun Docker, KVM, compte cloud ni clé d'API LLM n'est nécessaire.

> **Expérimental et mono-utilisateur.** Bocal n'est pas conçu comme une frontière pour des charges hostiles ou un usage multi-locataire. Consulte [SECURITY.md](../SECURITY.md) avant de l'utiliser avec du contenu non fiable.

## Sommaire

- [Prérequis](#prérequis)
- [Installer Bocal](#installer-bocal)
- [Vérifier l'installation](#vérifier-linstallation)
- [Créer un premier sandbox](#créer-un-premier-sandbox)
- [Connecter un client MCP](#connecter-un-client-mcp)
- [Commandes et capacités](#commandes-et-capacités)
- [Configuration](#configuration)
- [Durée de vie et données](#durée-de-vie-et-données)
- [Pour aller plus loin](#pour-aller-plus-loin)

## Prérequis

| Besoin | Détail |
| --- | --- |
| Système | Linux x86_64 (plateforme vérifiée) |
| Node.js | 24 ou plus récent |
| pnpm | 11.29.0, uniquement pour une installation depuis les sources |
| Droits | ne pas exécuter la CLI en `root` : elle refuse de démarrer |
| Réseau | aucun service externe nécessaire pour exécuter un sandbox |

Les autres architectures hôtes, macOS, Windows et Android ne sont pas prises en charge. L'invitation à ne pas lancer Bocal en root s'applique aussi au daemon et au serveur MCP.

## Installer Bocal

### Installation publiée

```sh
npm install --global bocal
bocal image fetch bocal-unkernel-aarch64-v1
bocal doctor
```

> **État de la release :** le paquet npm et l'image ne sont pas encore publiés. Ces commandes décrivent l'installation une fois la release disponible ; la procédure de préparation est dans [release.md](release.md). En attendant, utilise l'installation depuis un checkout ci-dessous.

L'image `bocal-unkernel-aarch64-v1` est distribuée séparément via une
[release GitHub](https://github.com/benoitpetit/bocal/releases/latest). Elle n'est pas téléchargée implicitement : c'est toi qui décides quand la récupérer avec `bocal image fetch <id>`.

### Depuis un checkout local

```sh
pnpm setup:local
```

Cette commande construit ou vérifie l'image épinglée, installe le lien `~/.local/bin/bocal` vers le lanceur du checkout, puis exécute `bocal doctor`. Elle est idempotente et ne modifie ni le `PATH` ni les fichiers de profil shell. Voir [CONTRIBUTING.md](../CONTRIBUTING.md) pour les commandes de développement.

Le répertoire de données privé est créé en mode `0700`. Par défaut il se trouve sous `$XDG_DATA_HOME/bocal` (ou `~/.local/share/bocal`) sur Linux. Tu peux le déplacer avec `--data-dir <chemin absolu>` ou avec la clé `data_directory` du fichier de configuration.

## Vérifier l'installation

```sh
bocal doctor
```

`doctor` affiche un rapport JSON et retourne un code de sortie `0` uniquement si toutes les vérifications sont `ok` ou `warning`. Il contrôle notamment :

- la version de Node.js ;
- la disponibilité des protections système de fichiers (`O_NOFOLLOW`, `O_DIRECTORY`, `O_NONBLOCK`) ;
- le mode réseau et l'isolation de l'hôte (namespaces, cgroups, MAC) ;
- la présence et l'intégrité de l'image épinglée ;
- le démarrage réel d'un invité et le handshake GSP/0.2 sur vsock.

`doctor` ne télécharge et ne construit jamais d'image. Une image absente ou invalide est signalée, et le test de démarrage est alors marqué `not_run`.

## Créer un premier sandbox

Le daemon local détient les sandbox en mémoire. La CLI et le serveur MCP en sont des clients : déconnecter un client MCP ne détruit pas les sandbox.

```sh
bocal daemon start
bocal sandbox create
bocal sandbox list
bocal sandbox status <sandbox-id>
bocal sandbox exec <sandbox-id> echo hello --wait
bocal sandbox shell <sandbox-id>
bocal sandbox destroy <sandbox-id>
```

- `sandbox create` répond rapidement avec un sandbox en état `creating` ; le démarrage est asynchrone.
- `sandbox exec` lance une commande non interactive dans l'invité. Sans `--wait`, tu reçois un `job_id` à interroger avec `sandbox job <id> status <job-id>`.
- `sandbox shell` ouvre un PTY interactif. Un seul shell par sandbox à la fois ; pendant la session, les jobs et les écritures de fichiers sont refusés, mais la lecture de fichiers et le statut restent disponibles. Le shell par défaut est `bash` (`--shell bash|sh|ash`).
- `sandbox destroy` annule le job actif, arrête le worker et libère les ressources.

La référence complète, avec toutes les options, est dans [cli.md](cli.md).

## Connecter un client MCP

Configure ton client pour lancer Bocal sur stdio :

```json
{
  "mcpServers": {
    "bocal": {
      "command": "bocal",
      "args": ["serve", "--stdio"]
    }
  }
}
```

Pour un client qui attend du TOML :

```toml
[mcp_servers.bocal]
command = "bocal"
args = ["serve", "--stdio"]
```

`stdout` est réservé à JSON-RPC ; les journaux vont sur `stderr`. La compatibilité avec un client particulier n'est pas garantie : seuls les tests SDK programmatiques sont documentés.

Un transport HTTP local optionnel existe avec `bocal serve --http --port 3000`. Il exige la variable d'environnement `BOCAL_HTTP_TOKEN` (au moins 16 caractères), un en-tête `Host` en boucle locale, des origines autorisées et des corps JSON en POST. Ne l'expose pas sur Internet.

## Commandes et capacités

- [Référence CLI](cli.md) — toutes les commandes, options et exemples.
- [Capacités et outils MCP](capabilities.md) — profils, outils `sandbox_*`, configuration, limites et sécurité.

En résumé, les commandes de premier niveau sont `doctor`, `image`, `daemon`, `sandbox`, `serve` et `help`. L'option `--json` rend la sortie compacte pour le traitement par un script.

## Configuration

Un fichier de configuration JSON peut être passé avec `--config <chemin>`. Il est ouvert sans suivre les liens symboliques, limité à 64 KiB et ne peut pas être modifié via MCP. Les réglages les plus utiles :

| Clé | Défaut | Rôle |
| --- | --- | --- |
| `default_runtime` | `"unkernel"` | runtime utilisé par défaut |
| `allowed_images` | `["bocal-unkernel-aarch64-v1"]` | seules images acceptées |
| `network` | `"none"` | pas de réseau dans l'invité ; `"allowlist"` autorise un proxy HTTPS |
| `network_allowlist` | `[]` | origines HTTPS autorisées, obligatoires si `network` vaut `allowlist` |
| `host_isolation` | `"best-effort"` | `"required"` fait échouer le démarrage si le durcissement est indisponible |
| `max_sandboxes` | `1` | nombre maximum de sandbox (plafond 2) |
| `max_concurrent_jobs` | `1` | nombre maximum de jobs simultanés (plafond 2) |
| `memory_mib_max` | `256` | mémoire maximale de l'invité |
| `ttl_ms_max` | `900000` | durée de vie maximale d'un sandbox (15 min) |
| `max_exec_ms` | `10000` | durée maximale d'une commande |
| `max_output_bytes` | `65536` | taille maximale de la sortie capturée |
| `max_file_bytes` | `1048576` | taille maximale d'un fichier transféré |
| `allow_agent_terminal` | `false` | active les outils `sandbox_terminal_*` pour les agents |
| `allow_snapshots` | `false` | active `sandbox_snapshot_create` et `sandbox_snapshot_restore` |
| `allow_browser_workers` | `false` | autorise le profil expérimental `@bocal/browser-worker` (exécuté côté navigateur) |

Il n'existe pas d'outil MCP `set_policy` : la politique est définie par l'opérateur humain, jamais par l'agent. Une demande qui dépasse une limite est refusée avec `QUOTA_EXCEEDED`, jamais réduite silencieusement.

## Durée de vie et données

- Les sandbox sont éphémères. Leur état actif vit en mémoire dans le daemon.
- Le TTL est absolu et ne peut pas être prolongé dans la version courante.
- Après un redémarrage ou un crash du daemon, les sandbox non détruits sont restaurés comme tombstones `failed`, sans runtime.
- Pour conserver une donnée, lis le fichier avec `sandbox file read` (ou `sandbox_file_read`) **avant** de détruire le sandbox.
- Le workspace de l'invité est `/workspace`. Les chemins de l'API sont absolus, canoniques et confinés à cette racine.

## Pour aller plus loin

- [Référence CLI](cli.md)
- [Capacités et outils MCP](capabilities.md)
- [Politique de sécurité](../SECURITY.md)
- [Licences tierces](licenses/npm/THIRD-PARTY.md) et [licences de l'image](licenses/unkernel/THIRD-PARTY.md)
- [Contribuer](../CONTRIBUTING.md)
