#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Helper IPC minimal (stdlib uniquement) autour des binaires `unleash` / `unleashd`."""

from __future__ import annotations

import json
import os
import re
import select
import subprocess
import tempfile
import time
import urllib.request
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any


def repo_root() -> Path:
    env_root = os.environ.get("REPO_ROOT")
    if env_root:
        return Path(env_root).resolve()
    return Path(__file__).resolve().parents[2]


def _resolve_cargo_target_dir(root: Path) -> Path:
    env_target = os.environ.get("CARGO_TARGET_DIR")
    if env_target:
        return Path(env_target)
    bench_env = root / "tools" / "bench" / "env.sh"
    if bench_env.is_file():
        probe = subprocess.run(
            ["/bin/sh", "-c", 'UNLEASH_ENV_QUIET=1 . "$1" >/dev/null 2>&1 && printf "%s" "${CARGO_TARGET_DIR:-}"', "sh", str(bench_env)],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            check=False,
        )
        out = probe.stdout.strip()
        if out:
            return Path(out)
    return root / "target"


def find_binaries(profile: str | None = None) -> tuple[Path, Path]:
    root = repo_root()
    prof = profile or os.environ.get("PROFILE", "debug")
    bin_dir_env = os.environ.get("BIN_DIR")
    if bin_dir_env:
        bdir = Path(bin_dir_env)
    else:
        target_dir = _resolve_cargo_target_dir(root)
        bdir = target_dir / prof
        if not os.environ.get("CARGO_TARGET_DIR") and not (
            (bdir / "unleash").is_file() and (bdir / "unleashd").is_file()
        ):
            local_bdir = root / "target" / prof
            if (local_bdir / "unleash").is_file() and (local_bdir / "unleashd").is_file():
                bdir = local_bdir
    return bdir / "unleash", bdir / "unleashd"


def resolve_socket_path() -> Path | None:
    sock = os.environ.get("SOCKET_PATH") or os.environ.get("UNLEASH_SOCKET_PATH")
    if sock:
        return Path(sock)
    data_root = Path(os.path.expanduser(os.environ.get("DATA_ROOT", "~/.unleash-dev"))).resolve()
    candidate = data_root / "runtime" / "rdv" / "daemon.sock"
    return candidate if candidate.exists() else None


def _resolve_linux_secret_tool() -> str | None:
    for candidate in ("/usr/bin/secret-tool", "/bin/secret-tool"):
        if Path(candidate).is_file():
            return candidate
    return None


