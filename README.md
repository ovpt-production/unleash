# OVPT Unleash — Orchestrateur local d'agents & de workflows durables

[![Licence Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

**OVPT Unleash** est un orchestrateur local open-source (licence **Apache-2.0**) composé d'un daemon Rust par utilisateur (`unleashd`), d'un ledger SQLite durable, d'un moteur de workflows bornés (`unleash.workflow.v1.2`), d'automatisations déterministes sans appel modèle (`F019`), d'une passerelle d'exécution multi-fournisseurs (`ADR-28` cloud, locaux et auto-hébergés mTLS), d'une interface complète en **parité CLI / TUI / GUI / Web distante (`unleash-web`)** et d'un port de contrôle sécurité **AI-Guard (`GuardPort v1.1`)**.

> [!NOTE]
> Pour démarrer et exploiter Unleash aujourd'hui, suivez ce README et [`docs/`](docs/README.md). L'archive historique pré-M326 est conservée hors dépôt public.

---

## Démarrer en 5 minutes

Depuis un clone propre sur macOS ou Linux :

```sh
make doctor      # 1. Vérifie outils (rustc/cargo, node/pnpm, docker, curl, openssl) et ports locaux
make quickstart  # 2. Compile si besoin, amorce SQLite hors dépôt et démarre unleashd + unleash-web
make demo        # 3. Crée un projet + une mission, valide/publie un workflow v1.2 et exécute un run
```

Une fois `make quickstart` terminé :
- Interface Web : ouvrez le lien `http://127.0.0.1:7432/#unleash_launch=…` affiché par `make quickstart` (jeton `0600` dans `$(DATA_ROOT)/runtime/unleash-web.launch-token`)
- TUI terminal complète : `make up-tui`
- Smoke test complet (< 30 s) : `make test-quick`
- Arrêt propre sans orphelin : `make down`

---

## Architecture V1

```mermaid
flowchart LR
    subgraph Clients["Clients reconnectables (zéro règle métier locale)"]
        CLI["unleash CLI"]
        TUI["unleash-tui (Ratatui)"]
        WEB["unleash-web (ADR-27)\nnone | OTP | Argon2id | OIDC | proxy"]
        GUI["Tauri GUI + gui-renderer"]
    end

    subgraph Authority["Autorité unique par utilisateur OS (INV-032)"]
        DAEMON["unleashd (Rust)\nSocket Unix 0600 · network_mode: none"]
        SQLITE[("SQLite WAL\n(Moteur V1 actif)\n[MySQL ADR-21: fail-closed V1]")]
        PTY["unleash-process-host\nTerminaux PTY & bwrap/Seatbelt"]
        SSE["SSE /api/v1/events\n+ opt-in worker-missions.v2\n(NATS JetStream au-dessus dans AIFM C12)"]
    end

    subgraph External["Modèles IA & Sécurité"]
        ROUTER["Routeur ADR-28 (reqwest + rustls)\nOpenAI · Anthropic · Gemini x-goog-api-key · xAI (Grok)\nOllama · LM Studio · llama.cpp · MLX · vLLM · mTLS"]
        GUARD["AI-Guard (GuardPort v1.1)\nHTTPS mTLS + HMAC + approval_v1"]
    end

    CLI --> DAEMON
    TUI --> DAEMON
    WEB --> DAEMON
    GUI --> DAEMON
    DAEMON --> SQLITE
    DAEMON --> PTY
    DAEMON --> SSE
    DAEMON --> ROUTER
    DAEMON <-->|allow / deny / require_approval| GUARD
```

---

## Aperçu des écrans

| Dialogue multi-LLM & routage ADR-28 | Workbench workflows 26 étapes |
| --- | --- |
| ![Dialogue multi-LLM](docs/assets/chat-multi-llm.png) | ![Workbench workflows](docs/assets/workflow-26-steps-workbench.png) |

| Approbation humaine GuardPort v1.1 | Parc fournisseurs & budgets |
| --- | --- |
| ![Approbation humaine GuardPort](docs/assets/guardport-human-approval.png) | ![Parc fournisseurs et budgets](docs/assets/providers-fleet-budget.png) |

---

## Base de développement

Après `make build`, lancer `make seed` avec une racine de développement dédiée.
La commande appelle `unleash dev seed --data-root <chemin-absolu>` pour créer
le jeu de données et conserve une base déjà initialisée. Le chemin par défaut
est `$HOME/.unleash-dev` (schéma consolidé `ADR-23`).

## Ouvrir l’interface graphique sur macOS

Dans une session graphique, avec les dépendances du renderer installées
et le daemon de développement démarré par `make up`, construire le renderer
puis ouvrir le client Tauri sur le socket du daemon.

```sh
pnpm --dir apps/gui-renderer build
cargo run --locked -p unleash-gui -- --socket "${DATA_ROOT:-$HOME/.unleash-dev}/runtime/rdv/daemon.sock"
```

## Quel mode lancer ? (Quick Start OSS → `Makefile`)

Consultez `make help` pour la liste complète des cibles. Le profil par défaut se trouve dans [`.env.example`](.env.example) et chaque mode dispose d'un modèle dédié sous `examples/env/` (`0` secret) ; un fichier `.env` à la racine est chargé automatiquement par `make` (sans écraser les variables déjà fournies dans l'environnement ou sur la ligne de commande) :

| Mode souhaité | Commande `make` | Profil `.env` exemple | Cas d'usage & frontière technique |
| --- | --- | --- | --- |
| **Local SQLite (Démarrage 5 min)** | `make quickstart` / `make up` | [`.env.example`](.env.example) · [`examples/env/local-sqlite.env.example`](examples/env/local-sqlite.env.example) | `unleashd` + `unleash web serve` sur `127.0.0.1:7432` (`auth_mode = none` + jeton de lancement `0600`) avec données sous `$(HOME)/.unleash-dev` |
| **Terminal TUI interactif (Local SQLite)** | `make up-tui` | [`examples/env/local-sqlite.env.example`](examples/env/local-sqlite.env.example) | Ouvre `unleash-tui` en parité fonctionnelle complète avec la GUI |
| **Local MySQL (`ADR-21` / HA)** | `make up-mysql` | [`examples/env/local-mysql.env.example`](examples/env/local-mysql.env.example) | En V1, SQLite WAL est l'unique moteur runtime local actif (`StorageBackend::MySql` échoue fail-closed). `make up-mysql` ne démarre pas de daemon MySQL : il valide la barrière (`t_f001_006_startup_barrier`) et documente la baseline `crates/unleash-store/src/mysql/schema.sql` (`10` tables InnoDB, tests qualifiés / HA) |
| **Docker Compose autonome (SQLite)** | `make up-web-docker` | [`examples/env/docker-compose.env.example`](examples/env/docker-compose.env.example) | Pile conteneurisée [`deploy/web/compose.local.yaml`](deploy/web/compose.local.yaml) (`unleashd` `network_mode: none`, Web sur `127.0.0.1:17433`) |
| **Docker Compose + SSO OIDC Keycloak** | `make up-oidc` | [`examples/env/docker-compose.env.example`](examples/env/docker-compose.env.example) | Pile [`deploy/web/compose.ovtp-ops.yaml`](deploy/web/compose.ovtp-ops.yaml) raccordée au réseau `ovtp-identity` (`https://unleash.ovpt.localhost:17432`) |
| **Temps réel SSE & Contrat `ADR-26`** | `make up-nats` | [`examples/env/local-sqlite.env.example`](examples/env/local-sqlite.env.example) | Zéro dépendance NATS dans Unleash (`INV-032`). Valide `/api/v1/events` SSE et qualifie `worker_missions_v2_batch` |
| **Supervision AI-Guard (`GuardPort v1.1`)** | `make up-guard` | [`examples/env/docker-compose.env.example`](examples/env/docker-compose.env.example) | Démontre `https_mtls` + HMAC + `allow` / `deny` / `require_approval` (`approval_v1`) + kill-switch |
| **Kubernetes DEV / QA** | `make k8s-dry-run` / `make up-k8s-dev` | [`examples/env/k8s-sso.env.example`](examples/env/k8s-sso.env.example) | Image distroless `cc-debian13:nonroot` (zéro shell, `unleash runtime`), `CiliumNetworkPolicy` L7 `toFQDNs`, VAP `ovpt-pod-runtime-hardening` (`0` warning), overlays [`dev`](deploy/k8s/overlays/dev/kustomization.yaml), [`qa`](deploy/k8s/overlays/qa/kustomization.yaml), [`dev-gvisor`](deploy/k8s/overlays/dev-gvisor/kustomization.yaml) & OpenBao + ESO ([`deploy/k8s/README.md`](deploy/k8s/README.md)) |
| **Kubernetes Airgap B2B (Stack 2)** | `kubectl apply -k deploy/k8s/overlays/homelab-dev-airgap` | [`examples/env/k8s-sso.env.example`](examples/env/k8s-sso.env.example) | Overlays isolés [`homelab-dev-airgap`](deploy/k8s/overlays/homelab-dev-airgap/kustomization.yaml) & [`homelab-qa-airgap`](deploy/k8s/overlays/homelab-qa-airgap/kustomization.yaml) (`unleash-airgap`, zéro egress Internet, `NVIDIA-Nemotron-3.5-Bolt-E2B-2GB` mTLS — voir [`deploy/k8s/README.md`](deploy/k8s/README.md)) |
| **Kubernetes QA Démo Publique** | `kubectl --context qa apply --dry-run=server -k deploy/k8s/overlays/qa-demo` | [`examples/env/k8s-sso.env.example`](examples/env/k8s-sso.env.example) | Overlays additifs [`qa-demo`](deploy/k8s/overlays/qa-demo/kustomization.yaml) (`unleash.cloud.demo.ovpt.ai`) & [`homelab-qa-airgap-demo`](deploy/k8s/overlays/homelab-qa-airgap-demo/kustomization.yaml) (`unleash.airgap.demo.ovpt.ai`, voir [`deploy/k8s/README.md`](deploy/k8s/README.md)) |

---

## Carte de la documentation & des exemples

- **Documentation complète** : [`docs/README.md`](docs/README.md)
  - [`docs/quickstart.md`](docs/quickstart.md) — Du `git clone` au premier workflow exécuté
  - [`docs/workflows.md`](docs/workflows.md) — Conception, validation RFC 8785, simulation et exécution (`sequence`, `choice`, `parallel`, `for_each`)
  - [`docs/providers.md`](docs/providers.md) — OpenAI, Anthropic, Google Gemini (`x-goog-api-key`), xAI (Grok), Ollama, LM Studio, `llama.cpp`, MLX, vLLM & endpoints mTLS
  - [`docs/automations-and-agents.md`](docs/automations-and-agents.md) — Automatisations F019 déterministes, hiérarchie `N+2`/`N+1`/`N`, PTY & frontière Q-21
  - [`docs/web-and-oidc.md`](docs/web-and-oidc.md) — `unleash-web` (`unleash web serve`), 5 profils d'authentification, Keycloak OIDC & reverse proxy
  - [`docs/ai-guard-integration.md`](docs/ai-guard-integration.md) — `GuardPort v1.1`, approbation humaine, kill-switch & mode Worker Zero-Secret (inclut la consommation des pièces jointes assainies CDR via le bundle `aifm.workflow-execution.v1` dans `unleash-aifm-bootstrap`)
  - [`docs/deployment.md`](docs/deployment.md) — Comparatif Local, Compose, SQLite/MySQL ADR-21, SSE/NATS ADR-26 & Kubernetes DEV/QA
  - [`docs/TRADEMARKS.md`](docs/TRADEMARKS.md) — Politique de marques Apache-2.0 §6, non-affiliation (Unleash AS / `getunleash.io`) & statut `COMP-008`
  - [`docs/troubleshooting.md`](docs/troubleshooting.md) — Dépannage ports, `/run/user/<uid>`, montage réseau, trousseau OS & `make reset CONFIRM=1`
- **8 exemples exécutables** : [`examples/README.md`](examples/README.md) (`make examples-check` et `make examples-all`)
- **Toutes les commandes `make`** : [`Makefile`](Makefile) (`make help`)
- **Veille CVE automatique (CVE-Watch)** : [`.github/workflows/cve-watch.yml`](.github/workflows/cve-watch.yml) tourne sur runners publics GitHub-hosted (`ubuntu-24.04`) toutes les 6 h (`30 0,6,12,18 * * *` UTC) selon [`.github/cve-watch.json`](.github/cve-watch.json) (image `unleash`, Rust, `apps/gui-renderer` pnpm, binaires épinglés dont `cosign` / `syft` / `trivy` / `docker-scout` / `cargo-deny`). Les PR externes/forks sont strictement exclues et n'accèdent à aucun secret (`CVE_BOT_TOKEN`, `DOCKERHUB_*`). [`.github/workflows/cve-auto-tag.yml`](.github/workflows/cve-auto-tag.yml) applique la garde CalVer alignée `vYY.MM.DD.FIX` (zéro tag solitaire hors train OVPT).
