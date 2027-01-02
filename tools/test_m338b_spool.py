# SPDX-License-Identifier: Apache-2.0
"""Compile the production byte pager and daemon text conversion with rustc alone."""
from pathlib import Path
import os
import re
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SPOOL = (ROOT / 'crates/unleash-process-host/src/spool.rs').read_text(encoding="utf-8")
SERVICE = (ROOT / 'crates/unleash-daemon/src/terminal_service.rs').read_text(encoding="utf-8")


def extract():
    # Keep production definitions. Only dependencies unrelated to pagination are local.
    definitions = []
    for name in ('LogSegmentMeta', 'LogGap', 'SpoolIndex', 'LogReadSegment', 'LogReadResult'):
        body = re.search('pub struct '+name+r' \{.*?\n\}', SPOOL, re.S).group()
        definitions.append('#[derive(Debug,Clone,Default)]\n' + body)
    pager = re.search(r'fn read_log_page\(.*?\n\}', SPOOL, re.S).group()
    flatten = re.search(r'let text = result\s*\.segments.*?;', SERVICE, re.S).group()
    convert = re.search(r'"text":(String::from_utf8_lossy\(&text\))', SERVICE).group(1)
    return r"""
use std::{fs, path::Path};
type Sha256Digest = [u8;32];
#[derive(Debug)]
enum ProcessHostError { Io, LogCursorExpired { requested_seq:u64, oldest_available_seq:u64 } }
impl From<std::io::Error> for ProcessHostError {
    fn from(_:std::io::Error)->Self { Self::Io }
}
""" + '\n'.join(definitions) + '\n' + pager + """
fn page_text(result:&LogReadResult)->String {
""" + flatten + '\n' + convert + r""".into_owned()
}
fn main(){
    let prefix: usize = std::env::args().nth(1).unwrap().parse().unwrap();
    let source = format!("{}🚀fin", "a".repeat(prefix));
    let bytes = source.as_bytes();
    // Two physical parts, one sealed on disk and the other still in the volatile tail.
    let split = prefix + 2;
    fs::write("page.bin", &bytes[..split]).unwrap();
    let idx = SpoolIndex {
        durable_watermark_offset: split as u64,
        segments:vec![LogSegmentMeta{filename:"page.bin".into(),end_offset:split as u64,
            byte_len:split as u64,..Default::default()}],
        ..Default::default()
    };
    let get=|position| read_log_page(Path::new("."), &idx, &bytes[split..], position, 4096, true).unwrap();
    let a=get(0);
    let b=get(a.segments.last().unwrap().end_offset);
    let raw:Vec<u8>=a.segments.iter().chain(&b.segments).flat_map(|s|s.bytes.iter().copied()).collect();
    assert_eq!(raw,bytes);
    let view=page_text(&a)+&page_text(&b);
    println!("{}", &view[prefix..]);
}
"""


class TerminalSpool(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.root = Path(tmp.name)
        (cls.root / "probe.rs").write_text(extract(), encoding="utf-8")
        subprocess.run([os.environ.get("RUSTC", "rustc"), "--edition=2024", "-A", "dead_code",
                        "probe.rs", "-o", "probe"], cwd=cls.root, check=True, timeout=60)

    def decode(self, size):
        return subprocess.check_output([self.root / "probe", str(size)], cwd=self.root, text=True, timeout=10).strip()

    def test_adjacent_page_boundary(self):
        self.assertEqual(self.decode(4092), "🚀fin")

    def test_B013_split_inside_codepoint(self):
        self.assertEqual(self.decode(4095), "🚀fin")


if __name__ == "__main__":
    unittest.main()
