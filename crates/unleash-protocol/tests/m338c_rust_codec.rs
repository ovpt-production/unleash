// SPDX-License-Identifier: Apache-2.0
//! Transport-only synchronous IPC tests. No daemon or real socket is needed.
#![allow(
    dead_code,
    unreachable_pub,
    clippy::collapsible_if,
    clippy::indexing_slicing,
    clippy::unreadable_literal,
    clippy::unwrap_used
)]

use std::io::{self, ErrorKind, Read, Write};

// Limit the adapter to the three variants and the validation label used by codec.rs.
// The actual parser, writer, and streaming buffer are compiled without changes.
mod errors {
    #[derive(Debug)]
    pub enum ProtocolError {
        FrameTooLarge { length: u32, max: u32 },
        UnexpectedEof,
        Io(std::io::Error),
        Validation(String),
    }
    impl From<std::io::Error> for ProtocolError {
        fn from(e: std::io::Error) -> Self {
            Self::Io(e)
        }
    }
}
#[path = "../src/codec.rs"]
mod codec;
use codec::{FrameBuffer, MAX_FRAME_BYTES, read_frame, write_frame};
use errors::ProtocolError;

fn stream_of(payloads: &[&[u8]]) -> Vec<u8> {
    let mut bytes = Vec::new();
    for payload in payloads {
        write_frame(&mut bytes, payload).unwrap();
    }
    bytes
}

#[test]
fn m338c_split_pipeline_exhausts_ordered_pairs_of_cuts() {
    // The UTF-8 bytes deliberately span different reader calls.
    let packets: [&[u8]; 3] = ["α🙂".as_bytes(), b"", b"{}"];
    let stream = stream_of(&packets);
    assert_eq!(stream.len(), 20);
    assert_eq!(&stream[..4], &[0, 0, 0, 6]);
    let mut count = 0;
    for left in 0..=stream.len() {
        for right in left..=stream.len() {
            let mut queue = FrameBuffer::new();
            let mut output = Vec::new();
            for chunk in [&stream[..left], &stream[left..right], &stream[right..]] {
                queue.push_bytes(chunk);
                while let Some(payload) = queue.next_frame().unwrap() {
                    output.push(payload);
                }
                let retained = queue.len();
                assert!(queue.next_frame().unwrap().is_none());
                assert_eq!(queue.len(), retained);
            }
            assert_eq!(output, packets, "cuts {left}, {right}");
            assert!(queue.is_empty());
            count += 1;
        }
    }
    assert_eq!(count, 231);
}

struct Partial<'a> {
    all: &'a [u8],
    offset: usize,
    fault: Option<(usize, ErrorKind)>,
}
impl Read for Partial<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if let Some((at, kind)) = self.fault {
            if at == self.offset {
                self.fault = None;
                return Err(kind.into());
            }
        }
        let Some(next) = self.all.get(self.offset) else {
            return Ok(0);
        };
        buf[0] = *next;
        self.offset += 1;
        Ok(1)
    }
}

#[test]
fn m338c_all_short_reads_recover_only_from_interrupted() {
    let payload = "Été — 東京".as_bytes();
    let stream = stream_of(&[payload]);
    for offset in 0..stream.len() {
        let mut reader = Partial {
            all: &stream,
            offset: 0,
            fault: Some((offset, ErrorKind::Interrupted)),
        };
        assert_eq!(read_frame(&mut reader).unwrap().as_deref(), Some(payload));
        assert_eq!(reader.offset, stream.len());
        assert_eq!(read_frame(&mut reader).unwrap(), None);
        for kind in [ErrorKind::TimedOut, ErrorKind::ConnectionReset] {
            let mut broken = Partial {
                all: &stream,
                offset: 0,
                fault: Some((offset, kind)),
            };
            assert!(matches!(read_frame(&mut broken),Err(ProtocolError::Io(e)) if e.kind()==kind));
            assert_eq!(broken.offset, offset);
        }
    }
}

