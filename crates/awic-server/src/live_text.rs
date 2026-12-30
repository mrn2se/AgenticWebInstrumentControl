//! A live decode as terminal text (SPECIFICATION.md §11.2): one decoder, the
//! renderer for its output, and - for UART and CAN, which have a bit rate to
//! get wrong - a watch on whether that rate fits the line.

use std::collections::VecDeque;

use awic_decode::baud::{self, BaudEstimate};
use awic_decode::terminal::{Notice, TextProtocol, TextRenderer};
use awic_decode::{Annotation, AnnotationKind, Decoder, Transition, LEVEL_FRAME};
use awic_proto::{ChannelRole, DecodeOpenSpec, DecoderId, OptionSetting, OptionValue};

use crate::decode::{
    auto_rate_channel, auto_rate_option, build_decoder, reject_analog_params, wants_auto_baud,
    DecodeOpError,
};

/// Pulses the rate is judged by: the newest ones, so that a line that changes
/// its speed is soon judged by the new one.
const PULSES: usize = 64;
/// Pulses that settle the rate while traffic goes on; fewer do
/// ([`baud::MIN_PULSES`]) once the line has paused.
const ENOUGH_PULSES: usize = 32;
/// Edges kept while the rate is still unknown, to decode from once it is.
const MAX_PENDING: usize = 4096;
/// Frames the error rate is taken over, and how few say nothing.
const FRAMES: usize = 32;
const MIN_FRAMES: usize = 8;
/// More bad frames than this ask for a look at the rate; fewer than
/// [`FINE_SHARE`] end a warning.
const BAD_SHARE: f64 = 0.10;
const FINE_SHARE: f64 = 0.04;
/// This many bad frames at the right rate mean another setting is wrong.
const FORMAT_SHARE: f64 = 0.5;
/// A rate off by more than this misreads frames.
const RATE_TOLERANCE: f64 = 0.04;
/// Stands in for the sample rate where only the settings are checked.
const ANY_SAMPLE_RATE: u64 = 1_000_000_000;

/// The rate of one line, from its newest pulses.
struct RateWatch {
    line: u8,
    can: bool,
    sample_rate: u64,
    level: Option<bool>,
    last_edge: Option<u64>,
    widths: VecDeque<u64>,
    /// Pulses seen in all.
    seen: usize,
    frames: VecDeque<bool>,
}

impl RateWatch {
    fn new(line: u8, can: bool, sample_rate: u64) -> Self {
        Self {
            line,
            can,
            sample_rate,
            level: None,
            last_edge: None,
            widths: VecDeque::new(),
            seen: 0,
            frames: VecDeque::new(),
        }
    }

    /// Takes in new transitions; returns those that are edges of the line.
    fn push(&mut self, transitions: &[Transition]) -> Vec<Transition> {
        let mut edges = Vec::new();
        for t in transitions {
            let level = (t.value >> self.line) & 1 == 1;
            if self.level == Some(level) {
                continue;
            }
            if self.level.is_some() {
                if let Some(last) = self.last_edge {
                    self.widths.push_back(t.sample_index - last);
                    self.seen += 1;
                    if self.widths.len() > PULSES {
                        self.widths.pop_front();
                    }
                }
                self.last_edge = Some(t.sample_index);
            }
            self.level = Some(level);
            edges.push(*t);
        }
        edges
    }

    fn paused(&self, until: u64) -> bool {
        self.last_edge
            .is_some_and(|e| until.saturating_sub(e) > self.sample_rate / 4)
    }

    /// Whether what has been seen up to `until` is worth estimating from.
    fn settled(&self, until: u64) -> bool {
        self.widths.len() >= ENOUGH_PULSES
            || (self.paused(until) && self.widths.len() >= baud::MIN_PULSES)
    }

    fn estimate(&self) -> Option<BaudEstimate> {
        let widths: Vec<u64> = self.widths.iter().copied().collect();
        if self.can {
            baud::estimate_can_from_widths(&widths, self.sample_rate)
        } else {
            baud::estimate_from_widths(&widths, self.sample_rate)
        }
    }

