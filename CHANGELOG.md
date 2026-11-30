# Changelog

Toutes les modifications notables de Bocal sont consignées ici. Le format suit les conventions Keep a Changelog. **Aucune release publique n'est disponible à ce jour** ; voir [docs/release.md](docs/release.md).

## [Unreleased]

### Ajouté

- Documentation utilisateur : `docs/README.md` (guide), `docs/cli.md` (référence des commandes), `docs/capabilities.md` (profils, outils MCP, limites).
- `SKILL.md` permettant à un agent d'installer et d'utiliser Bocal.
- Procédure de préparation de release dans `docs/release.md`.
- Les flags opérateur `allow_snapshots` et `allow_browser_workers` sont désormais des booléens configurables, désactivés par défaut.
- Refus effectif des outils de snapshot par `UNSUPPORTED_CAPABILITY` lorsque `allow_snapshots` est à `false` ; la capacité `snapshot` est annoncée dans `sandbox_capabilities` uniquement lorsque le flag est activé.
- Exécution en CI des vérifications réelles `test:unkernel:smoke`, `test:runtime-unkernel:real` et `test:terminal:unkernel:real`.

### Supprimé

- Le répertoire `docs/adr/` et ses références.
- Le harnais d'acceptation historique `packages/mcp/test/phase4.real.mjs`, remplacé par `local-daemon.real.mjs`.

### Corrigé

- Le nom du tarball npm dans `CONTRIBUTING.md` (`bocal-0.2.0-preview.0.tgz` au lieu de `bocal-0.1.0.tgz`).
- Les faux positifs `noTemplateCurlyInString` sur les littéraux shell Alpine dans les scripts de licence.

## [0.2.0-preview.0] — 2026-11-30

### Ajouté

- Profils v0.2 : snapshots du workspace, egress HTTPS avec liste blanche, package browser worker en preview, contrat MCP `0.2.0` et portes de publication.
- Opérations fichiers avancées (`mkdir`, `delete`, `rename`, `append`) et transport HTTP loopback authentifié avec validation `Host`/`Origin`.
- Terminal agent et limitation de la concurrence.

### Corrigé

- Contrôles seccomp conditionnés aux capacités réelles de l'hôte.

### Modifié

- Inventaires des tests MCP réels alignés sur les outils de terminal.
- Durcissement de l'isolement hôte des workers (namespaces, cgroups, identité subordonnée).

## [Initial] — 2026-11-29

- Implémentation initiale du runtime Unkernel AArch64, du daemon local, du serveur MCP stdio et de la CLI.
