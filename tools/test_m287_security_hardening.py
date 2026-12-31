#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""M287 Security Overview regression tests for Python CI scripts, probes, and E2E harnesses."""
from __future__ import annotations

import importlib.util
import io
import json
import os
import re
import ssl
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[1]


def _load_module(name: str, rel_path: str):
    path = REPO_ROOT / rel_path
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


class TestM287SecurityHardening(unittest.TestCase):
    def test_cve_watch_registry_host_sanitization_blocks_spoofed_urls(self) -> None:
        """M287 (#241, #242): canonical cve_watch registry parsing must match exact host and reject traversal."""
        cw = _load_module("m287_cve_watch", ".github/scripts/cve_watch.py")

        called_urls: list[str] = []

        def fake_http_json(url: str, headers: dict[str, str] | None = None, timeout: int = 20):
            called_urls.append(url)
            if url.startswith("https://hub.docker.com/v2/repositories/"):
                return 200, {"results": [{"name": "v1.0.0"}]}, {}
            if url.startswith("https://ghcr.io/token?"):
                return 200, {"token": "tok"}, {}
            if url.startswith("https://ghcr.io/v2/"):
                return 200, {"tags": ["dev-12345678"]}, {}
            return 404, {}, {}

        with mock.patch.object(cw, "http_json", side_effect=fake_http_json):
            self.assertEqual(
                cw.resolve_registry_ref("docker.io/library/alpine", ["v"], None, None),
                "docker.io/library/alpine:v1.0.0",
            )
            self.assertEqual(
                cw.resolve_registry_ref("ghcr.io/ovpt-production/unleash", ["dev-"], None, None),
                "ghcr.io/ovpt-production/unleash:dev-12345678",
            )
            self.assertTrue(any("hub.docker.com/v2/repositories/library/alpine/" in u for u in called_urls))
            self.assertTrue(any("ghcr.io/v2/ovpt-production/unleash/tags/list" in u for u in called_urls))

            called_urls.clear()
            # Spoofed/embedded/traversal refs MUST never trigger hub.docker.com or ghcr.io API calls.
            for bad in (
                "docker.io.evil.com/library/alpine",
                "evil.com/docker.io/alpine",
                "ghcr.io@evil.com/org/repo",
                "docker.io:8443/library/alpine",
                "ghcr.io/ovpt/../secret",
                "https://ghcr.io/org/repo",
                "ghcr.io/org/repo?foo=bar",
                "ghcr.io/",
                "",
            ):
                cw.resolve_registry_ref(bad, ["v"], None, None)
            self.assertEqual(called_urls, [], f"spoofed/traversal refs must never call registry APIs: {called_urls}")
            # Traversal/malformed paths on allowlisted registries MUST return None fail-closed.
            for rejected in (
                "ghcr.io/ovpt/../secret",
                "ghcr.io/org/repo?foo=bar",
                "ghcr.io/",
                "",
            ):
                self.assertIsNone(cw.resolve_registry_ref(rejected, ["v"], None, None), f"must reject {rejected!r}")

    def test_ollama_request_counter_sanitizes_content_type_header(self) -> None:
        """M287 (#245): sanitize_content_type must strip/reject CRLF response splitting."""
        probe = _load_module("m287_ollama_probe", "qualification/probes/ollama_request_counter.py")

        self.assertEqual(probe.sanitize_content_type("application/json"), "application/json")
        self.assertEqual(
            probe.sanitize_content_type("text/event-stream; charset=utf-8"),
            "text/event-stream; charset=utf-8",
        )
        for bad in (
            "application/json\r\nX-Injected: evil",
            "text/plain\nSet-Cookie: sid=evil",
            "text/plain\rSet-Cookie: sid=evil",
            "",
            None,
            "not a valid mime type",
        ):
            self.assertEqual(
                probe.sanitize_content_type(bad),
                "application/json",
                f"must neutralize {bad!r}",
            )

    def test_e2e_scripts_enforce_tls_1_2_minimum_and_no_plaintext_secret_copy(self) -> None:
        """M287 (#232..#238, #246): E2E harnesses enforce TLSv1_2 minimum and avoid copying OIDC secrets."""
        tls_scripts = (
            "tools/e2e/run_deployments_matrix.py",
            "tools/e2e/run_redteam_v2_e2e.py",
            "tools/e2e/verify_k8s_unleash.py",
        )
        for rel in tls_scripts:
            text = (REPO_ROOT / rel).read_text(encoding="utf-8")
            self.assertIn(
                "minimum_version = ssl.TLSVersion.TLSv1_2",
                text,
                f"{rel} must enforce TLSv1_2 minimum",
            )

        matrix_text = (REPO_ROOT / "tools/e2e/run_deployments_matrix.py").read_text(encoding="utf-8")
        self.assertNotIn("c4-oidc.secret", matrix_text)

        # Functional test of verify_k8s_unleash.make_strict_ssl_context
        vk = _load_module("m287_verify_k8s", "tools/e2e/verify_k8s_unleash.py")
        with tempfile.TemporaryDirectory() as td:
            # Generate a minimal self-signed CA cert to verify SSLContext minimum_version directly.
            ca_file = Path(td) / "ca.pem"
            import subprocess
            subprocess.run(
                [
                    "openssl",
                    "req",
                    "-x509",
                    "-newkey",
                    "rsa:2048",
                    "-keyout",
                    str(Path(td) / "ca.key"),
                    "-out",
                    str(ca_file),
                    "-days",
                    "1",
                    "-nodes",
                    "-subj",
                    "/CN=m287-test-ca",
                ],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            ctx = vk.make_strict_ssl_context(ca_file)
            self.assertEqual(ctx.minimum_version, ssl.TLSVersion.TLSv1_2)
            self.assertTrue(ctx.check_hostname)
            self.assertEqual(ctx.verify_mode, ssl.CERT_REQUIRED)

    def test_codeql_config_excludes_tests_only_not_production(self) -> None:
        """M287 Lot C: .github/codeql/codeql-config.yml excludes test paths and keeps prod covered."""
        cfg_path = REPO_ROOT / ".github/codeql/codeql-config.yml"
        self.assertTrue(cfg_path.is_file(), "codeql-config.yml must exist")
        text = cfg_path.read_text(encoding="utf-8")
        for required in ("**/tests/**", "**/tests.rs", "**/*.test.*", "**/*.spec.*", "tools/test_*.py"):
            self.assertIn(required, text)
        for forbidden in ("crates/", "apps/gui-renderer/src", ".github/scripts"):
            self.assertNotIn(f'- "{forbidden}', text)


if __name__ == "__main__":
    unittest.main()