    fn count(&mut self, annotations: &[Annotation]) {
        for ann in annotations.iter().filter(|a| a.level == LEVEL_FRAME) {
            let good = match &ann.kind {
                AnnotationKind::Data(_) => true,
                AnnotationKind::CanFrame { crc_ok, .. } => *crc_ok,
                AnnotationKind::FramingError
                | AnnotationKind::ParityError
                | AnnotationKind::Break
                | AnnotationKind::CanErrorFrame
                | AnnotationKind::Error(_) => false,
                _ => continue,
            };
            self.frames.push_back(good);
            if self.frames.len() > FRAMES {
                self.frames.pop_front();
            }
        }
    }

    /// Share of bad frames, once there are enough to tell.
    fn bad_share(&self) -> Option<f64> {
        let bad = self.frames.iter().filter(|good| !**good).count();
        (self.frames.len() >= MIN_FRAMES).then(|| bad as f64 / self.frames.len() as f64)
    }
}

/// What is known to be wrong with the decode.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Trouble {
    /// The line runs at this rate instead.
    Rate(u32),
    /// The rate fits, the frames do not.
    Format,
}

/// One live decode, fed the recording's newest transitions.
pub struct LiveText {
    spec: DecodeOpenSpec,
    sample_rate: u64,
    renderer: TextRenderer,
    /// `None` while the rate is still to be detected.
    decoder: Option<Box<dyn Decoder>>,
    watch: Option<RateWatch>,
    auto: bool,
    /// The rate being decoded at; 0 while unknown.
    rate: u32,
    trouble: Option<Trouble>,
    pending: VecDeque<Transition>,
    /// Said already that no rate can be made out.
    puzzled: bool,
    /// Said already that the line rests at the wrong level.
    rest_told: bool,
}

impl LiveText {
    /// Whether `spec` can be decoded at all, whatever the recording.
    pub fn check(spec: &DecodeOpenSpec) -> Result<(), DecodeOpError> {
        Self::new(spec, ANY_SAMPLE_RATE).map(|_| ())
    }

    pub fn new(spec: &DecodeOpenSpec, sample_rate: u64) -> Result<Self, DecodeOpError> {
        reject_analog_params(&spec.channels, &spec.options)?;
        let auto = wants_auto_baud(spec.decoder, &spec.options);
        let rate_option = auto_rate_option(spec.decoder);
        let mut live = Self {
            spec: spec.clone(),
            sample_rate,
            renderer: TextRenderer::new(protocol(spec), spec.diagnostics.unwrap_or(true)),
            decoder: None,
            watch: match rate_option {
                Some(_) => Some(RateWatch::new(
                    auto_rate_channel(spec.decoder, &spec.channels)?,
                    spec.decoder == DecoderId::Can,
                    sample_rate,
                )),
                None => None,
            },
            auto,
            rate: 0,
            trouble: None,
            pending: VecDeque::new(),
            puzzled: false,
            rest_told: false,
        };
        if auto {
            let text = spec.options.iter().find_map(|o| match &o.value {
                OptionValue::Text(t) if Some(o.id.as_str()) == rate_option => Some(t.as_str()),
                _ => None,
            });
            if text.is_some_and(|t| t != "auto") {
                return Err(DecodeOpError::new(
                    "invalid_decoder_config",
                    format!(
                        "option {} must be a number, or \"auto\"",
                        rate_option.unwrap_or_default()
                    ),
                ));
            }
            // The other settings are checked now, not at the first traffic.
            build_decoder(
                spec.decoder,
                &spec.channels,
                &live.options_at(None),
                ANY_SAMPLE_RATE,
            )?;
        } else {
            live.decoder = Some(build_decoder(
                spec.decoder,
                &spec.channels,
                &spec.options,
                sample_rate,
            )?);
            live.rate = rate_option
                .and_then(|id| spec.options.iter().find(|o| o.id == id))
                .and_then(|o| match o.value {
                    OptionValue::Int(v) => u32::try_from(v).ok(),
                    _ => None,
                })
                .unwrap_or(match spec.decoder {
                    DecoderId::Can => 500_000,
                    _ => 115_200,
                });
        }
        Ok(live)
    }

    /// Where the input starts and the lines' levels there.
    pub fn seed(&mut self, sample: u64, levels: u8) {
        if let Some(decoder) = &mut self.decoder {
            decoder.seed_at(sample, levels);
        }
        if let Some(watch) = &mut self.watch {
            watch.level = Some((levels >> watch.line) & 1 == 1);
        }
    }

