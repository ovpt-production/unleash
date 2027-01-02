"""Cross-check pure action transitions against the SQLite writer, in memory."""
from __future__ import annotations

import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest


CRATES = Path(__file__).resolve().parents[2]
STORE = CRATES / "unleash-store/src/recovery_ops.rs"
MATRIX = CRATES / "unleash-domain/tests/m338c_rust_matrix.rs"


def between(text: str, start: str, stop: str) -> str:
    pos = text.index(start)
    return text[pos:text.index(stop, pos)]


class Reconcile(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        code = STORE.read_text()
        parser = between(code, "pub(crate) fn parse_action_state(", "pub(crate) fn record_action_dispatch_tx(")
        helper = between(code, "fn reconcile_next_state(", "#[cfg(test)]")
        decision = between(code, "let next_state = reconcile_next_state(", "    let next_rev =")
        cls.update = between(code, "UPDATE actions\n         SET state = ?1,\n             reconciliation_status", '",')
        # Reuse the production ActionState definition and the small type adapters.
        prelude = MATRIX.read_text()
        adapter = between(prelude, "mod ids {", "#[path")
        actual = CRATES / "unleash-domain/src/states/action.rs"
        source = adapter + f'\n#[path="{actual}"] mod action;\n' + """
mod unleash_domain { pub use super::action::{ActionEvent, transition_action}; }
use action::*;
#[derive(Debug)] enum StoreError { InvariantViolation(String) }
""" + parser + "\n" + helper + """
fn main() -> Result<(), StoreError> {
    let args: Vec<_> = std::env::args().collect();
    let cur_state=parse_action_state(&args[1]).unwrap();
    let outcome=match args[2].as_str(){
        "poll" => ReconcileOutcome::StillRunning,
        "empty" => ReconcileOutcome::ConfirmedFailureNoEffect,
        "success" => ReconcileOutcome::ConfirmedSuccess,
        "conflict" => ReconcileOutcome::Conflict,
        "unknown" => ReconcileOutcome::Unknown,
        x => panic!("{x}"),
    };
    let domain=transition_action(cur_state,ActionEvent::ApplyReconciliation(outcome)).unwrap();
""" + decision + """
    println!("{domain} {next_state} {rec_status} {is_terminal_resolved}");
    Ok(())
}
"""
        deps_env = os.environ.get("M338_DEPS")
        if deps_env:
            deps = Path(deps_env)
        elif os.environ.get("CARGO_TARGET_DIR"):
            deps = Path(os.environ["CARGO_TARGET_DIR"]) / "debug/deps"
        else:
            deps = CRATES.parent / "target/debug/deps"
        serde = next(deps.glob("libserde-*.rlib"))
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        src = Path(folder.name) / "cross.rs"
        src.write_text(source)
        cls.binary = src.with_suffix("")
        subprocess.run([os.environ.get("RUSTC", "rustc"), "--edition=2024", "-Adead_code",
                        "-L", f"dependency={deps}", "--extern", f"serde={serde}",
                        str(src), "-o", str(cls.binary)], check=True)

    @classmethod
    def decision(cls, state: str, event: str) -> tuple[str, str, str, str]:
        output = subprocess.check_output([cls.binary, state, event], text=True)
        a,b,c,d=output.strip().split()
        return a,b,c,d

    def chain(self, start: str, *events: str) -> tuple[str, str]:
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.execute("CREATE TABLE actions(action_id TEXT PRIMARY KEY,state TEXT,revision INTEGER, updated_at_ms INTEGER,reconciliation_status TEXT)")
        db.execute("INSERT INTO actions VALUES('sample',?,0,0,'new')", [start])
        domain = start
        for seq, event in enumerate(events,1):
            current, = db.execute("SELECT state FROM actions WHERE action_id='sample'").fetchone()
            expected = self.decision(domain,event)[0]
            _,stored,status,_ = self.decision(current,event)
            db.execute(self.update,(stored,status,seq,1000+seq,'sample'))
            domain = expected
        final,rev = db.execute("SELECT state, revision FROM actions WHERE action_id='sample'").fetchone()
        self.assertEqual(rev,len(events))
        return domain,final

    def test_control_direct_cancel(self):
        self.assertEqual(self.chain("cancel_requested","empty"),("cancelled","cancelled"))

    def test_control_success_after_cancel(self):
        self.assertEqual(self.chain("cancel_requested","poll","success"),("observed_success","observed_success"))

    def test_control_in_flight_without_cancel(self):
        self.assertEqual(self.chain("in_flight","poll","empty"),("observed_failure","observed_failure"))

    def test_running_poll_must_preserve_cancel_intent(self):
        self.assertEqual(self.chain("cancel_requested","poll"),("cancel_requested","cancel_requested"))

    def test_confirmed_no_effect_after_two_polls(self):
        self.assertEqual(self.chain("cancel_requested","poll","poll","empty"),("cancelled","cancelled"))

    def test_all_ordinary_reconciliation_pairs(self):
        mismatches = []
        for state in ("dispatching","in_flight","outcome_unknown","cancel_requested"):
            for event in ("poll","empty","success","conflict","unknown"):
                expected,observed = self.chain(state,event)
                if expected != observed:
                    mismatches.append((state,event,expected,observed))
        self.assertEqual(mismatches,[])


if __name__ == "__main__":
    unittest.main()
