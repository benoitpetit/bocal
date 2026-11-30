# ADR 0047 — Profil d'isolation host des workers Bocal

## Statut

Accepté. Implémenté dans le profil Unkernel durci.

## Contexte

Le worker Node qui supervise le noyau Linux/WebAssembly s'exécute sur le host.
Historiquement, il partageait l'UID du serveur Bocal, héritait du réseau host et
ne disposait d'aucun filtre syscall. Le guest n'a pas de réseau et les quotas
systemd étaient optionnels, ce qui ne suffisait pas à limiter l'impact d'une
évasion du runtime.

## Décision

1. Le profil durci est proposé en trois modes : `best-effort` (défaut),
   `required` (fail-closed) et `disabled`.
2. Un worker durci est lancé via `unshare` avec namespaces user, mount, PID,
   réseau, UTS et IPC. Le montage expose seulement le checkout en lecture seule,
   le runtime Node, un tmpfs privé et une copie privée de l'image et du manifeste.
3. Les plages `/etc/subuid` et `/etc/subgid` de l'opérateur sont utilisées pour
   exécuter le worker sous un sous-UID host distinct. Sans ces plages, le profil
   durci est indisponible.
4. Des rlimits fichiers/processus/core dump sont appliqués, puis `no_new_privs`
   et un filtre seccomp denylist (ptrace, bpf, keyctl, mount, namespaces, etc.).
5. Les quotas cgroup systemd restent le mécanisme de resource control. Un
   SIGKILL d'un worker sous contrôle cgroup est journalisé comme
   `worker.resource_limit`.
6. L'état d'isolation est exposé dans `bocal doctor` et `sandbox_capabilities`.

## Conséquences

- La surface d'évasion est réduite, mais Bocal n'est toujours ni multi-tenant,
  ni certifié hostile-code.
- Le mode `required` refuse de démarrer sur un host qui ne fournit pas les
  mécanismes attendus.
- Le profil dépend de Linux x86_64, d'`unshare`, `setpriv`, d'un user systemd et
  de plages subuid/subgid.
- Un profile AppArmor est fourni à titre de defense-in-depth et doit être
  installé par l'opérateur.
- La persistance des sandboxes se limite à un journal de métadonnées : après
  redémarrage, les sandboxes actives deviennent des tombstones `failed`.

## Alternatives écartées

- `systemd-run --scope -p PrivateNetwork=...` : les propriétés de service ne
  sont pas acceptées par les scopes transient sur les versions testées.
- isolation via bubblewrap seule : l'héritage du descripteur IPC Node n'est pas
  conservé de façon fiable.
- execution sous un UID host fixes : nécessiterait root ou une préparation
  hors bande incompatible avec l'installation utilisateur.
