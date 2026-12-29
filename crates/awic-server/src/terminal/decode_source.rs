//! `decode` terminal source (SPECIFICATION.md §11.2): live protocol-decoder
//! output on a recording's channels — "UART bytes as text, I²C and SPI
//! transactions as one line each." Unlike `serial`/`log`, never shared or
//! joined: each `term.open` mints a fresh source id via `mint_fresh_id` and gets
//! its own decoder instance and its own live tail, because two opens can
//! name different decoder configurations even against the same recording.
//!
//! Hooks the recorder's append path the same way `rec.wait` does
//! (`crate::recorder::wait`): [`crate::recorder::decode_feed::DecodeListener`]
//! is registered on the target [`crate::recorder::RecordingEntry`] and fed
//! forward by `ingest.rs` after every append; this module only bridges that
//! feed into a [`SourceConnection`] the session manager can drive.
//!
//! Opened on a recording, a session ends with it. Opened on a device, it
//! outlives them: it waits while nothing is being recorded there and goes on
//! with the next recording, the way a serial session waits for its port.

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use tokio::sync::mpsc;

use awic_proto::{ChannelRole, DecodeOpenSpec, DecoderId, TerminalKind, TerminalSourceInfo};

use crate::live_text::LiveText;
use crate::recorder::decode_feed::{DecodeEvent, DecodeListener};
use crate::recorder::{RecorderManager, RecordingEntry, RecordingKindLocal};

use super::session::{
    Connected, OpenSettings, SourceConnection, SourceEvent, TerminalError, TerminalSourceProvider,
};

/// The fixed picker entry's id (SPEC §11.2: "the Terminal tab's source
/// picker offers 'Decode…'"). A real session's id is minted per-open by
/// [`DecodeSourceProvider::mint_fresh_id`] and never reused, so `by_source`
/// (`session.rs`) never joins two different decode configurations.
pub const PICKER_SOURCE_ID: &str = "decode";

/// Depth of the channel between a [`DecodeListener`] (on the recorder's
/// append path) and its [`DecodeConnection`]: generous enough that one
/// append's worth of annotations doesn't itself trigger the per-connection
/// drop-and-count in `session.rs` (same reasoning as `log_source`'s
/// `BROADCAST_CAPACITY`).
const CHANNEL_CAPACITY: usize = 256;

/// How often a waiting session looks for its device's next recording.
const LOOK_INTERVAL: Duration = Duration::from_millis(200);

pub struct DecodeSourceProvider {
    recorder: Arc<RecorderManager>,
    next_id: AtomicU32,
}

impl DecodeSourceProvider {
    pub fn new(recorder: Arc<RecorderManager>) -> Self {
        Self {
            recorder,
            next_id: AtomicU32::new(1),
        }
    }
}

#[async_trait]
impl TerminalSourceProvider for DecodeSourceProvider {
    fn kind(&self) -> TerminalKind {
        TerminalKind::Decode
    }

    fn list(&self) -> Vec<TerminalSourceInfo> {
        vec![TerminalSourceInfo {
            source: PICKER_SOURCE_ID.to_string(),
            kind: TerminalKind::Decode,
            label: "Decode a signal…".to_string(),
            device: None,
            available: true,
            unavailable_reason: None,
        }]
    }

    /// A minted `decode:<n>` id never appears in [`Self::list`] (SPEC:
    /// "never shared/joined like `serial`" — see the module doc), so
    /// `SessionManager::find` needs this override to resolve one.
    fn describe(&self, source_id: &str) -> Option<TerminalSourceInfo> {
        if source_id == PICKER_SOURCE_ID || source_id.starts_with("decode:") {
            Some(TerminalSourceInfo {
                source: source_id.to_string(),
                kind: TerminalKind::Decode,
                label: "Decode".to_string(),
                device: None,
                available: true,
                unavailable_reason: None,
            })
        } else {
            None
        }
    }

    fn persistent(&self) -> bool {
        false
    }

