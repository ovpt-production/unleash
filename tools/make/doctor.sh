#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Diagnostic des prérequis, versions, ports et dépendances optionnelles (`make doctor`).

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$SCRIPT_DIR/common.sh"

OS_NAME=$(uname -s)
ARCH_NAME=$(uname -m)
WARN_COUNT=0
FAIL_COUNT=0

ok() { printf '  [OK]   %s\n' "$1"; }
warn() { printf '  [WARN] %s\n' "$1"; WARN_COUNT=$((WARN_COUNT + 1)); }
fail() { printf '  [FAIL] %s\n' "$1"; FAIL_COUNT=$((FAIL_COUNT + 1)); }

echo "=== OVPT Unleash — Diagnostic environnement ($OS_NAME / $ARCH_NAME) ==="
echo "  Dépôt         : $REPO_ROOT"
echo "  DATA_ROOT     : $DATA_ROOT"
echo "  Binaires      : $BIN_DIR (PROFILE=$PROFILE)"
echo "  Frontend dist : $DIST_DIR"
echo ""

echo "1. Outils requis pour build & exécution locale"
EXPECTED_RUST=$(sed -n 's/^channel *= *"\([^"]*\)"/\1/p' "$REPO_ROOT/rust-toolchain.toml" | head -n 1 || true)
if command -v rustc >/dev/null 2>&1 && command -v cargo >/dev/null 2>&1; then
    if RUST_VER=$(rustc --version 2>/dev/null) && [ -n "$RUST_VER" ]; then
        if [ -n "$EXPECTED_RUST" ] && ! printf '%s' "$RUST_VER" | grep -q "$EXPECTED_RUST"; then
            warn "rustc présent ($RUST_VER), toolchain recommandée : $EXPECTED_RUST (rustup toolchain install $EXPECTED_RUST)"
        else
            ok "Rust : $RUST_VER"
        fi
    else
        fail "rustc présent mais non fonctionnel (\`rustc --version\` a échoué)"
    fi
else
    fail "rustc/cargo introuvables. Installer via : curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh"
fi

if command -v node >/dev/null 2>&1; then
    if NODE_VER=$(node --version 2>/dev/null) && [ -n "$NODE_VER" ]; then
        node_clean=${NODE_VER#v}
        node_clean=${node_clean%%-*}
        case "$node_clean" in
            *.*)
                node_maj=${node_clean%%.*}
                node_rest=${node_clean#*.}
                node_min=${node_rest%%[!0-9]*}
                case "$node_maj:$node_min" in
                    *[!0-9:]* | :* | *:)
                        fail "Node.js : version non reconnue ($NODE_VER ; requis : Node >= 20.19.0 ou >= 22.12.0)"
                        ;;
                    *)
                        if [ "$node_maj" -gt 22 ] || { [ "$node_maj" -eq 22 ] && [ "$node_min" -ge 12 ]; } || { [ "$node_maj" -eq 20 ] && [ "$node_min" -ge 19 ]; }; then
                            ok "Node.js : $NODE_VER"
                        else
                            fail "Node.js trop ancien : $NODE_VER (requis par Vite 7 : >= 20.19.0 ou >= 22.12.0)"
                        fi
                        ;;
                esac
                ;;
            *)
                fail "Node.js : version non reconnue ($NODE_VER ; requis : Node >= 20.19.0 ou >= 22.12.0)"
                ;;
        esac
    else
        fail "node présent mais non fonctionnel (\`node --version\` a échoué)"
    fi
else
    fail "node introuvable. Installer Node >= 20.19 ou >= 22.12 (macOS: brew install node@22 ; Ubuntu: nodejs.org / nvm)"
fi

if command -v pnpm >/dev/null 2>&1; then
    if PNPM_VER=$(pnpm --version 2>/dev/null) && [ -n "$PNPM_VER" ]; then
        ok "pnpm : $PNPM_VER"
    else
        fail "pnpm présent mais non fonctionnel (\`pnpm --version\` a échoué). Vérifier corepack ou réinstaller pnpm"
    fi
else
    fail "pnpm introuvable. Installer via : corepack enable && corepack prepare pnpm@latest --activate"
fi

if command -v python3 >/dev/null 2>&1; then
    if PY_VER=$(python3 --version 2>&1) && [ -n "$PY_VER" ]; then
        py_clean=${PY_VER#Python }
        py_clean=${py_clean%% *}
        case "$py_clean" in
            *.*)
                py_maj=${py_clean%%.*}
                py_rest=${py_clean#*.}
                py_min=${py_rest%%[!0-9]*}
                case "$py_maj:$py_min" in
                    *[!0-9:]* | :* | *:)
                        fail "Python 3 : version non reconnue ($PY_VER ; requis : Python >= 3.10)"
                        ;;
                    *)
                        if [ "$py_maj" -gt 3 ] || { [ "$py_maj" -eq 3 ] && [ "$py_min" -ge 10 ]; }; then
                            ok "Python 3 : $PY_VER"
                        else
                            fail "Python 3 trop ancien : $PY_VER (requis : Python >= 3.10)"
                        fi
                        ;;
                esac
                ;;
            *)
                fail "Python 3 : version non reconnue ($PY_VER ; requis : Python >= 3.10)"
                ;;
        esac
    else
        fail "python3 présent mais non fonctionnel (\`python3 --version\` a échoué)"
    fi
