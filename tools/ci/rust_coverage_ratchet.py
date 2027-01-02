#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Blocking stable-Rust LLVM coverage runner & ratchet for OVPT Unleash (M296 Phase 1).

Uses official stable Rust 1.94.1 `-C instrument-coverage` (ZERO `RUSTC_BOOTSTRAP`,
ZERO unstable `-Z` flags) with rustup `llvm-tools` (`llvm-profdata` + `llvm-cov`),
exporting file segments (`--skip-functions --skip-expansions`) and measuring strictly
production-only LLVM MIR region (branch/decision) and line coverage:

- Strictly scoped to `crates/<crate>/src/**/*.rs` in the configured crate set
  (never `target/`, never `tests/`, never `*_tests.rs`/`*_test.rs`/`tests.rs`,
  never stdlib or cargo cache).
- Strictly excludes inline `#[cfg(test)]` blocks and standalone `#[test]` /
  `#[tokio::test]` items from both numerator and denominator via Rust-aware
  delimiter lexing over LLVM coverage segments.
- Supports explicit, documented exclusions (`documented_exclusions` / `exclude_globs`)
  for non-hermetic live OS / external DB / daemon-loop glue covered by `ci.yml` or
  live Homelab DEV/QA E2E.

Works identically on macOS arm64 (local) and GitHub Actions `ubuntu-24.04`.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import fnmatch
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
from fractions import Fraction
from pathlib import Path
from typing import Any

_TEST_ATTR_RE = re.compile(
    r"^#\[\s*(?:cfg\(\s*(?:test|all\(\s*test\b[^)]*\))\s*\)|(?:tokio::)?test\b)"
)


def resolve_llvm_tools_bin() -> Path:
    """Locate `llvm-profdata` and `llvm-cov` inside the active rustup sysroot."""
    sysroot = subprocess.check_output(["rustc", "--print", "sysroot"], text=True).strip()
    vv = subprocess.check_output(["rustc", "-vV"], text=True)
    host = ""
    for line in vv.splitlines():
        if line.startswith("host:"):
            host = line.split(":", 1)[1].strip()
            break
    if not host:
        raise RuntimeError("Unable to determine rustc host triple from `rustc -vV`.")
    llvm_bin = Path(sysroot) / "lib" / "rustlib" / host / "bin"
    for tool in ("llvm-profdata", "llvm-cov"):
        candidate = llvm_bin / tool
        if not candidate.is_file():
            raise FileNotFoundError(
                f"Missing `{tool}` at {candidate}. Run `rustup component add llvm-tools`."
            )
    return llvm_bin


def _skip_rust_non_code(source_text: str, i: int, line: int) -> tuple[int, int, bool]:
    """Advance past a Rust comment, raw string, regular string, or char/byte literal."""
    n = len(source_text)
    ch = source_text[i]
    # Line comment
    if ch == "/" and i + 1 < n and source_text[i + 1] == "/":
        i += 2
        while i < n and source_text[i] != "\n":
            i += 1
        return i, line, True
    # Nested block comment
    if ch == "/" and i + 1 < n and source_text[i + 1] == "*":
        depth = 1
        i += 2
        while i < n and depth > 0:
            if source_text[i] == "\n":
                line += 1
                i += 1
            elif source_text[i] == "/" and i + 1 < n and source_text[i + 1] == "*":
                depth += 1
                i += 2
            elif source_text[i] == "*" and i + 1 < n and source_text[i + 1] == "/":
                depth -= 1
                i += 2
            else:
                i += 1
        return i, line, True
    # Raw string literal: r"...", r#"..."#, br#"..."#, cr#"..."#
    raw_prefix = 0
    prev_is_ident = i > 0 and (source_text[i - 1].isalnum() or source_text[i - 1] == "_")
    if not prev_is_ident:
        if ch == "r":
            raw_prefix = 1
        elif ch in ("b", "c") and i + 1 < n and source_text[i + 1] == "r":
            raw_prefix = 2
    if raw_prefix:
        j = i + raw_prefix
        hashes = 0
        while j < n and source_text[j] == "#":
            hashes += 1
            j += 1
        if j < n and source_text[j] == '"':
            j += 1
            end_marker = '"' + ("#" * hashes)
            end_idx = source_text.find(end_marker, j)
            if end_idx == -1:
                line += source_text[j:].count("\n")
                return n, line, True
            line += source_text[j:end_idx].count("\n")
            return end_idx + len(end_marker), line, True
    # Regular string literal
    if ch == '"':
        i += 1
        while i < n:
            c = source_text[i]
            if c == "\n":
                line += 1
                i += 1
            elif c == "\\":
                if i + 1 < n and source_text[i + 1] == "\n":
                    line += 1
                i += 2
            elif c == '"':
                i += 1
                break
            else:
                i += 1
        return i, line, True
    # Char / byte literal (distinct from lifetimes `'a` / `'static`)
    if ch == "'":
        if i + 1 < n and source_text[i + 1] == "\\":
            j = i + 2
            while j < n and source_text[j] != "'" and source_text[j] != "\n":
                j += 1
            if j < n and source_text[j] == "'":
                return j + 1, line, True
        elif i + 2 < n and source_text[i + 1] != "\n" and source_text[i + 2] == "'":
            return i + 3, line, True
        return i + 1, line, True
    return i, line, False


