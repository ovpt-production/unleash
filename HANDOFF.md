# HANDOFF — OVPT Unleash

- **Dernière mise à jour** : `2026-12-31` (M326 Clean-Slate — Option A, Lots 1..5)
- **Dépôt** : `ovpt-production/unleash` (dépôt **PUBLIC**, licence Apache-2.0)
- **Branche de référence** : `dev`

## État courant

- **Workspace Rust (`23` crates)** : `unleash-daemon`, `unleash-store` (SQLite `STRICT` 138 tables + MySQL 8.4 baseline 10 tables), `unleash-web` (`ADR-27`), `unleash-gui` (Tauri 2), `unleash-tui`, `unleash-cli`, `unleash-aifm-bootstrap` (`worker-missions.v2`), `unleash-guard-adapter` (`GuardPort v1.1`), etc.
- **Frontend (`apps/gui-renderer/`)** : React 19 + TypeScript + Vite 7 + Design System OVPT v2.1 (**Volt `#E2FA66`** + Encre Noire `#0F172A`), i18n FR/EN (`5 256 / 5 256` clés), `OvptGuidedTour` (M318).
- **Supply-Chain & Conformité** : `qualification/packaging/{sbom.cdx.json,THIRD-PARTY-LICENSES}` (`tools/generate_sbom.py --check`), `deny.toml`, `skills-lock.json`, `.agents/licenses/`, `ci-cve-shield-coverage.json`, `OVPT-VERSION-1` (`/api/version` + `/api/v1/version`), CalVer OVPT (`M325`).
- **Contrats embarqués conservés** : `.claude/schemas/` (`deploy/k8s/Dockerfile:42` + `include_str!`), `.claude/examples/`, `.claude/catalog/operations.json`, `qualification/probes/{test_failed_workflow_counts,ollama_request_counter,check_standalone_dependencies}.py`, `examples/01..08`.

## Clean-Slate M326 (Archive historique scellée RO)

L'historique antérieur de `HANDOFF.md` (`591 Ko`), du dossier de conception R7 (`COMMENCER-ICI.html`, `LIRE-MOI.md`, `SYNTHESE.md`, `CHECKSUMS.sha256`, `CLAUDE.md`, `GEMINI.md`, `AGENTS.md`, `tools/design-package/`), de `.claude/` (hors `schemas/`, `examples/`, `catalog/operations.json`), de `.codex/`, de `qualification/{evidence,m0..m7,aifm,probes}` (hors packaging et 3 sondes CI), des campagnes E2E vidéo/pass historiques (`apps/gui-renderer/e2e/{demos,user-journeys,pass3,pass5,pass6,m132}`) et des 6 rapports V1 `docs/` a été archivé en lecture seule (`SHA256SUMS` vérifié) :

- **Archive RO scellée** : `/Volumes/Home/MacStudioData/archives-ro-m326-pre-purge/Unleash/`
- **Ancien journal complet** : `/Volumes/Home/MacStudioData/archives-ro-m326-pre-purge/Unleash/HANDOFF.md`

## Commandes de vérification locales

```sh
make doctor && make test-quick && make examples-check
python3 -B tools/generate_sbom.py --check
python3 -B -m unittest discover -s tools
python3 -B -m unittest discover -s .github/scripts -t .github/scripts
pnpm --dir apps/gui-renderer run format:check && pnpm --dir apps/gui-renderer run typecheck && pnpm --dir apps/gui-renderer run lint && pnpm --dir apps/gui-renderer test && pnpm --dir apps/gui-renderer run build
cargo fmt --all -- --check && cargo clippy --workspace --all-targets --locked -- -D warnings
```
