# Préparation d'une release Bocal

Ce document décrit la procédure de publication. **Aucune release publique n'existe actuellement** : le paquet npm et l'image ne sont pas publiés. Le dépôt est privé et `package.json` porte `"private": true` pour le workspace source ; seul le tarball généré dans `.build/npm/` est destiné à npm.

## État vérifié

- Version du CLI : `0.2.0-preview.0` (`packages/cli/package.json`).
- Tarball généré : `.build/npm/bocal-0.2.0-preview.0.tgz` (non versionné).
- Contrat MCP : `0.2.0`.
- Image épinglée : `bocal-unkernel-aarch64-v1`.
- Les portes locales `check-release-readiness` et `check-ci-policy` passent.

## Étapes avant publication

1. **Activer le signalement privé de vulnérabilités** sur le dépôt GitHub public. `SECURITY.md` le désigne comme le canal prévu et précise qu'aucune adresse e-mail alternative n'est définie. Ne pas publier de détails de vulnérabilité dans une issue publique.
2. **Reconstruire les assets de l'image et le bundle de sources correspondant.** La prépublication privée existante précède l'image Bash actuellement épinglée : ses checksums attestent l'intégrité d'anciens assets, pas la conformité à l'image courante.
3. **Exécuter la préparation complète** sur Linux x86_64 avec Node.js 24+, pnpm 11.29.0 et Go 1.27.4 :

   ```sh
   pnpm release:prepare
   ```

   Cette commande enchaîne : construction et vérification de l'image, contrôle du lock de sources Alpine, SBOM invité, assemblage des sources correspondantes, contrôle des inputs sources, audit tiers, paquet de distribution de l'image et préparation du tarball npm. Elle ne publie rien.

4. **Vérifier les artefacts** : manifeste épinglé, notices tierces npm et Unkernel, SBOM invité, empreintes de l'image, et contenu du tarball (`npm pack --dry-run` côté répertoire `.build/npm/package`).
5. **Rendre le dépôt public** si ce n'est pas déjà fait.
6. **Publier manuellement** le paquet npm depuis une session authentifiée :

   ```sh
   npm publish .build/npm/bocal-0.2.0-preview.0.tgz
   ```

   La CI ne publie jamais : son workflow est en lecture seule et la politique interdit explicitement les commandes `publish`, `deploy` et `gh release`.
7. **Publier l'image** via une release GitHub en joignant le manifeste, le rootfs, l'archive des sources correspondantes, les notices, le SBOM et les checksums. Le CLI récupère l'image depuis `https://github.com/benoitpetit/bocal/releases/download/<image-id>/`.

## Après publication

- Mettre à jour `README.md`, `docs/README.md` et `SKILL.md` : retirer la mention « release en préparation » une fois le paquet effectivement disponible.
- Vérifier `npm install --global bocal`, puis `bocal image fetch bocal-unkernel-aarch64-v1` et `bocal doctor` sur une machine propre.
- Consigner la release dans `CHANGELOG.md`.

## Ce qui reste hors publication

- Les tests `NOT_RUN` sur les hôtes qui ne fournissent pas les namespaces/cgroups durcis doivent rester marqués comme tels, pas comme des succès.
- Les benchmarks de boot, latence et RSS ne sont pas des critères de publication ; leurs cibles restent des objectifs de développement non vérifiés.
- Aucune compatibilité n'est revendiquée pour les autres architectures hôtes, macOS, Windows ou Android.
