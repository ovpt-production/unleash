"""Rust EventSynchronizer over in-memory typed event batches, no socket."""
from pathlib import Path
import os
import subprocess
import tempfile
import unittest


SOURCE = Path(__file__).resolve().parents[1] / "src/events.rs"


class Events(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        text = SOURCE.read_text()
        start = text.index("    fn reset_cursor_atomically(")
        end = text.index("\n}\n\n#[cfg(test)]", start)
        limit = text[text.index("const MAX_DEDUP_WINDOW:"):text.index(";",text.index("const MAX_DEDUP_WINDOW:"))+1]
        generated = """
use std::collections::{VecDeque, HashSet};
type Uuid=u128;
type StreamId=u128;
mod unleash_domain {
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct Sequence(u64);
    impl Sequence {
        pub const fn new(n:u64)->Self {Self(n)}
        pub const fn as_u64(self)->u64 {self.0}
    }
}
use unleash_domain::Sequence;
#[derive(Debug,Clone,Copy)]
struct EventCursor{stream_id:StreamId, sequence:Sequence}
impl EventCursor{
    fn new(stream_id:StreamId,sequence:Sequence)->Self {Self{stream_id,sequence}}
}
#[derive(Debug)]struct EventEnvelope {stream_id:StreamId,sequence:Sequence,event_id:Uuid}
#[derive(Debug)]enum ClientError{UnexpectedResponse{expected:&'static str,detail:String}}
#[derive(Default)]struct Follower {
    cursor:Option<EventCursor>,seen_order:VecDeque<Uuid>,seen_ids:HashSet<Uuid>
}
""" + limit + """
impl Follower {
""" + text[start:end] + """
}
fn main(){
    let mut f=Follower::default();
    for arg in std::env::args().skip(1) {
        let n=arg.split(',').map(|s|s.parse::<u64>().unwrap()).collect::<Vec<_>>();
        let watermark=EventCursor::new(n[0].into(),Sequence::new(n[1]));
        if n.len()==2 { f.reset_cursor_atomically(watermark);continue }
        let batch=n[2..].chunks_exact(3).map(|p|EventEnvelope{
            stream_id:p[0].into(),sequence:Sequence::new(p[1]),event_id:p[2].into()
        }).collect();
        let reply=f.filter_and_advance(batch,watermark);
        let tag=match reply{
            Ok(rows)=>rows.into_iter().map(|r|r.event_id.to_string()).collect::<Vec<_>>().join(","),
            Err(_)=>"error".to_string()
        };
        println!("{}:{}:{}:{}",tag,f.cursor.unwrap().sequence.as_u64(),f.seen_ids.len(),f.seen_order.len());
    }
}
"""
        d = tempfile.TemporaryDirectory()
        cls.addClassCleanup(d.cleanup)
        src = Path(d.name) / "events.rs"
        cls.exe = src.with_suffix("")
        src.write_text(generated)
        subprocess.run([os.environ.get("RUSTC","rustc"), "--edition=2024", "-Adead_code",
                        str(src), "-o", str(cls.exe)], check=True)

    def follow(self, *batches):
        return subprocess.check_output([self.exe, "1,5", *batches], text=True).splitlines()

    def test_control_atomic_reset_and_replay(self):
        self.assertEqual(self.follow("1,7,1,6,9,1,7,10", "1,7,1,7,10", "2,3", "2,4,2,4,9"),
                         ["9,10:7:2:2", ":7:2:2", "9:4:1:1"])

    def test_control_mismatching_batch_leaves_cursor_unchanged(self):
        self.assertEqual(self.follow("2,7,1,6,9", "1,6,1,6,9"), ["error:5:0:0", "9:6:1:1"])

    def test_control_repeated_ids_are_ignored_and_later_distinct_rows_delivered(self):
        self.assertEqual(self.follow("1,8,1,6,6,1,7,6,1,8,8"), ["6,8:8:2:2"])

    def test_control_window_eviction_once_only(self):
        # Send two batches to avoid command-line size limits.
        first="1,2053,"+",".join(f"1,{n},{n}" for n in range(6,2054))
        second="1,4102,"+",".join(f"1,{n},{n}" for n in range(2054,4103))
        results=self.follow(first,second,"1,4103,1,4103,6")
        self.assertTrue(results[1].endswith(":4102:4096:4096"))
        self.assertEqual(results[2],"6:4103:4096:4096")

    def test_member_from_another_stream_must_not_consume_the_expected_sequence(self):
        replies=self.follow("1,6,2,6,9", "1,6,1,6,10")
        self.assertEqual(replies[-1],"10:6:1:1",replies)

    def test_descending_order_must_not_silently_discard_an_unseen_event(self):
        replies=self.follow("1,7,1,7,7,1,6,6")
        self.assertIn(replies[0],["error:5:0:0", "6,7:7:2:2"])

    def test_uncommitted_future_event_must_not_move_beyond_batch_watermark(self):
        replies=self.follow("1,6,1,100,100","1,7,1,7,7")
        self.assertIn(replies[-1],["7:7:1:1", "7:7:2:2"],replies)


if __name__ == "__main__":
    unittest.main()
