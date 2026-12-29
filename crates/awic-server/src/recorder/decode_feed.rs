//! Feeds the `decode` terminal source's live decoders on the recorder's
//! append path (SPECIFICATION.md §11.2), the same pattern `wait.rs` uses for
//! `rec.wait`: each open decode session registers a [`DecodeListener`]
//! holding its own [`LiveText`] and resume point, driven forward by
//! [`feed_listeners`] right after every append.

use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex as StdMutex;

use tokio::sync::mpsc;

use super::RecordingEntry;
use crate::live_text::LiveText;

/// What a listener sends toward its terminal session
/// (`terminal::decode_source::DecodeConnection` turns this into
/// [`crate::terminal::SourceEvent`]).
pub enum DecodeEvent {
    Data(Vec<u8>),
    /// The recording stopped or errored (SPEC: "the session ends cleanly
    /// when the recording stops").
    Ended(String),
}

/// One open `decode` terminal session's state on the recording's append
/// path: its own decoder instance (so several sessions with different
/// configurations can watch the same recording independently, each at its
/// own pace) plus where it has decoded up to.
pub struct DecodeListener {
    live: StdMutex<LiveText>,
    /// Bytes the session was too slow to take since the last that got through.
    lost: AtomicUsize,
    resume_sample: AtomicU64,
    tx: mpsc::Sender<DecodeEvent>,
}

impl DecodeListener {
    pub fn new(live: LiveText, start_sample: u64, tx: mpsc::Sender<DecodeEvent>) -> Self {
        Self {
            live: StdMutex::new(live),
            lost: AtomicUsize::new(0),
            resume_sample: AtomicU64::new(start_sample),
            tx,
        }
    }

    /// Queues text for the session; what does not fit is counted and said.
    fn send(&self, mut bytes: Vec<u8>) {
        if bytes.is_empty() {
            return;
        }
        let len = bytes.len();
        let lost = self.lost.load(Ordering::SeqCst);
        if lost > 0 {
            let mut marked = format!("[... {lost} bytes dropped ...]").into_bytes();
            marked.append(&mut bytes);
            bytes = marked;
        }
        match self.tx.try_send(DecodeEvent::Data(bytes)) {
            Ok(()) => self.lost.store(0, Ordering::SeqCst),
            Err(_) => self.lost.store(lost + len, Ordering::SeqCst),
        }
    }
}

/// Feeds every registered listener with whatever is newly appended, called
/// right after `wait::feed_waiters` on the same append (`ingest.rs`). A
/// listener whose channel has closed (its `decode` session's last subscriber
/// left, per `terminal::SessionManager`) is dropped here rather than kept
/// decoding into nowhere.
pub fn feed_listeners(entry: &RecordingEntry) {
    let rec = entry.read_rec();
    let head = rec.head_sample();
    let mut listeners = entry.decode_listeners.lock().unwrap();
    listeners.retain(|l| {
        if l.tx.is_closed() {
            return false;
        }
        let resume = l.resume_sample.load(Ordering::SeqCst);
        if resume >= head {
            return true;
        }
        let Ok(runs) = rec.runs(resume, head) else {
            return true; // shouldn't happen: resume/head stay in range.
        };
        if runs.is_empty() {
            l.resume_sample.store(head, Ordering::SeqCst);
            return true;
        }
        let known_until = runs.last().map(|r| r.start + r.len).unwrap_or(head);
        let input: Vec<awic_decode::Transition> = runs
            .iter()
            .map(|r| awic_decode::Transition {
                sample_index: r.start,
                value: r.value,
            })
            .collect();
        let bytes = l.live.lock().unwrap().feed(&input, known_until.min(head));
        l.resume_sample.store(head, Ordering::SeqCst);
        l.send(bytes);
        true
    });
}

/// Resolves every still-open listener with `reason` (the recording just
/// stopped or errored — SPEC §11.2's "ends cleanly when the recording
/// stops"), mirroring `wait::end_all`.
pub fn end_all(entry: &RecordingEntry, reason: String) {
    let head = entry.read_rec().head_sample();
    let mut listeners = entry.decode_listeners.lock().unwrap();
    for l in listeners.drain(..) {
        l.send(l.live.lock().unwrap().finish(head));
        let _ = l.tx.try_send(DecodeEvent::Ended(reason.clone()));
    }
}