def _tokenize_rust_structure(source_text: str) -> list[tuple[int, int, str, str]]:
    """Lex Rust source into outer attributes (`#[...]`) and structural `{`, `}`, `;` tokens.

    Skips line comments (`//`), nested block comments (`/* ... */`), raw string
    literals (`r#"..."#`, `br#"..."#`, `cr#"..."#`), regular string literals
    (`"..."`), and char/byte literals (`'{'`, `'\''`) without confusing lifetimes
    like `'a` or `'static`.
    """
    tokens: list[tuple[int, int, str, str]] = []
    n = len(source_text)
    i = 0
    line = 1

    while i < n:
        ch = source_text[i]
        if ch == "\n":
            line += 1
            i += 1
            continue
        next_i, next_line, skipped = _skip_rust_non_code(source_text, i, line)
        if skipped:
            i, line = next_i, next_line
            continue
        # Outer attribute `#[...]`
        if ch == "#" and i + 1 < n and source_text[i + 1] == "[":
            attr_start_line = line
            attr_start_idx = i
            bracket_depth = 1
            i += 2
            while i < n and bracket_depth > 0:
                ac = source_text[i]
                if ac == "\n":
                    line += 1
                    i += 1
                    continue
                ni, nl, sk = _skip_rust_non_code(source_text, i, line)
                if sk:
                    i, line = ni, nl
                    continue
                if ac == "[":
                    bracket_depth += 1
                elif ac == "]":
                    bracket_depth -= 1
                i += 1
            tokens.append((attr_start_line, line, "attr", source_text[attr_start_idx:i]))
            continue
        if ch in "{};":
            tokens.append((line, line, "delim", ch))
        i += 1
    return tokens


def _tokenize_rust_delimiters(source_text: str) -> list[tuple[int, str]]:
    """Lex Rust source to extract structural `{`, `}`, `;` with 1-based line numbers."""
    return [(sline, text) for sline, _, kind, text in _tokenize_rust_structure(source_text) if kind == "delim"]


def compute_inline_test_lines(source_text: str) -> set[int]:
    """Return 1-based line numbers belonging to `#[cfg(test)]` or `#[test]` items."""
    tokens = _tokenize_rust_structure(source_text)
    test_lines: set[int] = set()
    num_toks = len(tokens)
    idx = 0

    while idx < num_toks:
        sline, eline, kind, text = tokens[idx]
        if kind == "attr" and _TEST_ATTR_RE.match(text):
            start_line = sline
            end_line = eline
            idx += 1
            # Consume any stacked outer attributes attached to the same annotated item.
            while idx < num_toks and tokens[idx][2] == "attr":
                end_line = tokens[idx][1]
                idx += 1
            brace_depth = 0
            seen_brace = False
            while idx < num_toks:
                _, t_eline, t_kind, t_text = tokens[idx]
                if t_kind == "delim":
                    if t_text == "{":
                        brace_depth += 1
                        seen_brace = True
                    elif t_text == "}":
                        brace_depth -= 1
                        if seen_brace and brace_depth <= 0:
                            end_line = t_eline
                            idx += 1
                            break
                    elif t_text == ";" and not seen_brace:
                        end_line = t_eline
                        idx += 1
                        break
                idx += 1
            for ln in range(start_line, end_line + 1):
                test_lines.add(ln)
        else:
            idx += 1
    return test_lines


def count_production_segments(
    segments: list[list[Any]],
    excluded_lines: set[int],
) -> tuple[int, int, int, int]:
    """Compute (regions_covered, regions_total, lines_covered, lines_total) excluding `excluded_lines`."""
    reg_total = 0
    reg_covered = 0
    line_counts: dict[int, int] = {}
    num_segs = len(segments)

    for idx, seg in enumerate(segments):
        line = int(seg[0])
        count = int(seg[2])
        has_count = bool(seg[3])
        is_entry = bool(seg[4])
        is_gap = bool(seg[5]) if len(seg) > 5 else False

        if is_entry and not is_gap and line not in excluded_lines:
            reg_total += 1
            if count > 0:
                reg_covered += 1

        if has_count and not is_gap:
            if idx + 1 < num_segs:
                next_line = int(segments[idx + 1][0])
                next_col = int(segments[idx + 1][1])
                last_line = next_line - 1 if (next_col == 1 and next_line > line) else next_line
            else:
                last_line = line
            for ln in range(line, last_line + 1):
                if ln in excluded_lines:
                    continue
                prev = line_counts.get(ln)
                if prev is None or count > prev:
                    line_counts[ln] = count

    line_total = len(line_counts)
    line_covered = sum(1 for v in line_counts.values() if v > 0)
    return reg_covered, reg_total, line_covered, line_total


def _normalize_rel_path(filename: str, repo_root: Path) -> str | None:
    """Map an llvm-cov filename to a POSIX path relative to `repo_root`, or None if external."""
    raw = filename.replace("\\", "/")
    root_posix = repo_root.resolve().as_posix().rstrip("/")
    raw_path = Path(filename)
    try:
        resolved = raw_path.resolve().as_posix()
    except OSError:
        resolved = raw

    for candidate in (resolved, raw):
        if candidate.startswith(root_posix + "/"):
            return candidate[len(root_posix) + 1 :]
        if "/crates/" in candidate:
            suffix = "crates/" + candidate.split("/crates/", 1)[1]
            if (repo_root / suffix).is_file():
                return suffix
    return None


def _matches_any(rel_path: str, patterns: list[str]) -> bool:
    for pat in patterns:
        if fnmatch.fnmatchcase(rel_path, pat):
            return True
    return False


def is_test_source_path(rel_path: str) -> bool:
    """Return True if a repo-relative path points to a test or fixture file."""
    parts = rel_path.split("/")
    name = parts[-1]
    if "/tests/" in rel_path or parts[0] == "tests" or "tests" in parts[:-1]:
        return True
    if name in ("tests.rs", "fixture.rs") or name.endswith(("_tests.rs", "_test.rs")):
        return True
    return False