    /// What to say on opening, before any traffic.
    pub fn greeting(&mut self) -> Vec<u8> {
        if !self.auto {
            return Vec::new();
        }
        self.renderer
            .notice(Notice::Info, "waiting for traffic to detect the speed")
    }

    /// The text for the newest transitions, known through `until`.
    pub fn feed(&mut self, input: &[Transition], until: u64) -> Vec<u8> {
        let mut out = self.decode(input, until);
        out.extend(self.check_rest(until));
        out
    }

    /// An inverted line reads as frames that are often valid, so errors do
    /// not give it away; that it rests low between bytes does.
    fn check_rest(&mut self, until: u64) -> Vec<u8> {
        let Some(watch) = self.watch.as_ref().filter(|w| !w.can && !self.rest_told) else {
            return Vec::new();
        };
        let inverted = self
            .spec
            .options
            .iter()
            .any(|o| o.id == "invert" && o.value == OptionValue::Bool(true));
        if watch.seen < baud::MIN_PULSES || !watch.paused(until) || watch.level != Some(inverted) {
            return Vec::new();
        }
        self.rest_told = true;
        let level = if inverted { "high" } else { "low" };
        self.renderer.notice(
            Notice::Warning,
            &format!("the line rests {level} after its bytes: check invert, or the sender is off"),
        )
    }

    fn decode(&mut self, input: &[Transition], until: u64) -> Vec<u8> {
        let edges = match &mut self.watch {
            Some(watch) => watch.push(input),
            None => Vec::new(),
        };
        let Some(decoder) = &mut self.decoder else {
            self.pending.extend(edges);
            let excess = self.pending.len().saturating_sub(MAX_PENDING);
            self.pending.drain(..excess);
            return self.detect(until);
        };
        let mut annotations = decoder.feed(input, until);
        let mut out = Vec::new();
        if let Some(watch) = &mut self.watch {
            watch.count(&annotations);
            if let Some(found) = self.judge() {
                match found {
                    Some(Trouble::Rate(rate)) if self.auto => {
                        // Decode this piece again, at the speed it has.
                        if let Some(mut decoder) = self.decoder_at(rate) {
                            let text = format!("speed changed: now {rate} baud");
                            out.extend(self.renderer.notice(Notice::Info, &text));
                            annotations = decoder.feed(input, until);
                            self.decoder = Some(decoder);
                            self.restart_count(rate);
                        }
                    }
                    found => out.extend(self.report(found)),
                }
            }
        }
        out.extend(self.renderer.push(&annotations));
        out
    }

    /// The end of the recording at `end`.
    pub fn finish(&mut self, end: u64) -> Vec<u8> {
        let mut out = Vec::new();
        // A UART or CAN frame cut off here is no error of the line's.
        if self.watch.is_none() {
            if let Some(decoder) = &mut self.decoder {
                let annotations = decoder.finish(end);
                out.extend(self.renderer.push(&annotations));
            }
        }
        out.extend(self.renderer.finish());
        out
    }

    fn detect(&mut self, until: u64) -> Vec<u8> {
        let Some(watch) = &self.watch else {
            return Vec::new();
        };
        if !watch.settled(until) {
            return Vec::new();
        }
        let estimate = watch.estimate();
        let hopeless = watch.seen >= 4 * PULSES;
        if let Some(rate) = estimate.map(|e| e.baud) {
            if let Some(mut decoder) = self.decoder_at(rate) {
                let mut out = self
                    .renderer
                    .notice(Notice::Info, &format!("detected {rate} baud"));
                let pending: Vec<Transition> = self.pending.drain(..).collect();
                let annotations = decoder.feed(&pending, until);
                self.decoder = Some(decoder);
                self.restart_count(rate);
                out.extend(self.renderer.push(&annotations));
                return out;
            }
            if !std::mem::replace(&mut self.puzzled, true) {
                let text = format!(
                    "the line looks like {rate} baud, too fast to decode at {} samples/s: record faster",
                    self.sample_rate
                );
                return self.renderer.notice(Notice::Warning, &text);
            }
        } else if hopeless && !std::mem::replace(&mut self.puzzled, true) {
            return self.renderer.notice(
                Notice::Warning,
                "there is traffic, but no speed fits it: wrong channel, or set the speed by hand",
            );
        }
        Vec::new()
    }

