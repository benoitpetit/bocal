# Capacités et outils MCP

Cette page décrit ce que Bocal peut faire, ce que le serveur MCP expose et ce que l'opérateur autorise. Pour la syntaxe de la CLI, voir [cli.md](cli.md).

## Profils de capacités

| Profil | État | Contenu |
| --- | --- | --- |
| **Core Shell 0.1** | cible d'implémentation courante | Environnement Linux identifiable, cycle de vie, commandes non interactives, annulation bornée, fichiers, état, limites et absence de réseau invité. La conformité formelle au profil n'est pas revendiquée. |
| **Snapshots 0.1** | implémenté, workspace seul | Sauvegarde et restauration cohérentes de `/workspace`, sans état VM ni mémoire noyau. |
| **Interactive 0.1** | extension locale implémentée | PTY opérateur sur le runtime épinglé, sur un canal distinct du RPC. Le PTY contrôlé par un agent dépend de `allow_agent_terminal`, désactivé par défaut. |
| **Browser Worker 0.1** | expérimental | Package `@bocal/browser-worker` : noyau Unkernel WebAssembly dans un Web Worker avec framing GSP côté navigateur. |
| **Network 0.1** | implémenté, proxy hôte | Egress HTTPS optionnel via un proxy hôte avec liste blanche, protections DNS/IP contre le SSRF, redirections interdites et réponses bornées. L'invité reste sans réseau. |
| **WASI execution** | futur | Profil séparé, sans prétendre fournir un noyau Linux complet. |

Un agent ne peut demander que les capacités autorisées par l'opérateur. Il n'existe aucun outil pour modifier cette politique.

## Runtime et image

Le runtime de référence est `unkernel`. L'image épinglée est `bocal-unkernel-aarch64-v1` (Alpine Linux AArch64). Le manifeste, l'image rootfs et la racine de confiance de la CLI sont comparés par SHA-256 avant chaque démarrage. Aucune image arbitraire ni URL fournie par un agent n'est acceptée.

Le serveur ne contient aucun modèle et ne lance pas de boucle agentique. Chaque sandbox s'exécute dans un processus worker Node distinct, isolé par IPC strict mais pas par identité hôte.

## Outils MCP

Le contrat est versionné `0.2.0`. Les 23 outils sont annoncés par `tools/list` avec leurs `inputSchema` et `outputSchema`. Un succès renvoie un objet dans `structuredContent` et une version JSON compacte dans `content`. Les annotations (`readOnlyHint`, `destructiveHint`, etc.) sont indicatives et ne remplacent pas une autorisation.

Tous les identifiants sont des UUID générés par le serveur. Les paramètres sont requis sauf ceux marqués « optionnel ». `request_id` est un UUID optionnel d'idempotence pour les opérations mutantes : même clé et même entrée donnent le même résultat logique, même clé avec une entrée différente donne `CONFLICT`. Les clés sont conservées 60 minutes maximum.

### Cycle de vie et information

| Outil | Entrée | Résultat |
| --- | --- | --- |
| `sandbox_capabilities` | `{}` | `{spec_version, runtimes, default_runtime, host_isolation?}` : runtimes, images, capacités, limites et isolation effectifs. |
| `sandbox_create` | `runtime?`, `image?`, `memory_mib?`, `ttl_ms?`, `request_id?` | `{sandbox}` en état `creating`. Démarrage asynchrone. Défauts : `unkernel`, image épinglée, 128 MiB, 900000 ms. |
| `sandbox_list` | `cursor?`, `limit?` (1–50, défaut 20) | `{sandboxes, next_cursor}`. |
| `sandbox_status` | `sandbox_id` | `{sandbox, active_job_id, last_error}`. |
| `sandbox_destroy` | `sandbox_id`, `request_id?` | `{sandbox_id, state}` avec `stopping` ou `destroyed`. Annule le job actif ; répétable. |

Les états d'un sandbox sont `creating`, `ready`, `stopping`, `destroyed` et `failed`. `ready` exige le handshake GSP/0.2 et une identité invité correspondant au manifeste vérifié.

### Commandes et jobs

| Outil | Entrée | Résultat |
| --- | --- | --- |
| `sandbox_exec` | `sandbox_id`, `command`, `cwd?`, `env?`, `timeout_ms?`, `request_id?` | `{job_id, state}` avec `queued` ou `running`. |
| `sandbox_job_status` | `sandbox_id`, `job_id` | `{job_id, state, result, error}`. Polling recommandé : 0,5 à 2 s. |
| `sandbox_job_cancel` | `sandbox_id`, `job_id`, `request_id?` | `{job_id, state, cancel_requested}`. Idempotent et borné. |