def match_documented_exclusion(
    rel_path: str,
    documented_exclusions: list[dict[str, str]] | None,
) -> dict[str, str] | None:
    """Return the first matching documented exclusion entry, or None."""
    if not documented_exclusions:
        return None
    for item in documented_exclusions:
        pattern = str(item.get("path", "")).strip()
        if not pattern:
            continue
        if rel_path == pattern or fnmatch.fnmatchcase(rel_path, pattern):
            return {"path": rel_path, "pattern": pattern, "reason": str(item.get("reason", ""))}
    return None


def is_scoped_production_source(
    rel_path: str | None,
    *,
    crates: list[str],
    include_globs: list[str] | None = None,
    exclude_globs: list[str] | None = None,
    documented_exclusions: list[dict[str, str]] | None = None,
) -> bool:
    """Return True iff `rel_path` is a scoped production Rust source file (never tests/stdlib)."""
    if not rel_path or not rel_path.endswith(".rs"):
        return False
    if not rel_path.startswith("crates/"):
        return False
    parts = rel_path.split("/")
    if len(parts) < 4 or parts[2] != "src":
        return False
    crate_name = parts[1]
    if crate_name not in crates:
        return False
    if is_test_source_path(rel_path):
        return False
    if include_globs and not _matches_any(rel_path, include_globs):
        return False
    if exclude_globs and _matches_any(rel_path, exclude_globs):
        return False
    if match_documented_exclusion(rel_path, documented_exclusions) is not None:
        return False
    return True


def _parse_counter_pair(
    group_obj: Any,
    *,
    group_name: str,
    rel_path: str,
) -> tuple[int, int]:
    """Validate and return `(covered, count)` for a coverage summary group."""
    if group_obj is None:
        return 0, 0
    if not isinstance(group_obj, dict):
        raise ValueError(f"Invalid {group_name} summary for {rel_path}: expected object.")
    raw_cnt = group_obj.get("count", 0)
    raw_cov = group_obj.get("covered", 0)
    if isinstance(raw_cnt, bool) or not isinstance(raw_cnt, int):
        raise ValueError(
            f"Invalid {group_name}.count for {rel_path}: expected int, got {raw_cnt!r}"
        )
    if isinstance(raw_cov, bool) or not isinstance(raw_cov, int):
        raise ValueError(
            f"Invalid {group_name}.covered for {rel_path}: expected int, got {raw_cov!r}"
        )
    if raw_cnt < 0 or raw_cov < 0 or raw_cov > raw_cnt:
        raise ValueError(
            f"Inconsistent {group_name} counters for {rel_path}: "
            f"covered={raw_cov}, count={raw_cnt} (expected 0 <= covered <= count)"
        )
    return raw_cov, raw_cnt