    /// Always mints a fresh `decode:<n>`, ignoring `base` (which is always
    /// the fixed picker id `"decode"`) — see the module doc's "never
    /// shared or joined."
    fn mint_fresh_id(&self, _base: &str) -> String {
        format!("decode:{}", self.next_id.fetch_add(1, Ordering::Relaxed))
    }

    async fn connect(
        &self,
        _source_id: &str,
        settings: OpenSettings,
    ) -> Result<Connected, TerminalError> {
        let spec = settings
            .decode
            .ok_or_else(|| TerminalError::SettingsRequired(PICKER_SOURCE_ID.to_string()))?;
        LiveText::check(&spec).map_err(|err| TerminalError::Io(err.msg))?;
        let label = label(&spec);

        let (rx, initial_backlog) = match (spec.rec, &spec.device) {
            (Some(rec), None) => {
                let entry = self
                    .recorder
                    .get(rec)
                    .ok_or_else(|| TerminalError::Io(format!("no recording {rec}")))?;
                if !entry.is_recording() {
                    return Err(TerminalError::Io(format!(
                        "recording {rec} is not recording; the decode source only opens on a \
                         live recording"
                    )));
                }
                let (rx, greeting) = attach(&entry, &spec).map_err(TerminalError::Io)?;
                (Some(rx), greeting)
            }
            (None, Some(device)) => match self.recorder.live_recording_on(device) {
                Some(rec) => {
                    let entry = self
                        .recorder
                        .get(rec)
                        .ok_or_else(|| TerminalError::Io(format!("no recording {rec}")))?;
                    let (rx, greeting) = attach(&entry, &spec).map_err(TerminalError::Io)?;
                    (Some(rx), greeting)
                }
                None => (None, Vec::new()),
            },
            _ => {
                return Err(TerminalError::Io(
                    "the decode source takes exactly one of `rec` and `device`".to_string(),
                ))
            }
        };
        Ok(Connected {
            connection: Box::new(DecodeConnection {
                recorder: self.recorder.clone(),
                spec,
                rx,
                waiting_for: None,
                greeting: Vec::new(),
            }),
            initial_backlog,
            label,
        })
    }
}

/// `UART D0`, `I2C D0 D1`, `UART D0 9600`: the protocol, its lines, and the
/// rate if one was set.
fn label(spec: &DecodeOpenSpec) -> String {
    let name = match spec.decoder {
        DecoderId::Uart => "UART",
        DecoderId::I2c => "I²C",
        DecoderId::Spi => "SPI",
        DecoderId::Can => "CAN",
        DecoderId::OneWire => "1-Wire",
    };
    let mut parts = vec![name.to_string()];
    parts.extend(spec.channels.iter().map(|c| match c.role {
        // A line of its own needs no role; several do.
        ChannelRole::Rx | ChannelRole::Can | ChannelRole::Owr => format!("D{}", c.channel),
        role => format!("{}=D{}", format!("{role:?}").to_uppercase(), c.channel),
    }));
    if let Some(id) = crate::decode::auto_rate_option(spec.decoder) {
        if !crate::decode::wants_auto_baud(spec.decoder, &spec.options) {
            if let Some(awic_proto::OptionValue::Int(rate)) =
                spec.options.iter().find(|o| o.id == id).map(|o| &o.value)
            {
                parts.push(rate.to_string());
            }
        }
    }
    parts.join(" ")
}