    /// Whether what is known to be wrong has changed: `Some(None)` for fine again.
    fn judge(&self) -> Option<Option<Trouble>> {
        let watch = self.watch.as_ref()?;
        let bad = watch.bad_share()?;
        let found = if bad <= FINE_SHARE {
            None
        } else if bad < BAD_SHARE {
            return None;
        } else {
            let estimate = watch.estimate()?;
            let off = (estimate.measured / f64::from(self.rate) - 1.0).abs();
            if off > RATE_TOLERANCE {
                Some(Trouble::Rate(estimate.baud))
            } else if bad >= FORMAT_SHARE {
                Some(Trouble::Format)
            } else {
                return None;
            }
        };
        (found != self.trouble).then_some(found)
    }

    fn report(&mut self, found: Option<Trouble>) -> Vec<u8> {
        self.trouble = found;
        self.renderer
            .set_suspect(matches!(found, Some(Trouble::Rate(_))));
        let can = self.spec.decoder == DecoderId::Can;
        match found {
            Some(Trouble::Rate(rate)) => self.renderer.notice(
                Notice::Warning,
                &format!(
                    "speed mismatch: set to {} baud, the line looks like {rate}",
                    self.rate
                ),
            ),
            Some(Trouble::Format) => self.renderer.notice(
                Notice::Warning,
                if can {
                    "the speed fits but the frames do not: check the polarity, or CAN FD"
                } else {
                    "the speed fits but the frames do not: check data bits, parity and invert"
                },
            ),
            None => self.renderer.notice(Notice::Info, "reads fine again"),
        }
    }

    fn restart_count(&mut self, rate: u32) {
        self.rate = rate;
        self.trouble = None;
        if let Some(watch) = &mut self.watch {
            watch.frames.clear();
        }
    }

    fn decoder_at(&self, rate: u32) -> Option<Box<dyn Decoder>> {
        build_decoder(
            self.spec.decoder,
            &self.spec.channels,
            &self.options_at(Some(rate)),
            self.sample_rate,
        )
        .ok()
    }

    /// The options with the rate replaced, or left to its default.
    fn options_at(&self, rate: Option<u32>) -> Vec<OptionSetting> {
        let id = auto_rate_option(self.spec.decoder).unwrap_or_default();
        let mut options = self.spec.options.clone();
        options.retain(|o| o.id != id);
        options.extend(rate.map(|r| OptionSetting {
            id: id.to_string(),
            value: OptionValue::Int(i64::from(r)),
        }));
        options
    }
}