def aggregate_llvm_cov_export(
    export_payload: dict[str, Any],
    *,
    repo_root: Path,
    crates: list[str],
    include_globs: list[str] | None = None,
    exclude_globs: list[str] | None = None,
    documented_exclusions: list[dict[str, str]] | None = None,
) -> dict[str, Any]:
    """Filter an `llvm-cov export` JSON payload to strictly production-only Rust code."""
    if not isinstance(export_payload, dict):
        raise ValueError("Invalid llvm-cov export JSON: root must be a JSON object.")
    data_list = export_payload.get("data")
    if not isinstance(data_list, list) or not data_list:
        raise ValueError("Invalid llvm-cov export JSON: missing non-empty `data` array.")
    files: list[Any] = []
    for idx, section in enumerate(data_list):
        if not isinstance(section, dict) or not isinstance(section.get("files"), list):
            raise ValueError(
                f"Invalid llvm-cov export JSON: missing `data[{idx}].files` array."
            )
        files.extend(section["files"])

    totals = {
        "regions": {"count": 0, "covered": 0, "notcovered": 0},
        "branches": {"count": 0, "covered": 0, "notcovered": 0},
        "lines": {"count": 0, "covered": 0},
    }
    per_crate: dict[str, dict[str, Any]] = {
        c: {
            "files": 0,
            "regions_covered": 0,
            "regions_total": 0,
            "branches_covered": 0,
            "branches_total": 0,
            "lines_covered": 0,
            "lines_total": 0,
        }
        for c in crates
    }
    per_file: list[dict[str, Any]] = []
    seen_excluded: set[str] = set()
    # Map rel -> (crate_name, (r_cov, r_cnt, b_cov, b_cnt, l_cov, l_cnt), trimmed_inline, excluded_line_count)
    merged_files: dict[str, tuple[str, tuple[int, int, int, int, int, int], bool, int]] = {}
    excluded_test_files = 0
    excluded_documented: list[dict[str, str]] = []
    excluded_by_glob: list[str] = []
    inline_test_files_trimmed = 0

    for entry in files:
        if not isinstance(entry, dict):
            raise ValueError("Invalid llvm-cov export JSON: file entry must be an object.")
        fn = entry.get("filename", "")
        rel = _normalize_rel_path(fn, repo_root)
        if not rel or not rel.endswith(".rs") or not rel.startswith("crates/"):
            continue
        parts = rel.split("/")
        if len(parts) < 4:
            continue
        crate_name = parts[1]
        if crate_name not in crates:
            continue
        if parts[2] != "src" or is_test_source_path(rel):
            excluded_test_files += 1
            continue

        if include_globs and not _matches_any(rel, include_globs):
            continue

        if rel in seen_excluded:
            continue

        doc_match = match_documented_exclusion(rel, documented_exclusions)
        if doc_match is not None:
            seen_excluded.add(rel)
            excluded_documented.append(doc_match)
            continue

        if exclude_globs and _matches_any(rel, exclude_globs):
            seen_excluded.add(rel)
            excluded_by_glob.append(rel)
            continue

        src_file = repo_root / rel
        excluded_lines: set[int] = set()
        if src_file.is_file():
            try:
                excluded_lines = compute_inline_test_lines(
                    src_file.read_text(encoding="utf-8", errors="replace")
                )
            except OSError:
                excluded_lines = set()

        summary_raw = entry.get("summary")
        if summary_raw is not None and not isinstance(summary_raw, dict):
            raise ValueError(f"Invalid summary for {rel}: expected object.")
        summary = summary_raw or {}

        segments = entry.get("segments")
        if isinstance(segments, list) and segments:
            r_cov, r_cnt, l_cov, l_cnt = count_production_segments(segments, excluded_lines)
            trimmed_inline = bool(excluded_lines)
        else:
            r_cov, r_cnt = _parse_counter_pair(
                summary.get("regions"), group_name="regions", rel_path=rel
            )
            l_cov, l_cnt = _parse_counter_pair(
                summary.get("lines"), group_name="lines", rel_path=rel
            )
            trimmed_inline = False

        # Branch metrics must strictly come from real branch instrumentation counters,
        # never copied from MIR region totals.
        b_cov, b_cnt = _parse_counter_pair(
            summary.get("branches"), group_name="branches", rel_path=rel
        )

        metrics_key = (r_cov, r_cnt, b_cov, b_cnt, l_cov, l_cnt)
        if rel in merged_files:
            prev_crate, prev_m, prev_trim, prev_excl = merged_files[rel]
            if prev_m == metrics_key:
                continue
            # Multiple test binaries passed via --object can emit distinct coverage
            # counts for the same shared library source file. Merge order-independently
            # (commutative/associative) without inflating denominators.
            if prev_m[1] == r_cnt and prev_m[3] == b_cnt and prev_m[5] == l_cnt:
                combined_m = (
                    max(prev_m[0], r_cov),
                    r_cnt,
                    max(prev_m[2], b_cov),
                    b_cnt,
                    max(prev_m[4], l_cov),
                    l_cnt,
                )
            else:
                combined_m = max(
                    prev_m,
                    metrics_key,
                    key=lambda m: (m[1], m[5], m[3], m[0], m[4], m[2]),
                )
            merged_files[rel] = (
                prev_crate,
                combined_m,
                prev_trim or trimmed_inline,
                max(prev_excl, len(excluded_lines)),
            )
            continue
        merged_files[rel] = (crate_name, metrics_key, trimmed_inline, len(excluded_lines))

    for rel, (crate_name, metrics_key, trimmed_inline, excl_count) in merged_files.items():
        r_cov, r_cnt, b_cov, b_cnt, l_cov, l_cnt = metrics_key
        if trimmed_inline:
            inline_test_files_trimmed += 1

        r_miss = r_cnt - r_cov
        b_miss = b_cnt - b_cov

        totals["regions"]["count"] += r_cnt
        totals["regions"]["covered"] += r_cov
        totals["regions"]["notcovered"] += r_miss
        totals["branches"]["count"] += b_cnt
        totals["branches"]["covered"] += b_cov
        totals["branches"]["notcovered"] += b_miss
        totals["lines"]["count"] += l_cnt
        totals["lines"]["covered"] += l_cov

        c_row = per_crate[crate_name]
        c_row["files"] += 1
        c_row["regions_covered"] += r_cov
        c_row["regions_total"] += r_cnt
        c_row["branches_covered"] += b_cov
        c_row["branches_total"] += b_cnt
        c_row["lines_covered"] += l_cov
        c_row["lines_total"] += l_cnt

        r_pct = round((100.0 * r_cov / r_cnt), 2) if r_cnt > 0 else None
        b_pct = round((100.0 * b_cov / b_cnt), 2) if b_cnt > 0 else None
        l_pct = round((100.0 * l_cov / l_cnt), 2) if l_cnt > 0 else None

        per_file.append(
            {
                "path": rel,
                "regions_covered": r_cov,
                "regions_total": r_cnt,
                "regions_missed": r_miss,
                "region_pct": r_pct,
                "branches_covered": b_cov,
                "branches_total": b_cnt,
                "branches_missed": b_miss,
                "branch_pct": b_pct,
                "lines_covered": l_cov,
                "lines_total": l_cnt,
                "line_pct": l_pct,
                "measured": r_cnt > 0 or l_cnt > 0 or b_cnt > 0,
                "inline_test_lines_excluded": excl_count,
            }
        )

    def _pct(cov: int, tot: int) -> float:
        return round((100.0 * cov / tot), 2) if tot > 0 else 0.0

    for c_row in per_crate.values():
        c_row["region_pct"] = _pct(c_row["regions_covered"], c_row["regions_total"])
        c_row["branch_pct"] = _pct(c_row["branches_covered"], c_row["branches_total"])
        c_row["line_pct"] = _pct(c_row["lines_covered"], c_row["lines_total"])

    region_pct = _pct(totals["regions"]["covered"], totals["regions"]["count"])
    line_pct = _pct(totals["lines"]["covered"], totals["lines"]["count"])
    b_total = totals["branches"]["count"]
    branch_pct: float | None = (
        round((100.0 * totals["branches"]["covered"] / b_total), 2) if b_total > 0 else None
    )

    per_file.sort(key=lambda item: (-item["regions_missed"], item["path"]))

    return {
        "metric_basis": "llvm-mir-regions-prod-only",
        "branch_measurement_available": b_total > 0,
        "inline_cfg_test_excluded": True,
        "files_counted": len(per_file),
        "branch_coverage_pct": branch_pct,
        "region_coverage_pct": region_pct,
        "line_coverage_pct": line_pct,
        "totals": totals,
        "per_crate": per_crate,
        "files": per_file,
        "inline_test_files_trimmed": inline_test_files_trimmed,
        "excluded_test_files_count": excluded_test_files,
        "excluded_documented": sorted(excluded_documented, key=lambda x: x["path"]),
        "excluded_by_glob": sorted(excluded_by_glob),
    }


