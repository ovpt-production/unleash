# Haute Disponibilité (HA) Kubernetes — OVPT Unleash

DEV et QA utilisent le profil **`HA-Warm-Recovery`** (une autorité SQLite WAL locale synchronisée sur PVC NFS + sauvegardes atomiques). Le profil **`HA-Active`** (`deploy/k8s/overlays/prod-ha/`) implémente et qualifie **`HYP-UNL-009` / `UNL-01`** : `3` Pods co-localisés `unleashd` + `unleash-web` coordonnés par bail atomique **`active_lease`**, instantanés SQLite fencés (SHA-256 + `PRAGMA integrity_check`), registre ACID des sessions/révocations OIDC sur **`MySQL` 8.4 `InnoDB` TLS (`VERIFY_IDENTITY`)** et relais interne authentifié HMAC-SHA256 **Standby → Leader**.

> Le mode **local Open-Source SQLite** (`Makefile`, `make seed`, `make up`, `make test-quick`) reste 100 % préservé par défaut : `UNLEASH_HA_MODE` absent ou `warm_recovery` ouvre exclusivement SQLite local et échoue en mode fail-closed si une variable `UNLEASH_HA_*` incohérente ou `UNLEASH_NATS_URL` est présente.

---

## 1. Comparatif des deux topologies