`command` est exécutée avec `/bin/sh -c` **dans l'invité uniquement**, sans interpolation par le shell hôte, avec stdin fermé et sans TTY. Elle est limitée à 16 KiB UTF-8. `cwd` vaut `/workspace` par défaut et doit rester sous cette racine. `env` accepte au plus 32 variables, avec des noms `[A-Za-z_][A-Za-z0-9_]{0,63}` et un total de 16 KiB ; il n'hérite pas des secrets du serveur. Un `timeout_ms` supérieur à `limits.max_exec_ms` est refusé avec `QUOTA_EXCEEDED`, jamais réduit.

Le résultat d'un job contient `exit_code`, `signal`, `duration_ms`, `stdout_b64`, `stderr_b64`, `stdout_bytes`, `stderr_bytes`, les indicateurs de troncature et le mode de terminaison. stdout et stderr sont drainés simultanément ; seuls les premiers octets sont conservés, le reste est compté. L'encodage est le base64 canonique RFC 4648 avec padding.

Les états d'un job sont `queued`, `running`, `succeeded`, `failed`, `cancelled` et `timed_out`. Un seul job actif par sandbox : une nouvelle demande reçoit `BUSY` plutôt qu'une file illimitée. Les écritures de fichiers et les opérations fichier mutantes sont refusées pendant un job actif.

### Fichiers

| Outil | Entrée | Résultat |
| --- | --- | --- |
| `sandbox_file_read` | `sandbox_id`, `path` | `{path, data_b64, size_bytes, sha256}`. Fichier régulier entier. |
| `sandbox_file_write` | `sandbox_id`, `path`, `data_b64`, `overwrite?`, `request_id?` | `{path, size_bytes, sha256}`. Création atomique ; `overwrite` vaut `false` par défaut. |
| `sandbox_file_list` | `sandbox_id`, `path?`, `cursor?`, `limit?` (1–100, défaut 20) | `{entries, next_cursor}` avec `name`, `type` (`file`, `dir`, `other`) et `size_bytes`. |
| `sandbox_file_mkdir` | `sandbox_id`, `path` | `{exit_code}`. Équivalent de `mkdir -p` dans l'invité. |
| `sandbox_file_delete` | `sandbox_id`, `path`, `recursive?` | `{exit_code}`. Équivalent de `rm -f` ou `rm -rf`. |
| `sandbox_file_rename` | `sandbox_id`, `path`, `new_path` | `{exit_code}`. Équivalent de `mv`. |
| `sandbox_file_append` | `sandbox_id`, `path`, `data_b64` | `{exit_code}`. Ajout d'octets décodés à un fichier. |

Les chemins font au plus 1024 octets UTF-8, sont absolus et canoniques, et sont confinés à `/workspace`. Les composants vides, `..`, les caractères NUL et les chemins Windows sont refusés. Les liens symboliques sont refusés ; les hardlinks sont interdits pour l'écriture et la lecture externe. Les devices, sockets et FIFO ne sont pas suivis. La pagination est triée par octets UTF-8, avec un curseur opaque lié au principal, au sandbox, au chemin et à la génération ; une modification du répertoire renvoie `CONFLICT`.

### Terminal interactif

| Outil | Entrée | Résultat |
| --- | --- | --- |
| `sandbox_terminal_open` | `sandbox_id`, `shell?` (`bash`, `sh`, `ash`) | `{terminal_id, shell, cols, rows}`. Nécessite `allow_agent_terminal: true`. |
| `sandbox_terminal_write` | `terminal_id`, `data_b64` (≤ 4 KiB) | `{}`. |
| `sandbox_terminal_read` | `terminal_id` | `{data_b64, ended}` avec un événement `exit`, `signal`, `closed` ou `lost`. |
| `sandbox_terminal_resize` | `terminal_id`, `cols`, `rows` (1–1000) | `{}`. |
| `sandbox_terminal_close` | `terminal_id` | `{}`. Libère le lease. |

L'accès PTY par un agent est une option opérateur, désactivée par défaut. Le shell opérateur local de la CLI reste disponible indépendamment de cette option. Les données de console sont des données non fiables.

### Snapshots et réseau