def _validate_pct_value(label: str, value: Any, *, allow_none: bool) -> tuple[float | None, str | None]:
    if value is None:
        if allow_none:
            return None, None
        return None, f"{label} coverage unavailable (None)."
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None, f"{label} coverage percentage must be numeric, got {value!r}."
    fval = float(value)
    if not math.isfinite(fval) or fval < 0.0 or fval > 100.0:
        return None, f"{label} coverage percentage is non-finite or out of bounds: {value!r}."
    return fval, None


def _exact_meets_floor(covered: int, total: int, floor: float) -> bool:
    if total <= 0:
        return False
    return Fraction(covered * 100, total) >= Fraction(str(float(floor)))


def _extract_ratchet_counts(container: dict[str, Any], cov_key: str, tot_key: str, label: str) -> tuple[int, int, str | None]:
    raw_cov = container.get(cov_key)
    raw_tot = container.get(tot_key)
    if isinstance(raw_cov, bool) or not isinstance(raw_cov, int) or isinstance(raw_tot, bool) or not isinstance(raw_tot, int):
        return 0, 0, f"{label} counters must be integers (covered={raw_cov!r}, total={raw_tot!r})."
    if raw_tot < 0 or raw_cov < 0 or raw_cov > raw_tot:
        return 0, 0, f"{label} counters out of bounds (covered={raw_cov}, total={raw_tot})."
    return raw_cov, raw_tot, None


def evaluate_ratchet(
    aggregated: dict[str, Any],
    *,
    min_branch_pct: float = 0.0,
    min_line_pct: float = 0.0,
    min_region_pct: float | None = None,
    per_crate_min_branch_pct: dict[str, float] | None = None,
    per_crate_min_region_pct: dict[str, float] | None = None,
) -> tuple[bool, list[str]]:
    """Evaluate fail-closed ratchet thresholds on aggregated prod-only coverage results."""
    errors: list[str] = []

    for label, thr in (
        ("min_branch_pct", min_branch_pct),
        ("min_line_pct", min_line_pct),
        *([] if min_region_pct is None else [("min_region_pct", min_region_pct)]),
    ):
        _, err = _validate_pct_value(label, thr, allow_none=False)
        if err:
            errors.append(err)

    files_counted = aggregated.get("files_counted", 0)
    if isinstance(files_counted, bool) or not isinstance(files_counted, int) or files_counted < 1:
        errors.append("Zero production Rust source files measured (invalid scope or empty build).")

    totals = aggregated.get("totals")
    if not isinstance(totals, dict):
        errors.append("Missing `totals` object in coverage report.")
        return False, errors

    regions_obj = totals.get("regions")
    r_cov, r_total = 0, 0
    if isinstance(regions_obj, dict):
        r_cov, r_total, r_err = _extract_ratchet_counts(regions_obj, "covered", "count", "regions")
        if r_err:
            errors.append(r_err)
    if r_total < 1:
        errors.append(
            "Zero LLVM region instrumentation points found (ensure `-C instrument-coverage` is active)."
        )

    # Check MIR regions if a region threshold is specified.
    if min_region_pct is not None:
        reg_pct, reg_err = _validate_pct_value(
            "Backend prod-only region", aggregated.get("region_coverage_pct"), allow_none=False
        )
        if reg_err:
            errors.append(reg_err)
        elif r_total >= 1 and not _exact_meets_floor(r_cov, r_total, min_region_pct):
            errors.append(
                f"Backend prod-only region coverage {reg_pct:.2f}% ({r_cov}/{r_total}) < ratchet threshold {min_region_pct:.2f}%"
            )

    # Check real LLVM branches (never aliased to regions).
    branches_obj = totals.get("branches")
    b_cov, b_total = 0, 0
    if isinstance(branches_obj, dict):
        b_cov, b_total, b_err = _extract_ratchet_counts(branches_obj, "covered", "count", "branches")
        if b_err:
            errors.append(b_err)
    branch_pct, branch_pct_err = _validate_pct_value(
        "Backend prod-only branch",
        aggregated.get("branch_coverage_pct"),
        allow_none=(min_branch_pct <= 0.0),
    )
    if branch_pct_err:
        errors.append(branch_pct_err)
    elif min_branch_pct > 0.0:
        if b_total < 1:
            errors.append(
                f"Real LLVM branch instrumentation unavailable (0 branches); cannot satisfy threshold {min_branch_pct:.2f}%."
            )
        elif not _exact_meets_floor(b_cov, b_total, min_branch_pct):
            errors.append(
                f"Backend prod-only branch coverage {branch_pct:.2f}% ({b_cov}/{b_total}) < ratchet threshold {min_branch_pct:.2f}%"
            )

    # Check lines using exact integer ratio (avoiding rounding up to 100%).
    lines_obj = totals.get("lines")
    line_pct, line_pct_err = _validate_pct_value(
        "Backend prod-only line", aggregated.get("line_coverage_pct"), allow_none=False
    )
    if line_pct_err:
        errors.append(line_pct_err)
    elif isinstance(lines_obj, dict):
        l_cov, l_total, l_err = _extract_ratchet_counts(lines_obj, "covered", "count", "lines")
        if l_err:
            errors.append(l_err)
        elif l_total < 1:
            if min_line_pct > 0.0:
                errors.append(
                    f"Zero LLVM line instrumentation points found; cannot satisfy threshold {min_line_pct:.2f}%."
                )
        elif not _exact_meets_floor(l_cov, l_total, min_line_pct):
            errors.append(
                f"Backend prod-only line coverage {line_pct:.2f}% ({l_cov}/{l_total}) < ratchet threshold {min_line_pct:.2f}%"
            )
    elif line_pct is not None and line_pct < min_line_pct:
        errors.append(
            f"Backend prod-only line coverage {line_pct:.2f}% < ratchet threshold {min_line_pct:.2f}%"
        )

    if per_crate_min_branch_pct:
        per_crate = aggregated.get("per_crate", {})
        for crate, floor in sorted(per_crate_min_branch_pct.items()):
            _, ferr = _validate_pct_value(f"Crate `{crate}` branch floor", floor, allow_none=False)
            if ferr:
                errors.append(ferr)
                continue
            row = per_crate.get(crate)
            if not isinstance(row, dict) or row.get("files", 0) == 0:
                errors.append(f"Crate `{crate}` missing from coverage report (floor {floor:.2f}%).")
                continue
            cpct, cerr = _validate_pct_value(
                f"Crate `{crate}` branch", row.get("branch_pct"), allow_none=(floor <= 0.0)
            )
            if cerr:
                errors.append(cerr)
                continue
            cb_cov, cb_tot, cb_err = _extract_ratchet_counts(
                row, "branches_covered", "branches_total", f"Crate `{crate}` branches"
            )
            if cb_err:
                errors.append(cb_err)
                continue
            if floor > 0.0:
                if cb_tot < 1:
                    errors.append(
                        f"Crate `{crate}` has no branch instrumentation points (floor {floor:.2f}%)."
                    )
                elif not _exact_meets_floor(cb_cov, cb_tot, floor):
                    errors.append(
                        f"Crate `{crate}` prod-only branch coverage {cpct:.2f}% ({cb_cov}/{cb_tot}) < floor {floor:.2f}%"
                    )

    if per_crate_min_region_pct:
        per_crate = aggregated.get("per_crate", {})
        for crate, floor in sorted(per_crate_min_region_pct.items()):
            _, ferr = _validate_pct_value(f"Crate `{crate}` region floor", floor, allow_none=False)
            if ferr:
                errors.append(ferr)
                continue
            row = per_crate.get(crate)
            if not isinstance(row, dict) or row.get("files", 0) == 0:
                errors.append(f"Crate `{crate}` missing from coverage report (floor {floor:.2f}%).")
                continue
            cpct, cerr = _validate_pct_value(
                f"Crate `{crate}` region", row.get("region_pct"), allow_none=(floor <= 0.0)
            )
            if cerr:
                errors.append(cerr)
                continue
            cr_cov, cr_tot, cr_err = _extract_ratchet_counts(
                row, "regions_covered", "regions_total", f"Crate `{crate}` regions"
            )
            if cr_err:
                errors.append(cr_err)
                continue
            if floor > 0.0:
                if cr_tot < 1:
                    errors.append(
                        f"Crate `{crate}` has no region instrumentation points (floor {floor:.2f}%)."
                    )
                elif not _exact_meets_floor(cr_cov, cr_tot, floor):
                    errors.append(
                        f"Crate `{crate}` prod-only region coverage {cpct:.2f}% ({cr_cov}/{cr_tot}) < floor {floor:.2f}%"
                    )

    return len(errors) == 0, errors


