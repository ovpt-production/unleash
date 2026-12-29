# SPDX-License-Identifier: Apache-2.0
"""Exercise only the RUN_FAILED counter expression, with local DAG counts already available.

Run with Python 3 and the workspace rustc in RUSTC. No service is started.
The event constructor is a local capture of its arguments.
"""
from pathlib import Path
import os
import subprocess
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[2] / "crates/unleash-aifm-bootstrap/src/runner.rs"


def fragments(source):
    begin = source.index("fn counters_map(")
    counters = source[begin:source.index("\n}", begin) + 2]
    begin = source.index("let fail_event = WorkerEventRequest::new(")
    event = source[begin:source.index(")?;", begin) + 3]
    if source.count("let fail_event = WorkerEventRequest::new(") != 1:
        raise ValueError("the event construction must be unambiguous")
    return counters, event


def module(source):
    counters, event = fragments(source)
    return r"""
use std::collections::BTreeMap;
#[derive(Clone, Copy, Debug, PartialEq)]
enum WorkerEventKind { RunFailed }
struct LocalRun {
    mission_id: u64,
    attempt_id: u64,
    local_run_state: String,
    dag_actions_completed: u64,
    dag_actions_total: u64,
}
struct WorkerEventRequest {
    status: String,
    progress: u8,
    counters: BTreeMap<String, u64>,
}
impl WorkerEventRequest {
    fn new(_:u64, _:u64, _:u64, kind:WorkerEventKind, step:String, status:String,
        progress:u8, _:Option<()>, map:Option<BTreeMap<String,u64>>) -> Result<Self, &'static str> {
        assert_eq!(kind, WorkerEventKind::RunFailed);
        assert_eq!(step, "complete");
        Ok(Self {status,progress,counters:map.ok_or("missing counters")?})
    }
}
""" + counters + r"""
fn observe(status:&str, done:u64, total:u64) -> Result<WorkerEventRequest, &'static str> {
    let claim_start = LocalRun {
        mission_id: 1, attempt_id: 2, local_run_state:status.to_owned(),
        dag_actions_completed:done, dag_actions_total:total,
    };
    let seq=1;
    """ + event + r"""
    Ok(fail_event)
}
"""


MAIN = r"""
fn main() {
    for state in ["failed","cancelled","aborted"] {
        for (done,total) in [(0,1),(1,2),(2,3),(0,0),(1,1)] {
            let item = observe(state,done,total).unwrap();
            assert_eq!(item.status,state);
            assert_eq!(item.progress,100);
            let counts=item.counters;
            println!("{} {} {} {} {} {} {} {}", state,done,total,
                counts["steps_completed"],counts["steps_total"],
                counts["llm_calls"],counts["artifacts_deposited"],counts["tool_calls"]);
        }
    }
}
"""


class LocalRunCounters(unittest.TestCase):
    def test_completed_work_survives_terminal_failure(self):
        src = module(SOURCE.read_text()) + MAIN
        print("Rust fragment from", SOURCE, flush=True)
        with tempfile.TemporaryDirectory() as work:
            exe = Path(work) / "local_event"
            subprocess.run(
                [os.environ.get("RUSTC", "rustc"), "--edition=2024", "-o", str(exe), "-"],
                input=src, text=True, cwd=work, check=True, timeout=60,
            )
            lines = subprocess.check_output([exe], text=True, cwd=work, timeout=15).splitlines()
        self.assertEqual(len(lines), 15)
        for line in lines:
            print(line, flush=True)
            state, *values = line.split()
            done, total, seen, size, models, artifacts, tools = map(int, values)
            with self.subTest(state=state, done=done, total=total):
                self.assertEqual((seen, size), (done, total), "R7 C7 compteurs de fin")
                self.assertEqual((models, artifacts, tools), (0, 0, 0))


if __name__ == "__main__":
    unittest.main(verbosity=2)