else
    fail "python3 introuvable. Installer Python >= 3.10"
fi

for tool in curl openssl; do
    if command -v "$tool" >/dev/null 2>&1; then
        ok "$tool : disponible"
    else
        fail "$tool introuvable. Installer $tool via votre gestionnaire de paquets"
    fi
done

if [ -n "${UNLEASH_HOST_GUI_WORK_DIR:-}" ]; then
    if command -v rsync >/dev/null 2>&1; then
        ok "rsync : disponible (synchronisation frontend hors dépôt)"
    else
        fail "rsync introuvable (requis pour la copie frontend hors dépôt UNLEASH_HOST_GUI_WORK_DIR)"
    fi
fi

echo ""
echo "2. Cache & système de fichiers"
if [ -f "$REPO_ROOT/tools/bench/env.sh" ]; then
    ok "tools/bench/env.sh détecté (CARGO_TARGET_DIR=$EFFECTIVE_TARGET_DIR)"
    if [ -n "${UNLEASH_HOST_GUI_WORK_DIR:-}" ]; then
        ok "Build frontend hors dépôt actif (UNLEASH_HOST_GUI_WORK_DIR configuré)"
    fi
else
    ok "Mode standard sans tools/bench/env.sh (CARGO_TARGET_DIR=$EFFECTIVE_TARGET_DIR)"
fi

if [ -x "$BIN_DIR/unleash" ] && [ -x "$BIN_DIR/unleashd" ]; then
    ok "Binaires déjà compilés dans $BIN_DIR"
else
    warn "Binaires non compilés dans $BIN_DIR (lancer : make build)"
fi

if [ -f "$DIST_DIR/index.html" ]; then
    ok "Assets Web compilés présents ($DIST_DIR/index.html)"
else
    warn "Assets Web absents dans $DIST_DIR (lancer : make build)"
fi

echo ""
echo "3. Ports locaux"
for p_desc in "$WEB_PORT:Web UI native (WEB_PORT)" "$DOCKER_WEB_PORT:Web Docker autonome (DOCKER_WEB_PORT)"; do
    p="${p_desc%%:*}"
    desc="${p_desc#*:}"
    if port_is_listening "$p"; then
        if web_status_ok "$p" && is_pid_running "$WEB_PID_FILE" "unleash"; then
            ok "Port $p ($desc) : occupé par notre unleash-web actif"
        else
            warn "Port $p ($desc) déjà occupé (surcharge possible via WEB_PORT=7442 ou DOCKER_WEB_PORT=17443)"
        fi
    else
        ok "Port $p ($desc) : libre"
    fi
done
if port_is_listening 17432; then
    ok "Port 17432 (Stack OIDC ovtp-ops) : actif"
else
    ok "Port 17432 (Stack OIDC ovtp-ops (optionnel)) : libre"
fi

echo ""
echo "4. Outils optionnels (Docker, OIDC, Kubernetes, AI-Guard)"
if command -v docker >/dev/null 2>&1; then
    DOCKER_COMPOSE_VER=$(run_with_timeout 4 docker compose version --short 2>/dev/null || true)
    if [ -n "$DOCKER_COMPOSE_VER" ]; then
        ok "docker + docker compose : $DOCKER_COMPOSE_VER"
    elif run_with_timeout 4 docker compose version >/dev/null 2>&1; then
        ok "docker + docker compose : OK"
    else
        warn "docker présent mais plugin 'docker compose' absent ou lent (requis pour make up-web-docker / up-oidc)"
    fi
else
    warn "docker absent (optionnel pour usage local natif ; requis pour up-web-docker / up-oidc)"
fi

if command -v kubectl >/dev/null 2>&1; then
    ok "kubectl : disponible (k8s-dry-run / up-k8s-dev)"
else
    warn "kubectl absent (optionnel, requis uniquement pour k8s-dry-run / up-k8s-dev)"
fi

if [ -d "$OVTP_OPS_DIR" ]; then
    ok "Pile sœur OIDC détectée : OVTP_OPS_DIR"
else
    warn "OVTP_OPS_DIR absent ($OVTP_OPS_DIR) — make up-oidc nécessite Keycloak ovtp-ops"
fi

if [ -d "$AI_GUARD_DIR" ]; then
    ok "Pile sœur AI-Guard détectée : AI_GUARD_DIR"
else
    warn "AI_GUARD_DIR absent ($AI_GUARD_DIR) — make up-guard démarrera un serveur GuardPort v1.1 de démonstration local"
fi

echo ""
if [ "$FAIL_COUNT" -gt 0 ]; then
    echo "Résultat : $FAIL_COUNT erreur(s) bloquante(s), $WARN_COUNT avertissement(s)."
    exit 1
fi
echo "Résultat : prêt pour \`make quickstart\` ($WARN_COUNT avertissement(s) non bloquant(s))."