#[test]
fn m338c_eof_distinguishes_complete_empty_and_truncated_frames() {
    let stream = stream_of(&[b"", b"draft"]);
    for end in 0..=stream.len() {
        let mut reader = &stream[..end];
        if end == 0 {
            assert_eq!(read_frame(&mut reader).unwrap(), None);
        } else if end < 4 {
            assert!(matches!(
                read_frame(&mut reader),
                Err(ProtocolError::UnexpectedEof)
            ));
        } else {
            assert_eq!(read_frame(&mut reader).unwrap(), Some(Vec::new()));
            if end == 4 {
                assert_eq!(read_frame(&mut reader).unwrap(), None);
            } else if end < stream.len() {
                assert!(matches!(
                    read_frame(&mut reader),
                    Err(ProtocolError::UnexpectedEof)
                ));
            } else {
                assert_eq!(read_frame(&mut reader).unwrap().unwrap(), b"draft");
            }
        }
    }
}

#[derive(Default)]
struct PartialSink {
    data: Vec<u8>,
    fault: Option<(usize, ErrorKind)>,
    flush_error: bool,
    flush_calls: u32,
}
impl Write for PartialSink {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if let Some((at, kind)) = self.fault {
            if at == self.data.len() {
                self.fault = None;
                return Err(kind.into());
            }
        }
        let n = bytes.len().min(1);
        self.data.extend_from_slice(&bytes[..n]);
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.flush_calls += 1;
        if self.flush_error {
            Err(ErrorKind::BrokenPipe.into())
        } else {
            Ok(())
        }
    }
}
#[test]
fn m338c_all_short_writes_and_flush_outcomes() {
    let literal = b"\x00\x00\x00\x05draft";
    for at in 0..literal.len() {
        let mut writer = PartialSink {
            fault: Some((at, ErrorKind::Interrupted)),
            ..Default::default()
        };
        write_frame(&mut writer, b"draft").unwrap();
        assert_eq!(writer.data, literal);
        assert_eq!(writer.flush_calls, 1);
        let mut broken = PartialSink {
            fault: Some((at, ErrorKind::BrokenPipe)),
            ..Default::default()
        };
        assert!(
            matches!(write_frame(&mut broken,b"draft"),Err(ProtocolError::Io(e)) if e.kind()==ErrorKind::BrokenPipe)
        );
        assert_eq!(broken.data, &literal[..at]);
        assert_eq!(broken.flush_calls, 0);
    }
    let mut failed_flush = PartialSink {
        flush_error: true,
        ..Default::default()
    };
    assert!(
        matches!(write_frame(&mut failed_flush,b"draft"),Err(ProtocolError::Io(e)) if e.kind()==ErrorKind::BrokenPipe)
    );
    assert_eq!(failed_flush.data, literal);
    assert_eq!(failed_flush.flush_calls, 1);
}

#[test]
fn m338c_size_boundary_is_shared_by_the_three_interfaces() {
    let payload = vec![b'a'; MAX_FRAME_BYTES];
    let stream = stream_of(&[&payload]);
    let mut input = stream.as_slice();
    assert_eq!(read_frame(&mut input).unwrap().unwrap(), payload);
    let mut q = FrameBuffer::new();
    q.push_bytes(&stream[..stream.len() - 1]);
    assert!(q.next_frame().unwrap().is_none());
    q.push_bytes(&stream[stream.len() - 1..]);
    assert_eq!(q.next_frame().unwrap().unwrap(), payload);
    let longer = vec![b'a'; MAX_FRAME_BYTES + 1];
    let mut buf = Vec::new();
    let size = u32::try_from(longer.len()).unwrap().to_be_bytes();
    q.push_bytes(&size);
    for failure in [
        write_frame(&mut buf, &longer).unwrap_err(),
        read_frame(&mut size.as_slice()).unwrap_err(),
        q.next_frame().unwrap_err(),
    ] {
        assert!(matches!(
            failure,
            ProtocolError::FrameTooLarge {
                length: 8388609,
                max: 8388608
            }
        ));
    }
    assert_eq!(q.len(), 4);
    assert!(buf.is_empty());
}