def _extract_package_name(msg: dict[str, Any]) -> str:
    """Extract Cargo package name across Cargo 1.77+ (`path+file:///.../crate#1.0.0`) and legacy pkgid formats."""
    manifest = str(msg.get("manifest_path", "")).replace("\\", "/")
    if "/crates/" in manifest and manifest.endswith("/Cargo.toml"):
        return manifest.split("/crates/", 1)[1].split("/", 1)[0]
    pkg_id = str(msg.get("package_id", ""))
    m = re.search(r"#([A-Za-z0-9_-]+)@", pkg_id)
    if m:
        return m.group(1)
    m = re.search(r"/([A-Za-z0-9_-]+)#", pkg_id)
    if m:
        return m.group(1)
    return pkg_id.split(" ", 1)[0]


def discover_test_binaries(build_json_lines: list[str], *, allowed_packages: set[str]) -> list[str]:
    """Extract compiled test executables from `cargo test --no-run --message-format=json`."""
    bins: list[str] = []
    seen: set[str] = set()
    for line in build_json_lines:
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            continue
        if msg.get("reason") != "compiler-artifact":
            continue
        exe = msg.get("executable")
        if not exe or not msg.get("profile", {}).get("test"):
            continue
        pkg_name = _extract_package_name(msg)
        if allowed_packages and pkg_name not in allowed_packages:
            continue
        if exe not in seen:
            seen.add(exe)
            bins.append(exe)
    return bins