| Critère | `HA-Warm-Recovery` (`overlays/dev`, `overlays/qa`) | `HA-Active` (`overlays/prod-ha`) |
| :--- | :--- | :--- |
| **Niveau HA OVPT** | Niveau 4 — Exemption explicite mono-écrivain (`EXEMPT` dans `verify-k8s-ha.py`) | Niveau 2 (`HA-Active` qualifié `HYP-UNL-009` / `UNL-01`) |
| **Topologie Pods** | 1 Pod unique (`unleashd` + `unleash-web` via UDS `0600`, `replicas: 1`, `strategy: Recreate`) | 3 Pods `Deployment/unleash-web` (`replicas: 3`, `PDB minAvailable: 2`, `RollingUpdate maxUnavailable: 0`), chacun co-localisant `unleashd` et `unleash-web` (UDS `0600` sur `emptyDir` RAM `unleash-rdv`) |
| **Sessions Web OIDC** | Magasin opaque serveur en RAM (`SessionStore`, cookie `__Host-unleash_session`) | Cookies signés **HMAC-SHA256** (`session_signing_key_file`, `0400`, `>= 32` octets) + registre partagé ACID **`MySQL` 8.4 `InnoDB` TLS** (`session_revocation_backend = "mysql"`, table `unleash_ha_web_sessions`, zéro PVC RWX NFS) |
| **Anti-double exécution** | Verrou OS exclusif `AuthorityLock` + `strategy: Recreate` (`INV-032`) | Bail distribué atomique `FOR UPDATE` (`unleash_ha_leases`) avec horloge serveur `MySQL` UTC, jeton de clôture monotone (`fence`), garde locale monotone `HaLeaseGuard`, rejet `StaleEpoch` en veille et rejet `StaleFence` côté `MySQL` |
| **Relais Standby → Leader** | Sans objet (mono-Pod) | Tous les Pods restent `200 Ready` (fail-closed `503` si aucun leader vivant) ; les Pods Standby authentifient session/CSRF localement puis relaient les opérations métier au `leader_web_url` sur saut signé HMAC-SHA256 (`X-Unleash-HA-Hop`, `<= 30 s`, anti-boucle 1 saut) |
| **Stockage & Continuité** | SQLite WAL sur `emptyDir` local + instantanés atomiques monotones NFS (`--persist-sync-interval-secs 3`) | SQLite WAL sur `emptyDir` local (écrivain unique Leader) + instantanés chauds `rusqlite::backup::Backup` fencés (`unleash_ha_authority_snapshots`, SHA-256 + `PRAGMA integrity_check`, rétention 3 générations, hydratation atomique `0600` à la promotion) |
| **RPO / RTO mesurés** | RPO 0 s (gracieux) / 3 s (`SIGKILL`), RTO < 30 s | RPO **0 s** sur `SIGTERM` (instantané final fencé + libération bail), bascule gracieuse **`< 1 s`** (`688–818 ms` en qualification Docker `MySQL` 8.4.13 TLS), reprise `SIGKILL` **`~3 s`** (`<= TTL` du bail, `15 s` par défaut en `prod-ha`) |
| **Sécurité & Runtime** | `PodSecurity restricted`, UID 1000, `readOnlyRootFilesystem: true`, `runc-exception`, 0 TCP sur `unleashd` (`INV-032`), 0 secret exposé (`INV-052`) | Idem + `automountServiceAccountToken: false` (zéro accès API K8s), isolation secrète `unleashd` vs `unleash-web` (`init-unleash-mysql-secret` séparé d'`OIDC`/`HMAC`), `runc-exception` documentée (`GVISOR-UNL-INCOMPAT-02/03`) |

---

## 2. Profil `HA-Warm-Recovery` (homelab DEV & QA)

Défini dans [`deploy/k8s/base/deployment.yaml`](../deploy/k8s/base/deployment.yaml) et les overlays [`deploy/k8s/overlays/dev/`](../deploy/k8s/overlays/dev/kustomization.yaml) et [`deploy/k8s/overlays/qa/`](../deploy/k8s/overlays/qa/kustomization.yaml) :

- **Exemption explicite et traçable** : le `Deployment/unleash` porte les annotations normatives `ovpt.io/ha-tier: "HA-Warm-Recovery"`, `ovpt.io/ha-exemption-reason`, `ovpt.io/ha-rpo-graceful: "0s"`, `ovpt.io/ha-rpo-sigkill: "3s"` et `ovpt.io/ha-rto-target: "30s"`, ainsi que le label `app: unleash` attendu par `verify-k8s-ha.py --pod-kill --env qa --target unleash`.
- **Arrêt et publication finale**
  - `unleash-web` exécute `lifecycle.preStop` (`sleep 5`) pour laisser Traefik vider les requêtes HTTP en cours avant `SIGTERM` (`DRN=Y` dans l'audit HA).
  - À réception du signal, `unleash-web` cesse d’accepter des connexions, ferme ses flux SSE et donne jusqu’à cinq secondes aux réponses HTTP déjà engagées avant d’interrompre celles encore en cours.
  - Après `SIGTERM`, `unleashd` demande le drainage et tente la dernière synchronisation de SQLite vers `/var/lib/unleash-persist`.
- **Reprise rapide (`RTO < 30 s`)** : `startupProbe` cadencée à `1 s` (`failureThreshold: 30`), `readinessProbe` à `5 s` et `livenessProbe` à `15 s` sur les deux conteneurs (`unleash status` IPC borné côté `unleashd` et `/api/v1/healthz` côté `unleash-web`).

### Qualification QA (`HA-Warm-Recovery`)

Le contrôle 10b vérifie l’identifiant et le nom du projet renvoyés par `GetProject` après remplacement. Le contrôle 10b ne mesure ni l’époque ni la séquence. Pour établir la continuité du journal, conserver le reçu de la dernière génération publiée ainsi que celui de la base reprise et vérifier l’identité de lignée, de flux et de dernière séquence engagée.

```sh
source ~/homelab-k8s/env.sh
# 1. Audit déclaratif & live (0 GAP attendu sur unleash, PRB=Y, DRN=Y, EXEMPT HA-Warm-Recovery)
python3 -B ../ovtp-ops/scripts/verify-k8s-ha.py --audit-only --env qa

# 2. Test de panne réelle sous rafale HTTPS continue
python3 -B ../ovtp-ops/scripts/verify-k8s-ha.py --pod-kill --env qa --target unleash

# 3. Contrôle 10b de présence du projet après remplacement
python3 -B tools/e2e/verify_k8s_unleash.py --env qa --compare-dev
```

---

## 3. Profil `HA-Active` qualifié (Production HA — `deploy/k8s/overlays/prod-ha/`)

Dans l’[overlay `prod-ha`](../deploy/k8s/overlays/prod-ha/kustomization.yaml), chaque Pod de `Deployment/unleash-web` co-localise `unleashd` et sa façade `unleash-web` (`--socket /run/unleash-rdv/rdv/daemon.sock` sur l’`emptyDir` RAM partagé `unleash-rdv`). Conformément à `INV-032`, `unleashd` n’expose aucun port TCP et une façade ne joint que le daemon de son propre Pod.

1. **Façade Web (`unleash-web`, `replicas: 3`, `PDB minAvailable: 2`)**
   - Dispersion sur nœuds distincts (`topologySpreadConstraints` avec `matchLabelKeys: [pod-template-hash]` et `nodeTaintsPolicy: Honor`, `RollingUpdate maxUnavailable: 0`).
   - **Connexion OIDC sans affinité (`OPUS-025`)** : transaction PKCE S256 scellée AES-256-GCM (clé dérivée HKDF de `session_signing_key_file`, TTL 5 min) dans `__Host-unleash_oidc_tx`.
   - **Sessions & révocations ACID sur `MySQL` 8.4 TLS (`HYP-UNL-009` / `HYP-UNL-037`)** : `session_revocation_backend = "mysql"` stocke uniquement les `session_id` non secrets et horodatages dans `unleash_ha_web_sessions` (`FOR UPDATE`, `VERIFY_IDENTITY`, zéro PVC RWX NFS). Une déconnexion sur le Pod A révoque immédiatement le cookie signé sur tous les réplicas (`401` immédiat même en cache RAM), avec journal local `.pending.json` (`ASTRA-144`) et refus fail-closed `503` si `MySQL` est indisponible (`ASTRA-143`).
   - **Relais interne authentifié Standby → Leader** : chaque Pod reste `200 Ready` tant que `MySQL` et un Leader actif non expiré sont sains (`503` fail-closed sinon, et `?require_leader=true` disponible pour diagnostics). Un Pod Standby valide localement session/CSRF puis relaie les requêtes métier vers `leader_web_url` (`https://` obligatoire, TLS natif sur TCP `7432`) sur un saut signé HMAC-SHA256 (`X-Unleash-HA-Hop: 1`, `X-Unleash-HA-Relay-Ts`, `X-Unleash-HA-Relay-Secure`, `X-Unleash-HA-Relay-Nonce`, `X-Unleash-HA-Relay-Sig`, fenêtre `<= 30 s`). Le HMAC couvre le SHA-256 du corps et les en-têtes `Cookie` / CSRF / workspace / suite-bridge. La `NetworkPolicy` restreint TCP `7432` exclusivement aux Pods `traefik` et aux pairs `unleash-web` du même namespace.
   - **Exception runtime `runc`** : les preuves live sur Talos ont établi trois incompatibilités structurelles de `runtimeClassName: gvisor` (`runsc`) sur Unleash (`GVISOR-UNL-INCOMPAT-01` NFSv4.1 `root_squash`, `02` `emptyDir` monté en `9p` vs `REQ-CORE-001`, `03` UDS `AF_UNIX` invisible entre deux conteneurs d’un même Pod). `prod-ha` applique donc `ovpt.io/runtime-class-policy: runc-exception` tout en conservant `PodSecurity restricted`, distroless `cc-debian13:nonroot`, `seccompProfile: RuntimeDefault`, `readOnlyRootFilesystem: true` et `CiliumNetworkPolicy` L7.
   - **Limitation de débit locale (`OPUS-164`)** : en multi-réplicas sans affinité, compléter les garde-fous locaux `AuthRateLimiter`/`IpWindowRateLimiter` par un `Middleware` Traefik edge rate-limit global en amont.

2. **Coordination & Continuité d’autorité (`unleashd`, `UNLEASH_HA_MODE=active_lease`)**
   - `unleashd` valide en mode fail-closed `UNLEASH_HA_MODE=active_lease` + `UNLEASH_STORAGE_BACKEND=mysql` + `UNLEASH_MYSQL_{HOST,PORT,DATABASE,USER,PASSWORD_FILE,TLS_CA_FILE,TLS_MODE}` (`verify_identity` ou `verify_ca` uniquement ; `UNLEASH_NATS_URL` toujours refusé conformément à `ADR-26`).
   - Amorçage idempotent `INSERT IGNORE` + transaction `REPEATABLE READ` `SELECT ... FOR UPDATE` sur `unleash_ha_leases` avec horloge serveur `MySQL` (`UNIX_TIMESTAMP(NOW(3))*1000`, immunisé contre la dérive d’horloge entre nœuds et sans interblocage gap-lock InnoDB).
   - En veille (**Standby**), `unleashd` n’ouvre jamais SQLite en écriture : il répond uniquement à `Hello` et `GetDaemonStatus` sur son UDS `0600` et refuse toute commande/requête métier avec `ReasonCode::StaleEpoch`.
   - À la promotion (**Leader**), `unleashd` hydrate atomiquement `unleash-authority.db` (`0600`) depuis le dernier instantané vérifié de `unleash_ha_authority_snapshots` (`SHA-256` + `PRAGMA integrity_check`), garde chaque commande IPC via `HaLeaseGuard::guard_local_write()` et vérifie la clôture distribuée avant chaque effet autonome (ordonnanceur, sauvegardes, connecteurs).
   - À l’arrêt propre (`SIGTERM`/`SIGINT`), le Leader draine, publie un instantané final fencé (`RPO = 0`) puis libère son bail atomiquement pour une reprise immédiate (`< 1 s`). Sur panne brutale (`SIGKILL`), le réplica Standby prend automatiquement le relais dès l’expiration du bail (`<= lease_duration_ms`) et rejette toute écriture tardive de l’ancien Leader (`StaleFence`).

### Contrôle de rendu Kustomize & suites de qualification (`prod-ha`)

Prérequis cluster avant tout déploiement `prod-ha` : instance `MySQL` 8.4 `InnoDB` TLS (`unleash-mysql.unleash.svc.cluster.local:3306`, `require_secure_transport=ON`, `innodb_flush_log_at_trx_commit=1`), Secrets `ovtp-identity-oidc-secret`, `unleash-web-session-signing-key` et `unleash-mysql-secret` (`MYSQL_PASSWORD`), ConfigMap `ovtp-identity-config` (`ca.crt`), `ClusterIssuer` et redirect URI Keycloak `https://unleash.prod.k8s.home.arpa/*`.

```sh
kubectl kustomize deploy/k8s/overlays/prod-ha >/dev/null
python3 -B -m unittest -v tools.test_k8s_persistence.ProdHaOverlayTopologyTests
python3 -B -m unittest -v tools/test_container_hardening.py
cargo test --locked -p unleash-daemon --features mysql --test t_ha_active_lease_mysql
cargo test --locked -p unleash-web --features mysql --test ha_active_mysql_multi_instance
```

Voir aussi :
- [Guide de déploiement général](deployment.md)
- [Guide opérateur Kubernetes DEV & QA](../deploy/k8s/README.md)
- [Interface Web & SSO OIDC](web-and-oidc.md)