def store_os_secret(opaque_ref: str, secret_value: str) -> bool:
    """Enregistre un secret éphémère dans le trousseau OS natif (macOS Keychain ou Linux secret-tool)."""
    import base64

    sysname = os.uname().sysname
    if sysname == "Darwin" and Path("/usr/bin/security").exists():
        encoded = "ovpt-b64v1:" + base64.b64encode(secret_value.encode("utf-8")).decode("ascii")
        hex_payload = encoded.encode("utf-8").hex()
        script = f'add-generic-password -U -s "ovpt.unleash" -a "{opaque_ref}" -X "{hex_payload}"\n'
        proc = subprocess.run(
            ["/usr/bin/security", "-i"],
            input=script.encode("utf-8"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
        return proc.returncode == 0

    if sysname == "Linux":
        dbus = os.environ.get("DBUS_SESSION_BUS_ADDRESS", "").strip()
        tool = _resolve_linux_secret_tool()
        if dbus and tool:
            proc = subprocess.run(
                [
                    tool,
                    "store",
                    "--label",
                    f"OVPT Unleash ({opaque_ref})",
                    "service",
                    "ovpt.unleash",
                    "account",
                    opaque_ref,
                ],
                input=secret_value.encode("utf-8"),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                check=False,
            )
            return proc.returncode == 0
    return False


def delete_os_secret(opaque_ref: str) -> None:
    sysname = os.uname().sysname
    if sysname == "Darwin" and Path("/usr/bin/security").exists():
        subprocess.run(
            ["/usr/bin/security", "delete-generic-password", "-s", "ovpt.unleash", "-a", opaque_ref],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
    elif sysname == "Linux":
        dbus = os.environ.get("DBUS_SESSION_BUS_ADDRESS", "").strip()
        tool = _resolve_linux_secret_tool()
        if dbus and tool:
            subprocess.run(
                [tool, "clear", "service", "ovpt.unleash", "account", opaque_ref],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )


def store_macos_keychain_secret(opaque_ref: str, secret_value: str) -> bool:
    """Alias historique conservé pour compatibilité : délègue à `store_os_secret`."""
    return store_os_secret(opaque_ref, secret_value)


def delete_macos_keychain_secret(opaque_ref: str) -> None:
    delete_os_secret(opaque_ref)


@dataclass
class EphemeralDaemon:
    data_dir: Path
    rdv_dir: Path
    socket_path: Path
    proc: subprocess.Popen[bytes]
    authority_generation: str


def _is_ready_record(parsed: Any) -> bool:
    return (
        isinstance(parsed, dict)
        and isinstance(parsed.get("socket_path"), str)
        and bool(parsed["socket_path"].strip())
        and isinstance(parsed.get("authority_generation"), str)
        and bool(parsed["authority_generation"].strip())
    )


def _wait_ready_json(proc: subprocess.Popen[bytes], timeout_s: float = 15.0) -> dict[str, Any]:
    assert proc.stdout is not None
    now = time.monotonic()
    deadline = now + timeout_s
    last_ignored = ""
    while now < deadline:
        if hasattr(proc.stdout, "fileno"):
            try:
                fd = proc.stdout.fileno()
            except (AttributeError, OSError, TypeError, ValueError):
                fd = None
            if isinstance(fd, int) and not isinstance(fd, bool) and fd >= 0:
                remaining = max(0.0, deadline - now)
                ready, _, _ = select.select([fd], [], [], min(remaining, 0.05))
                if not ready:
                    if proc.poll() is not None:
                        err = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
                        raise RuntimeError(f"unleashd s'est arrêté prématurément ({proc.returncode}): {err}")
                    now = time.monotonic()
                    continue
        line = proc.stdout.readline()
        if line:
            text = line.decode("utf-8", errors="replace").strip()
            if text.startswith("{"):
                try:
                    parsed = json.loads(text)
                except json.JSONDecodeError:
                    last_ignored = text
                else:
                    if _is_ready_record(parsed):
                        if time.monotonic() < deadline:
                            return parsed
                        break
                    last_ignored = text
            elif text:
                last_ignored = text
        if proc.poll() is not None:
            err = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
            raise RuntimeError(f"unleashd s'est arrêté prématurément ({proc.returncode}): {err}")
        time.sleep(0.05)
        now = time.monotonic()
    suffix = f" (dernière ligne ignorée: {last_ignored!r})" if last_ignored else ""
    raise TimeoutError(f"Timeout en attendant --ready-json d'unleashd{suffix}")


def _is_validation_report_valid(val: Any) -> bool:
    if not isinstance(val, dict):
        return False
    has_status = "status" in val and val["status"] is not None
    has_valid = "valid" in val and val["valid"] is not None
    if not has_status and not has_valid:
        return False
    if has_status and val["status"] != "valid":
        return False
    if has_valid and val["valid"] is not True:
        return False
    return True


def _check_validation_identity(
    val: dict[str, Any],
    *,
    project_id: str,
    draft_id: str,
    draft_revision: int,
    validation_report_id: str,
) -> None:
    for field, expected in (
        ("project_id", project_id),
        ("validation_report_id", validation_report_id),
        ("draft_id", draft_id),
        ("draft_revision", draft_revision),
    ):
        if field in val:
            actual = val[field]
            if isinstance(actual, bool) or actual != expected:
                raise RuntimeError(
                    f"Validation workflow incohérente ({field}={actual!r}, attendu {expected!r}): "
                    f"{json.dumps(val, ensure_ascii=False)}"
                )


def _decode_json_pointer_token(token: str) -> str:
    return re.sub(r"~([01])", lambda m: "/" if m.group(1) == "1" else "~", token)


def _iter_for_each_nodes(workflow_doc: Any) -> list[dict[str, Any]]:
    if not isinstance(workflow_doc, dict):
        return []
    body = workflow_doc.get("body")
    if not isinstance(body, dict):
        return []
    found: list[dict[str, Any]] = []
    stack: list[Any] = [body]
    while stack:
        node = stack.pop()
        if not isinstance(node, dict):
            continue
        if node.get("kind") == "for_each":
            found.append(node)
            if isinstance(node.get("body"), dict):
                stack.append(node["body"])
        for child_key in ("steps", "branches"):
            children = node.get(child_key)
            if isinstance(children, list):
                stack.extend(children)
        cases = node.get("cases")
        if isinstance(cases, list):
            for case in cases:
                if isinstance(case, dict) and isinstance(case.get("then"), dict):
                    stack.append(case["then"])
        if isinstance(node.get("otherwise"), dict):
            stack.append(node["otherwise"])
    return found


def _unsupported_for_each_input_paths(workflow_doc: Any) -> list[str]:
    unsupported: list[str] = []
    for node in _iter_for_each_nodes(workflow_doc):
        items = node.get("items")
        if isinstance(items, dict) and items.get("source") == "path":
            path = items.get("path")
            if isinstance(path, str) and path.startswith("/input/"):
                raw_key = path[len("/input/") :]
                if not raw_key or "/" in raw_key:
                    unsupported.append(path)
    return unsupported


def _default_for_each_inputs(workflow_doc: Any) -> dict[str, Any] | None:
    min_counts: dict[str, int] = {}
    for node in _iter_for_each_nodes(workflow_doc):
        items = node.get("items")
        if isinstance(items, dict) and items.get("source") == "path":
            path = items.get("path")
            if isinstance(path, str) and path.startswith("/input/"):
                raw_key = path[len("/input/") :]
                if raw_key and "/" not in raw_key:
                    key = _decode_json_pointer_token(raw_key)
                    raw_max = node.get("max_items", 3)
                    max_items = (
                        raw_max
                        if isinstance(raw_max, int) and not isinstance(raw_max, bool) and raw_max >= 1
                        else 3
                    )
                    count = min(3, max_items)
                    prev = min_counts.get(key)
                    min_counts[key] = count if prev is None else min(prev, count)
    if not min_counts:
        return None
    return {key: [f"lot-{idx}" for idx in range(1, count + 1)] for key, count in min_counts.items()}


class UnleashCli:
    """Client CLI JSON strict vers un daemon actif."""

    def __init__(self, unleash_bin: Path, socket_path: Path, timeout_ms: int = 30000) -> None:
        self.unleash_bin = unleash_bin
        self.socket_path = socket_path
        self.timeout_ms = timeout_ms
        self._authority_generation: str | None = None

    def run_json(self, *args: str) -> Any:
        cmd = [
            str(self.unleash_bin),
            "--socket",
            str(self.socket_path),
            "--timeout-ms",
            str(self.timeout_ms),
            "--json",
            *args,
        ]
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=False)
        if proc.returncode != 0:
            raise RuntimeError(
                f"Commande CLI en échec (rc={proc.returncode}): {' '.join(args)}\n"
                f"stderr: {proc.stderr.strip()}\nstdout: {proc.stdout.strip()}"
            )
        out = proc.stdout.strip()
        return json.loads(out) if out else {}

    def authority_generation(self) -> str:
        if not self._authority_generation:
            st = self.status()
            self._authority_generation = str(st["authority_generation"])
        return self._authority_generation

    def health(self) -> dict[str, Any]:
        return self.run_json("health")

    def status(self) -> dict[str, Any]:
        return self.run_json("status")

    def query(self, op: str, payload: dict[str, Any] | None = None, project_id: str | None = None) -> Any:
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
            json.dump(payload or {}, tf)
            tf_path = tf.name
        try:
            args = ["op", "query", op]
            if project_id:
                args.extend(["--project", project_id])
            args.extend(["--payload", f"@{tf_path}"])
            res = self.run_json(*args)
            return res.get("result", res)
        finally:
            try:
                os.unlink(tf_path)
            except OSError:
                pass

    def command(
        self,
        op: str,
        aggregate_id: str,
        expected_revision: int,
        payload: dict[str, Any] | None = None,
        project_id: str | None = None,
        wait: bool = False,
    ) -> Any:
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
            json.dump(payload or {}, tf)
            tf_path = tf.name
        try:
            args = [
                "op",
                "command",
                op,
                "--aggregate",
                aggregate_id,
                "--expected-revision",
                str(expected_revision),
            ]
            if project_id:
                args.extend(["--project", project_id])
            if wait:
                args.append("--wait")
            args.extend(["--payload", f"@{tf_path}"])
            res = self.run_json(*args)
            return res.get("receipt", res)
        finally:
            try:
                os.unlink(tf_path)
            except OSError:
                pass

    def create_project(self, name: str, project_id: str | None = None) -> str:
        pid = project_id or str(uuid.uuid4())
        self.run_json("project", "create", "--name", name, "--project-id", pid)
        return pid

    def assign_mission(
        self,
        project_id: str,
        mission_id: str | None = None,
        project_revision: int = 1,
    ) -> tuple[str, Any]:
        mid = mission_id or str(uuid.uuid4())
        rcpt = self.command(
            "AssignMission",
            mid,
            0,
            {
                "completion_policy": "mechanical",
                "state": "active",
                "scopes": {
                    "implementation": {"kind": "project", "revision": project_revision},
                    "selected.exports": {"kind": "project", "revision": project_revision},
                    "integration": {"kind": "project", "revision": project_revision},
                    "browser.target": {"kind": "project", "revision": project_revision},
                    "browser.design": {"kind": "project", "revision": project_revision},
                    "mission": {"kind": "project", "revision": project_revision},
                },
            },
            project_id=project_id,
        )
        res_ref = str(rcpt.get("result_ref", ""))
        if res_ref.startswith("mission-scope:"):
            return mid, res_ref.split("mission-scope:", 1)[1]
        ev = self.query(
            "SearchEvents",
            {"aggregate_id": mid, "event_type": "MissionAssigned", "page_size": 5},
            project_id=project_id,
        )
        items = ev.get("items", [])
        if not items:
            raise RuntimeError(f"Événement MissionAssigned introuvable pour mission {mid} (rcpt={rcpt})")
        return mid, items[0]["payload"]["scope_ref"]

    def create_validate_publish_run_workflow(
        self,
        project_id: str,
        mission_id: str,
        scope_ref: dict[str, Any],
        workflow_doc: dict[str, Any],
        workflow_id: str | None = None,
        reason: str = "demo workflow run",
        wait_terminal: bool = True,
        timeout_s: float = 30.0,
        inputs: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        draft_id = str(uuid.uuid4())
        val_id = str(uuid.uuid4())
        wf_id = workflow_id or workflow_doc.get("workflow_id") or f"wf-{uuid.uuid4().hex[:8]}"
        if isinstance(workflow_doc, dict) and workflow_doc.get("workflow_id") != wf_id:
            workflow_doc = {**workflow_doc, "workflow_id": wf_id}
        run_id = str(uuid.uuid4())

        self.command(
            "CreateWorkflowDraft",
            draft_id,
            0,
            {"source": {"kind": "text", "text": json.dumps(workflow_doc, ensure_ascii=False)}},
            project_id=project_id,
        )
        self.command(
            "ValidateWorkflowDraft",
            val_id,
            0,
            {"draft_id": draft_id, "draft_revision": 1, "catalogue_snapshot_ref": None},
            project_id=project_id,
        )
        val = self.query(
            "GetWorkflowValidation",
            {"validation_report_id": val_id},
            project_id=project_id,
        )
        if not _is_validation_report_valid(val):
            raise RuntimeError(f"Validation workflow refusée: {json.dumps(val, ensure_ascii=False)}")
        _check_validation_identity(
            val,
            project_id=project_id,
            draft_id=draft_id,
            draft_revision=1,
            validation_report_id=val_id,
        )
        digest = val["normalized_digest"]

        self.command(
            "PublishWorkflowVersion",
            draft_id,
            1,
            {
                "draft_id": draft_id,
                "draft_revision": 1,
                "validation_report_id": val_id,
                "normalized_digest": digest,
                "workflow_id": wf_id,
                "expected_previous_version": 0,
            },
            project_id=project_id,
        )
        create_payload: dict[str, Any] = {
            "mission_id": mission_id,
            "source": {
                "kind": "workflow_version",
                "id": wf_id,
                "version": 1,
                "digest": digest,
            },
            "purpose": "operational",
            "predecessor_run_id": None,
            "selection_reason": reason,
            "scope_ref": scope_ref,
        }
        if inputs is None:
            unsupported_paths = _unsupported_for_each_input_paths(workflow_doc)
            if unsupported_paths:
                raise RuntimeError(
                    "InvalidArgument: entrées explicites requises pour les chemins for_each "
                    f"non pris en charge: {unsupported_paths}"
                )
            effective_inputs = _default_for_each_inputs(workflow_doc)
        else:
            effective_inputs = inputs
        if effective_inputs is not None:
            create_payload["inputs"] = effective_inputs
        self.command(
            "CreateRun",
            run_id,
            0,
            create_payload,
            project_id=project_id,
        )
        self.command("StartRun", run_id, 1, {}, project_id=project_id)

        terminal_states = {"succeeded", "failed", "cancelled", "stopped"}
        run_state: dict[str, Any] = {}
        timed_out = False
        if wait_terminal:
            deadline = time.monotonic() + timeout_s
            reached_terminal = False
            while time.monotonic() < deadline:
                run_state = self.query("GetRun", {"run_id": run_id}, project_id=project_id)
                if not isinstance(run_state, dict):
                    raise RuntimeError(f"Projection GetRun invalide: {run_state!r}")
                for field, expected in (
                    ("run_id", run_id),
                    ("mission_id", mission_id),
                    ("project_id", project_id),
                ):
                    if field in run_state and run_state[field] != expected:
                        raise RuntimeError(
                            f"GetRun incohérent ({field}={run_state[field]!r}, attendu {expected!r}): {run_state}"
                        )
                st = run_state.get("state")
                if st in terminal_states:
                    if time.monotonic() < deadline:
                        reached_terminal = True
                    break
                time.sleep(0.15)
            timed_out = not reached_terminal
        return {
            "draft_id": draft_id,
            "validation_report_id": val_id,
            "workflow_id": wf_id,
            "normalized_digest": digest,
            "run_id": run_id,
            "run": run_state,
            "timed_out": timed_out,
        }


class DaemonSession:
    """Context manager : réutilise un daemon actif ou démarre un daemon éphémère isolé."""

    def __init__(self, force_ephemeral: bool = False, extra_env: dict[str, str] | None = None) -> None:
        self.force_ephemeral = force_ephemeral
        self.extra_env = extra_env or {}
        self._tmpdir: tempfile.TemporaryDirectory[str] | None = None
        self._ephemeral: EphemeralDaemon | None = None
        self.client: UnleashCli | None = None
        self.data_root: Path | None = None

    def __enter__(self) -> UnleashCli:
        unleash_bin, unleashd_bin = find_binaries()
        if not unleash_bin.exists() or not unleashd_bin.exists():
            raise RuntimeError(f"Binaires introuvables ({unleash_bin}). Lancez `make build`.")

        existing = None if self.force_ephemeral else resolve_socket_path()
        if existing is not None:
            cli = UnleashCli(unleash_bin, existing)
            try:
                cli.health()
                self.client = cli
                return cli
            except Exception:
                pass

        # Utilise /tmp avec un préfixe très court pour rester sous la limite Unix sun_path (104 octets).
        self._tmpdir = tempfile.TemporaryDirectory(prefix="ul-")
        root = Path(self._tmpdir.name)
        data_dir = root / "d"
        rdv_dir = root / "r"
        data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        rdv_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(rdv_dir, 0o700)

        env = os.environ.copy()
        env.update(self.extra_env)
        proc = subprocess.Popen(
            [
                str(unleashd_bin),
                "--data-root",
                str(data_dir),
                "--rendezvous-dir",
                str(rdv_dir),
                "--foreground",
                "--ready-json",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
        try:
            ready = _wait_ready_json(proc)
        except Exception:
            proc.terminate()
            proc.wait(timeout=3)
            raise
        sock = Path(ready["socket_path"])
        self._ephemeral = EphemeralDaemon(
            data_dir=data_dir,
            rdv_dir=rdv_dir,
            socket_path=sock,
            proc=proc,
            authority_generation=ready["authority_generation"],
        )
        self.data_root = data_dir
        self.client = UnleashCli(unleash_bin, sock)
        return self.client

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if self._ephemeral is not None:
            try:
                self.client.run_json("daemon", "stop") if self.client else None
            except Exception:
                pass
            try:
                self._ephemeral.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self._ephemeral.proc.terminate()
                try:
                    self._ephemeral.proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    self._ephemeral.proc.kill()
        if self._tmpdir is not None:
            self._tmpdir.cleanup()


def check_web_status(port: int) -> dict[str, Any]:
    url = f"http://127.0.0.1:{port}/api/v1/auth/status"
    with urllib.request.urlopen(url, timeout=3) as resp:
        if resp.status != 200:
            raise RuntimeError(f"GET {url} -> HTTP {resp.status}")
        return json.loads(resp.read().decode("utf-8"))