def run_coverage_measurement(
    *,
    repo_root: Path,
    crates: list[str],
    include_globs: list[str] | None,
    exclude_globs: list[str] | None,
    documented_exclusions: list[dict[str, str]] | None,
    skip_filters: list[str],
    cargo_wrapper: list[str],
    locked: bool,
    test_threads: int,
    parallel_bins: int = 4,
    extra_cargo_args: list[str] | None = None,
    save_export: Path | None = None,
    reuse_export: Path | None = None,
) -> dict[str, Any]:
    """Compile scoped crates with stable `-C instrument-coverage`, run tests, and export JSON."""
    t0 = time.monotonic()

    if reuse_export is not None:
        export_payload = json.loads(reuse_export.read_text(encoding="utf-8"))
        executed_bins = 0
    else:
        llvm_bin = resolve_llvm_tools_bin()

        env = os.environ.copy()
        env.pop("UNLEASH_LIVE_TESTS", None)
        # Never rely on unstable RUSTC_BOOTSTRAP or -Z flags.
        env.pop("RUSTC_BOOTSTRAP", None)
        existing_flags = env.get("RUSTFLAGS", "").strip()
        cov_flag = "-C instrument-coverage"
        if cov_flag not in existing_flags:
            env["RUSTFLAGS"] = f"{existing_flags} {cov_flag}".strip() if existing_flags else cov_flag
        env.setdefault("CARGO_INCREMENTAL", "0")
        env.setdefault("CARGO_PROFILE_DEV_DEBUG", "0")
        env.setdefault("CARGO_PROFILE_TEST_DEBUG", "0")

        build_cmd: list[str] = [*cargo_wrapper, "cargo", "test", "--no-run", "--message-format=json"]
        if locked:
            build_cmd.append("--locked")
        for crate in crates:
            build_cmd.extend(["-p", crate])
        if extra_cargo_args:
            build_cmd.extend(extra_cargo_args)

        build_proc = subprocess.run(
            build_cmd,
            cwd=repo_root,
            env=env,
            capture_output=True,
            text=True,
        )
        if build_proc.returncode != 0:
            sys.stderr.write(build_proc.stderr)
            raise RuntimeError(
                f"Instrumented cargo build failed with exit code {build_proc.returncode}."
            )

        test_bins = discover_test_binaries(
            build_proc.stdout.splitlines(), allowed_packages=set(crates)
        )
        if not test_bins:
            raise RuntimeError(f"No compiled test binaries found for crates: {crates}")

        with tempfile.TemporaryDirectory(prefix="unleash-llvm-cov-") as tmp_dir:
            tmp_path = Path(tmp_dir)

            def _run_one(item: tuple[int, str]) -> str:
                idx, bin_path = item
                run_env = env.copy()
                run_env["LLVM_PROFILE_FILE"] = str(tmp_path / f"cov-{idx:04d}-%p-%m.profraw")
                cmd = [bin_path, "--quiet", f"--test-threads={test_threads}"]
                for sk in skip_filters:
                    cmd.extend(["--skip", sk])
                res = subprocess.run(
                    cmd, cwd=repo_root, env=run_env, capture_output=True, text=True
                )
                if res.returncode != 0:
                    raise RuntimeError(
                        f"Test binary failed (rc={res.returncode}): {bin_path}\n"
                        f"{res.stdout}\n{res.stderr}"
                    )
                return bin_path

            workers = max(1, min(parallel_bins, len(test_bins)))
            executed_bins = 0
            with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
                futs = [pool.submit(_run_one, (i, b)) for i, b in enumerate(test_bins)]
                for fut in concurrent.futures.as_completed(futs):
                    fut.result()
                    executed_bins += 1

            profraws = sorted(str(p) for p in tmp_path.glob("*.profraw"))
            if not profraws:
                raise RuntimeError("No .profraw files produced during test execution.")
            profdata = tmp_path / "merged.profdata"
            subprocess.run(
                [
                    str(llvm_bin / "llvm-profdata"),
                    "merge",
                    "-sparse",
                    *profraws,
                    "-o",
                    str(profdata),
                ],
                check=True,
                capture_output=True,
                text=True,
            )

            export_cmd = [
                str(llvm_bin / "llvm-cov"),
                "export",
                "--skip-functions",
                "--skip-expansions",
                r"--ignore-filename-regex=(/\.cargo/|/rustc/|/rustup/|/target/)",
                f"--instr-profile={profdata}",
                test_bins[0],
            ]
            for extra in test_bins[1:]:
                export_cmd.extend(["--object", extra])

            export_proc = subprocess.run(export_cmd, check=True, capture_output=True, text=True)
            if save_export is not None:
                save_export.parent.mkdir(parents=True, exist_ok=True)
                save_export.write_text(export_proc.stdout, encoding="utf-8")
            export_payload = json.loads(export_proc.stdout)

    aggregated = aggregate_llvm_cov_export(
        export_payload,
        repo_root=repo_root,
        crates=crates,
        include_globs=include_globs,
        exclude_globs=exclude_globs,
        documented_exclusions=documented_exclusions,
    )
    aggregated["duration_seconds"] = round(time.monotonic() - t0, 2)
    aggregated["test_binaries_executed"] = executed_bins
    return aggregated