/// Starts decoding `entry` from its newest sample on, rather than replaying
/// retained history: a live view like `log`/`serial`, not a backfill of
/// everything the recording has ever held. The bus may be mid-transaction
/// right there, so the decoder starts from the lines' actual levels.
fn attach(
    entry: &RecordingEntry,
    spec: &DecodeOpenSpec,
) -> Result<(mpsc::Receiver<DecodeEvent>, Vec<u8>), String> {
    if !matches!(entry.kind, RecordingKindLocal::Digital) {
        return Err("a live decode needs a recording of digital channels".to_string());
    }
    let available: Vec<u8> = entry.channels.iter().map(|c| c.channel).collect();
    crate::decode::validate_channels(&available, &spec.channels).map_err(|e| e.msg)?;
    let mut live = LiveText::new(spec, entry.rate_hz).map_err(|e| e.msg)?;
    let (start_sample, levels) = {
        let rec = entry.read_rec();
        let head = rec.head_sample();
        let last = head
            .checked_sub(1)
            .and_then(|s| rec.runs(s, head).ok())
            .and_then(|runs| runs.first().map(|r| r.value));
        (head, last)
    };
    if let Some(levels) = levels {
        live.seed(start_sample, levels);
    }
    let greeting = live.greeting();
    let (tx, rx) = mpsc::channel(CHANNEL_CAPACITY);
    entry.register_decode_listener(Arc::new(DecodeListener::new(live, start_sample, tx)));
    Ok((rx, greeting))
}

struct DecodeConnection {
    recorder: Arc<RecorderManager>,
    spec: DecodeOpenSpec,
    /// The recording being decoded; `None` while waiting for one.
    rx: Option<mpsc::Receiver<DecodeEvent>>,
    /// Why nothing is being decoded, once it has been said.
    waiting_for: Option<String>,
    greeting: Vec<u8>,
}

impl DecodeConnection {
    /// The device's live recording, if it can be decoded; else why not.
    fn look(&self, device: &str) -> Result<(mpsc::Receiver<DecodeEvent>, Vec<u8>), String> {
        let entry = self
            .recorder
            .live_recording_on(device)
            .and_then(|rec| self.recorder.get(rec))
            .ok_or_else(|| {
                "nothing is being recorded: start a Live recording of this device on the Graph tab"
                    .to_string()
            })?;
        attach(&entry, &self.spec)
    }
}

/// Every await in `recv` may be dropped halfway (`run_session` selects over
/// it), so state changes only between them.
#[async_trait]
impl SourceConnection for DecodeConnection {
    async fn recv(&mut self) -> SourceEvent {
        if !self.greeting.is_empty() {
            return SourceEvent::Data(std::mem::take(&mut self.greeting));
        }
        loop {
            if let Some(rx) = &mut self.rx {
                // The sending half dropped without an explicit `Ended`
                // (`end_all` always tries to send one, but the queue may be
                // full) must still end the session, not hang it.
                let reason = match rx.recv().await {
                    Some(DecodeEvent::Data(bytes)) => return SourceEvent::Data(bytes),
                    Some(DecodeEvent::Ended(reason)) => reason,
                    None => "recording ended".to_string(),
                };
                self.rx = None;
                if self.spec.device.is_none() {
                    return SourceEvent::Closed(Some(reason));
                }
                let msg = format!("{reason}; goes on with the next Live recording");
                self.waiting_for = Some(msg.clone());
                return SourceEvent::Waiting(msg);
            }
            let Some(device) = self.spec.device.clone() else {
                return SourceEvent::Closed(Some("recording ended".to_string()));
            };
            tokio::time::sleep(LOOK_INTERVAL).await;
            match self.look(&device) {
                Ok((rx, greeting)) => {
                    self.rx = Some(rx);
                    if self.waiting_for.take().is_some() {
                        self.greeting = greeting;
                        return SourceEvent::Resumed;
                    }
                    if !greeting.is_empty() {
                        return SourceEvent::Data(greeting);
                    }
                }
                // Between two recordings the reason has been given; one that
                // runs but cannot be decoded has a reason of its own.
                Err(reason) => {
                    let live = self.recorder.live_recording_on(&device).is_some();
                    let known = self.waiting_for.as_ref() == Some(&reason);
                    if self.waiting_for.is_none() || (live && !known) {
                        self.waiting_for = Some(reason.clone());
                        return SourceEvent::Waiting(reason);
                    }
                }
            }
        }
    }

    async fn write(&mut self, _data: &[u8]) -> Result<(), TerminalError> {
        Err(TerminalError::Io(
            "the decode source is read-only".to_string(),
        ))
    }
}