fn protocol(spec: &DecodeOpenSpec) -> TextProtocol {
    match spec.decoder {
        DecoderId::Uart => TextProtocol::Uart,
        DecoderId::I2c => TextProtocol::I2c,
        DecoderId::Spi => TextProtocol::Spi {
            cs: spec.channels.iter().any(|c| c.role == ChannelRole::Cs),
        },
        DecoderId::Can => TextProtocol::Can,
        DecoderId::OneWire => TextProtocol::OneWire,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use awic_proto::ChannelMapping;

    const RATE: u64 = 2_000_000;

    fn spec(baud: OptionValue, diagnostics: bool) -> DecodeOpenSpec {
        DecodeOpenSpec {
            rec: None,
            device: Some("x".into()),
            decoder: DecoderId::Uart,
            channels: vec![ChannelMapping {
                role: ChannelRole::Rx,
                channel: 2,
                minus: None,
            }],
            options: vec![OptionSetting {
                id: "baud".into(),
                value: baud,
            }],
            diagnostics: Some(diagnostics),
        }
    }

    /// `text` as an 8N1 line on channel 2 from `at`; returns the end.
    fn send(out: &mut Vec<Transition>, at: u64, baud: u64, text: &str) -> u64 {
        let bit = RATE as f64 / baud as f64;
        let mut t = at as f64;
        let mut level = true;
        for byte in text.bytes() {
            for b in 0..10 {
                let next = match b {
                    0 => false,
                    9 => true,
                    _ => (byte >> (b - 1)) & 1 == 1,
                };
                if next != level {
                    out.push(Transition {
                        sample_index: t.round() as u64,
                        value: u8::from(next) << 2,
                    });
                    level = next;
                }
                t += bit;
            }
        }
        t.round() as u64
    }

    fn run(live: &mut LiveText, input: &[Transition], until: u64, step: u64) -> String {
        let mut out = Vec::new();
        let mut done = 0;
        let mut at = input.first().map_or(0, |t| t.sample_index / step * step);
        while at < until {
            at += step;
            let end = input.partition_point(|t| t.sample_index < at);
            out.extend(live.feed(&input[done..end], at));
            done = end;
        }
        String::from_utf8_lossy(&out).into_owned()
    }

    fn live(baud: OptionValue, diagnostics: bool) -> LiveText {
        let mut live = LiveText::new(&spec(baud, diagnostics), RATE).unwrap();
        live.seed(0, 1 << 2);
        live
    }

    const LINE: &str = "The quick brown fox jumps over 13 lazy dogs.\r\n";

    #[test]
    fn auto_speed_loses_nothing_that_came_before_it_was_known() {
        for baud in [1200, 9600, 115_200] {
            let mut input = Vec::new();
            let end = send(&mut input, 1000, baud, LINE);
            for step in [500, 20_000, 1_000_000] {
                let text = run(
                    &mut live(OptionValue::Text("auto".into()), true),
                    &input,
                    end + RATE,
                    step,
                );
                assert_eq!(
                    text,
                    format!("\x1b[90m[detected {baud} baud]\x1b[39m\r\n{LINE}")
                );
            }
        }
    }

    #[test]
    fn a_short_word_is_enough_once_the_line_pauses() {
        let mut input = Vec::new();
        let end = send(&mut input, 1000, 9600, "OK\r\n");
        let text = run(
            &mut live(OptionValue::Int(0), false),
            &input,
            end + RATE,
            20_000,
        );
        assert_eq!(text, "OK\r\n");
    }

    #[test]
    fn auto_speed_follows_a_change() {
        let mut input = Vec::new();
        let mid = send(&mut input, 1000, 9600, LINE);
        let end = send(&mut input, mid + RATE / 10, 115_200, &LINE.repeat(20));
        let text = run(
            &mut live(OptionValue::Text("auto".into()), true),
            &input,
            end + RATE,
            20_000,
        );
        assert!(text.contains("[speed changed: now 115200 baud]"), "{text}");
        assert!(text.ends_with(&LINE.repeat(10)), "{text}");
    }

    #[test]
    fn a_wrong_speed_is_named_and_its_bytes_are_red() {
        for (set, real) in [
            (115_200, 9600),
            (9600, 115_200),
            (19_200, 9600),
            (9600, 19_200),
        ] {
            let mut input = Vec::new();
            let end = send(&mut input, 1000, real, &LINE.repeat(8));
            let text = run(&mut live(OptionValue::Int(set), true), &input, end, 20_000);
            let notice = format!("[speed mismatch: set to {set} baud, the line looks like {real}]");
            assert_eq!(text.matches(&notice).count(), 1, "{set} on {real}: {text}");
            let after = &text[text.find(&notice).unwrap() + notice.len()..];
            assert!(after.contains("\x1b[31m"), "{set} on {real}: {after}");
            let plain = run(&mut live(OptionValue::Int(set), false), &input, end, 20_000);
            assert!(!plain.contains("mismatch") && !plain.contains("\x1b[31m"));
        }
    }

    #[test]
    fn a_matching_speed_says_nothing() {
        let mut input = Vec::new();
        let end = send(&mut input, 1000, 9600, &LINE.repeat(3));
        let text = run(
            &mut live(OptionValue::Int(9600), true),
            &input,
            end + RATE,
            20_000,
        );
        assert_eq!(text, LINE.repeat(3));
    }

    #[test]
    fn an_inverted_line_is_told_by_the_level_it_rests_at() {
        let mut input = Vec::new();
        let end = send(&mut input, 1000, 9600, &LINE.repeat(3));
        for t in &mut input {
            t.value ^= 1 << 2;
        }
        let mut set = spec(OptionValue::Int(9600), true);
        let mut live = LiveText::new(&set, RATE).unwrap();
        live.seed(0, 0);
        let text = run(&mut live, &input, end + RATE, 20_000);
        assert_eq!(text.matches("rests low").count(), 1, "{text}");
        assert!(!text.contains("mismatch"), "{text}");

        set.options.push(OptionSetting {
            id: "invert".into(),
            value: OptionValue::Bool(true),
        });
        let mut live = LiveText::new(&set, RATE).unwrap();
        live.seed(0, 0);
        assert_eq!(run(&mut live, &input, end + RATE, 20_000), LINE.repeat(3));
    }

    #[test]
    fn a_wrong_frame_format_is_told_from_a_wrong_speed() {
        let mut input = Vec::new();
        let end = send(&mut input, 1000, 9600, &LINE.repeat(3));
        let mut set = spec(OptionValue::Int(9600), true);
        set.options.push(OptionSetting {
            id: "parity".into(),
            value: OptionValue::Text("even".into()),
        });
        let mut live = LiveText::new(&set, RATE).unwrap();
        let text = run(&mut live, &input, end, 20_000);
        assert!(
            text.contains("check data bits, parity and invert"),
            "{text}"
        );
        assert!(!text.contains("mismatch"), "{text}");
    }

    /// An acknowledged CAN frame with the bus on channel 2; returns the end.
    fn send_can(out: &mut Vec<Transition>, at: u64, bitrate: u64, id: u16, data: &[u8]) -> u64 {
        let mut bits = vec![false];
        let mut put = |value: u16, n: u32| bits.extend((0..n).rev().map(|b| (value >> b) & 1 == 1));
        put(id, 11);
        put(0, 3);
        put(data.len() as u16, 4);
        data.iter().for_each(|&b| put(b.into(), 8));
        let crc = bits.iter().fold(0u16, |crc, &bit| {
            let next = (crc << 1) & 0x7FFF;
            if bit != ((crc >> 14) & 1 == 1) {
                next ^ 0x4599
            } else {
                next
            }
        });
        bits.extend((0..15).rev().map(|b| (crc >> b) & 1 == 1));
        let mut wire: Vec<bool> = Vec::new();
        let mut run = 0;
        for bit in bits {
            run = if wire.last() == Some(&bit) {
                run + 1
            } else {
                1
            };
            wire.push(bit);
            if run == 5 {
                wire.push(!bit);
                run = 1;
            }
        }
        wire.extend([true, false, true]);
        wire.extend([true; 20]);
        let (width, mut level) = (RATE / bitrate, true);
        for (i, &bit) in wire.iter().enumerate() {
            if bit != level {
                out.push(Transition {
                    sample_index: at + i as u64 * width,
                    value: u8::from(bit) << 2,
                });
                level = bit;
            }
        }
        at + wire.len() as u64 * width
    }

    #[test]
    fn can_speed_is_detected_and_a_wrong_one_named() {
        let mut input = Vec::new();
        let mut at = 5000;
        for n in 0..40 {
            at = send_can(&mut input, at, 125_000, 0x123, &[0xDE, 0xAD, n]);
        }
        let text = |bitrate| {
            let mut set = spec(bitrate, true);
            set.decoder = DecoderId::Can;
            set.channels[0].role = ChannelRole::Can;
            set.options[0].id = "bitrate".into();
            let mut live = LiveText::new(&set, RATE).unwrap();
            live.seed(0, 1 << 2);
            run(&mut live, &input, at + RATE, 20_000)
        };
        let auto = text(OptionValue::Text("auto".into()));
        assert!(auto.contains("[detected 125000 baud]"), "{auto}");
        assert_eq!(
            auto.matches("  can  123   [3]  DE AD ").count(),
            40,
            "{auto}"
        );
        let wrong = text(OptionValue::Int(250_000));
        assert!(
            wrong.contains("[speed mismatch: set to 250000 baud, the line looks like 125000]"),
            "{wrong}"
        );
    }

    #[test]
    fn bad_settings_are_refused_before_any_traffic() {
        let mut bad = spec(OptionValue::Text("fast".into()), true);
        assert!(LiveText::check(&bad).is_err());
        bad.options[0] = OptionSetting {
            id: "speed".into(),
            value: OptionValue::Int(1),
        };
        assert!(LiveText::check(&bad).is_err());
        assert!(LiveText::check(&spec(OptionValue::Text("auto".into()), true)).is_ok());
    }
}