def load_config(config_path: Path) -> dict[str, Any]:
    raw = json.loads(config_path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"Coverage config must be a JSON object: {config_path}")
    return raw


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run stable-Rust LLVM prod-only coverage & blocking ratchet on scoped Unleash crates."
    )
    parser.add_argument(
        "--config",
        type=Path,
        default=Path("tools/ci/cve-shield-coverage-config.json"),
        help="Path to coverage scope and ratchet config JSON.",
    )
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=Path("."),
        help="Repository root directory.",
    )
    parser.add_argument(
        "--enforce-ratchet",
        action="store_true",
        help="Exit non-zero if measured coverage falls below configured thresholds.",
    )
    parser.add_argument(
        "--cargo-wrapper",
        default="",
        help="Optional wrapper command prefix for cargo (e.g. with-cargo-slot.sh).",
    )
    parser.add_argument(
        "--json-out",
        type=Path,
        default=None,
        help="Optional path to write full JSON summary.",
    )
    parser.add_argument(
        "--save-export",
        type=Path,
        default=None,
        help="Optional path to save raw llvm-cov export JSON.",
    )
    parser.add_argument(
        "--reuse-export",
        type=Path,
        default=None,
        help="Optional path to an existing llvm-cov export JSON (skips cargo build/test).",
    )
    parser.add_argument(
        "--crates",
        default="",
        help="Optional comma-separated crate list overriding config `crates`.",
    )
    parser.add_argument(
        "--top-missed",
        type=int,
        default=30,
        help="Print top N files by missed regions (default: 30).",
    )
    parser.add_argument(
        "--no-locked",
        action="store_true",
        help="Omit `--locked` when invoking cargo.",
    )
    parser.add_argument(
        "--test-threads",
        type=int,
        default=4,
        help="Threads per test binary (default: 4).",
    )
    parser.add_argument(
        "--parallel-bins",
        type=int,
        default=4,
        help="Concurrent test binaries to execute (default: 4).",
    )
    args = parser.parse_args(argv)

    repo_root = args.repo_root.resolve()
    cfg_path = args.config if args.config.is_absolute() else (repo_root / args.config)
    cfg = load_config(cfg_path)

    if args.crates.strip():
        crates = [c.strip() for c in args.crates.split(",") if c.strip()]
    else:
        crates = list(cfg.get("crates", []))
    if not crates:
        print("[FAIL] Config defines no crates.", file=sys.stderr)
        return 2

    include_globs = list(cfg.get("include_globs", [])) or None
    exclude_globs = list(cfg.get("exclude_globs", [])) or None
    documented_exclusions = list(cfg.get("documented_exclusions", [])) or None
    skip_filters = list(
        cfg.get("skip_test_filters", ["live_", "local_ollama_e2e_", "t_f002_mysql_"])
    )
    wrapper = [args.cargo_wrapper] if args.cargo_wrapper.strip() else []

    aggregated = run_coverage_measurement(
        repo_root=repo_root,
        crates=crates,
        include_globs=include_globs,
        exclude_globs=exclude_globs,
        documented_exclusions=documented_exclusions,
        skip_filters=skip_filters,
        cargo_wrapper=wrapper,
        locked=not args.no_locked,
        test_threads=args.test_threads,
        parallel_bins=args.parallel_bins,
        save_export=args.save_export,
        reuse_export=args.reuse_export,
    )

    min_region_raw = cfg.get("ratchet_backend_region_pct")
    min_region = float(min_region_raw) if min_region_raw is not None else None
    min_branch = float(cfg.get("ratchet_backend_branch_pct", 0.0 if min_region is not None else 80.0))
    min_line = float(cfg.get("ratchet_backend_line_pct", 80.0))
    per_crate_floors = {
        str(k): float(v) for k, v in dict(cfg.get("per_crate_min_branch_pct", {})).items()
    }
    per_crate_region_floors = {
        str(k): float(v) for k, v in dict(cfg.get("per_crate_min_region_pct", {})).items()
    }

    ok, errors = evaluate_ratchet(
        aggregated,
        min_branch_pct=min_branch,
        min_line_pct=min_line,
        min_region_pct=min_region,
        per_crate_min_branch_pct=per_crate_floors or None,
        per_crate_min_region_pct=per_crate_region_floors or None,
    )
    aggregated["ratchet"] = {
        "enforced": bool(args.enforce_ratchet),
        "min_region_pct": min_region,
        "min_branch_pct": min_branch,
        "min_line_pct": min_line,
        "passed": ok,
        "errors": errors,
    }

    if args.json_out is not None:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(
            json.dumps(aggregated, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )

    print("=== OVPT Unleash Rust LLVM Prod-Only Coverage Summary (MIR Regions & Lines) ===")
    for cname in crates:
        row = aggregated["per_crate"][cname]
        print(
            f"  {cname:24s} files={row['files']:3d}  "
            f"regions={row['regions_covered']:6d}/{row['regions_total']:6d} ({row['region_pct']:6.2f}%)  "
            f"lines={row['lines_covered']:6d}/{row['lines_total']:6d} ({row['line_pct']:6.2f}%)"
        )
    tr = aggregated["totals"]["regions"]
    tl = aggregated["totals"]["lines"]
    tb = aggregated["totals"]["branches"]
    branch_summary = (
        f"{tb['covered']}/{tb['count']} ({aggregated['branch_coverage_pct']:.2f}%)"
        if aggregated["branch_coverage_pct"] is not None
        else "n/a"
    )
    print(
        f"TOTAL ({aggregated['files_counted']} prod files, "
        f"{aggregated['inline_test_files_trimmed']} inline #[cfg(test)] trimmed, "
        f"{len(aggregated['excluded_documented'])} documented exclusions, "
        f"{aggregated['duration_seconds']}s): "
        f"regions={tr['covered']}/{tr['count']} ({aggregated['region_coverage_pct']:.2f}%) | "
        f"branches={branch_summary} | "
        f"lines={tl['covered']}/{tl['count']} ({aggregated['line_coverage_pct']:.2f}%)"
    )

    if args.top_missed > 0:
        print(f"\nTop {args.top_missed} files by missed prod regions:")
        for item in aggregated["files"][: args.top_missed]:
            if item["regions_missed"] <= 0:
                break
            print(
                f"  miss={item['regions_missed']:5d}  "
                f"({item['regions_covered']:5d}/{item['regions_total']:5d} = {item['region_pct']:6.2f}%)  "
                f"{item['path']}"
            )

    if args.enforce_ratchet and not ok:
        for err in errors:
            print(f"[RATCHET FAIL] {err}", file=sys.stderr)
        return 1
    if ok:
        region_floor = min_region if min_region is not None else min_branch
        print(
            f"[RATCHET PASS] prod-only regions {aggregated['region_coverage_pct']:.2f}% >= {region_floor:.2f}% "
            f"| lines {aggregated['line_coverage_pct']:.2f}% >= {min_line:.2f}%"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