| Outil | Entrée | Résultat |
| --- | --- | --- |
| `sandbox_snapshot_create` | `sandbox_id` | `{snapshot_id, file_count, total_bytes, sha256}`. |
| `sandbox_snapshot_restore` | `snapshot_id`, `sandbox_id` | `{file_count, total_bytes}`. |
| `sandbox_network_request` | `sandbox_id`, `url`, `method?` (`GET`, `HEAD`), `timeout_ms?` (≤ 30000) | `{status, content_type, body_b64}` (≤ 1 MiB). |

Les snapshots ne couvrent que `/workspace` : ni état VM, ni mémoire noyau, ni portabilité entre moteurs, versions ou images. `allow_snapshots` est désactivé par défaut ; les outils renvoient `UNSUPPORTED_CAPABILITY` tant que l'opérateur ne l'active pas, et la capacité `snapshot` n'apparaît alors pas dans `sandbox_capabilities`.

Le réseau de l'invité reste désactivé. `sandbox_network_request` est un proxy **hôte** : seules les origines HTTPS de `network_allowlist` sont acceptées, sans identifiants, sans redirections, et après vérification DNS/IP bloquant les adresses privées, loopback, link-local et multicast. Cette capacité nécessite `network: "allowlist"`.

## Limites

Les valeurs effectives sont renvoyées par `sandbox_capabilities` et par le sandbox. Une demande qui dépasse la politique est refusée avec `QUOTA_EXCEEDED`.

| Limite | Défaut | Plafond |
| --- | --- | --- |
| Sandbox simultanés | 1 | 2 |
| Jobs simultanés | 1 | 2 |
| RAM invitée | 128 MiB (cible) | 256 MiB |
| TTL d'un sandbox | 15 min | 60 min |
| Démarrage d'un invité | 90 s | 180 s |
| Commande | 10 s | 60 s |
| stdout / stderr | 64 KiB chacun | 256 KiB chacun |
| Fichier transféré | 1 MiB | 4 MiB |
| Workspace | 32 MiB | 64 MiB |
| Processus invités | 32 | 64 |
| Jobs conservés | 64 par sandbox | 128 par sandbox |
| Requête MCP locale | 2 MiB | 8 MiB |

Ces valeurs sont des cibles de configuration, pas des benchmarks. Une capacité dont la limite ne peut pas être garantie est refusée ou explicitement marquée non conforme au profil.

## Sécurité et isolation

Bocal est expérimental et mono-utilisateur. Il n'est pas conçu comme une frontière pour des charges hostiles, ni pour un usage multi-locataire.

- `host_isolation` peut valoir `best-effort` (défaut), `required` ou `disabled`. Avec `required`, le démarrage échoue si les namespaces durcis et les contrôles cgroups sont indisponibles.
- `bocal doctor` et `sandbox_capabilities` rapportent le mode effectif, sans certifier une sécurité absolue.
- Le contrôle d'accès obligatoire (AppArmor ou SELinux) est rapporté à titre indicatif par `doctor`.
- Les répertoires privés sont en `0700` et les fichiers en `0600`. Il n'y a pas de télémétrie par défaut.
- Les journaux structurés sur `stderr` contiennent des IDs, durées, codes d'erreur, actions et compteurs ; pas de commandes, de contenus de fichiers ni d'environnement par défaut.
- Le transport HTTP local écoute uniquement sur `127.0.0.1`, exige un token bearer et valide `Host` et `Origin`. Il n'est pas exposé sur Internet dans la version courante.

Voir [SECURITY.md](../SECURITY.md) pour la politique complète.

## Erreurs

Une erreur d'outil utilise `isError: true` avec un objet `{code, message, retryable, details?}`. Les détails sont bornés et ne contiennent ni stack trace ni chemin hôte.

Codes stables : `INVALID_ARGUMENT`, `NOT_FOUND` (y compris ressource d'un autre principal), `PERMISSION_DENIED`, `UNSUPPORTED_CAPABILITY`, `QUOTA_EXCEEDED`, `NOT_READY`, `BUSY`, `CONFLICT`, `FILE_NOT_FOUND`, `FILE_EXISTS`, `PATH_DENIED`, `OUTPUT_TOO_LARGE`, `TIMEOUT`, `RUNTIME_UNAVAILABLE`, `RUNTIME_LOST`, `INTERNAL`.

`NOT_READY` et `BUSY` peuvent être retryables ; les refus de politique ne le sont pas. Une mutation non idempotente à l'issue incertaine ne doit pas être réessayée automatiquement. Pour les erreurs asynchrones de démarrage ou d'exécution, consultez `last_error` du sandbox ou `error` du job. Les IDs ne sont pas des secrets d'accès : les autorisations sont vérifiées à chaque appel.
