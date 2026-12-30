//! Streaming UART decoder (SPEC §6).
//!
//! Resynchronises on every start bit's falling edge rather than free-running
//! from the configured baud, so accumulated clock-vs-baud drift can never
//! walk a decode off frame boundaries the way it could on a long, un-resynced
//! run.

use crate::annotation::LEVEL_FRAME;
use crate::{
    Annotation, AnnotationKind, ChannelRole, Decoder, DecoderOption, LevelTracker, Transition,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Parity {
    None,
    Even,
    Odd,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopBits {
    One,
    OneAndHalf,
    Two,
}

impl StopBits {
    fn units(self) -> f64 {
        match self {
            StopBits::One => 1.0,
            StopBits::OneAndHalf => 1.5,
            StopBits::Two => 2.0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BitOrder {
    /// First bit received is the least-significant bit (the common case).
    Lsb,
    /// First bit received is the most-significant bit.
    Msb,
}

/// UART construction parameters (SPEC §6). The rate and channel bit are
/// fixed for the decoder's lifetime.
#[derive(Debug, Clone, Copy)]
pub struct UartConfig {
    /// Which bit of the packed transition byte carries the data line.
    pub bit: u8,
    pub sample_rate_hz: u64,
    pub baud: u32,
    /// 5..=9.
    pub data_bits: u8,
    pub parity: Parity,
    pub stop_bits: StopBits,
    pub bit_order: BitOrder,
    /// Idle-high is the default; set for a line that idles low.
    pub invert: bool,
}

/// Minimum samples/bit below which start-bit resynchronisation and center
/// sampling can no longer be trusted to land inside the right bit cell.
const MIN_SAMPLES_PER_BIT: f64 = 4.0;

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum UartConfigError {
    #[error("UART data bits must be 5..=9, got {0}")]
    DataBits(u8),
    #[error(
        "baud {baud} needs at least {min} samples/bit at a {rate} Hz sample rate; \
         this combination gives {actual:.2}"
    )]
    BaudTooFast {
        baud: u32,
        rate: u64,
        min: u32,
        actual: f64,
    },
}

const OPTIONS: &[DecoderOption] = &[
    DecoderOption {
        id: "baud",
        description: "Baud rate, any integer bit rate the sample rate can resolve",
    },
    DecoderOption {
        id: "data_bits",
        description: "Data bits per frame, 5-9",
    },
    DecoderOption {
        id: "parity",
        description: "none | even | odd",
    },
    DecoderOption {
        id: "stop_bits",
        description: "1 | 1.5 | 2",
    },
    DecoderOption {
        id: "bit_order",
        description: "lsb (default) | msb",
    },
    DecoderOption {
        id: "invert",
        description: "invert idle polarity: line idles low instead of high",
    },
];

const CHANNELS: [ChannelRole; 1] = [ChannelRole::Rx];

/// Text of the `Incomplete` annotation that precedes the first character
/// decoded without an idle gap before it (see [`UartDecoder::seed_at`]).
pub(crate) const MAY_START_MID_FRAME: &str =
    "no idle before this: the input may start mid-frame, so characters up to \
     the first idle gap may be wrong";

#[derive(Debug, Clone)]
struct FrameState {
    start_sample: u64,
    /// Sampled mark(`true`)/space(`false`) value of each data bit, in the
    /// order received.
    data_bits: Vec<bool>,
    parity_bit: Option<bool>,
    /// Index into the frame's phase sequence: 0 = start bit, 1..=data_bits =
    /// data bits, then the parity bit if configured, then the stop bit.
    next_idx: u8,
}

#[derive(Debug)]
enum Phase {
    Idle,
    Frame(FrameState),
}

/// Streaming UART decoder over one data line (SPEC §6).
#[derive(Debug)]
pub struct UartDecoder {
    cfg: UartConfig,
    samples_per_bit: f64,
    /// The raw line level (true = electrically high) that represents mark
    /// (idle / logical 1). `!invert`.
    mark_level: bool,
    tracker: LevelTracker,
    phase: Phase,
    /// `Some(first sample)` while the input has not yet shown one idle
    /// character time, so where its frames begin is a guess.
    unsynced_from: Option<u64>,
    /// [`MAY_START_MID_FRAME`] has been reported.
    warned: bool,
    /// Since when the line has been seen at mark; only kept while unsynced.
    mark_since: Option<u64>,
    name: String,
}

fn phase_center(start: u64, idx: u8, samples_per_bit: f64) -> u64 {
    start + ((idx as f64 + 0.5) * samples_per_bit).round() as u64
}

enum Step {
    Done(Annotation),
    Pending,
}

impl UartDecoder {
    pub fn new(cfg: UartConfig) -> Result<Self, UartConfigError> {
        if !(5..=9).contains(&cfg.data_bits) {
            return Err(UartConfigError::DataBits(cfg.data_bits));
        }
        let samples_per_bit = cfg.sample_rate_hz as f64 / cfg.baud as f64;
        if samples_per_bit < MIN_SAMPLES_PER_BIT {
            return Err(UartConfigError::BaudTooFast {
                baud: cfg.baud,
                rate: cfg.sample_rate_hz,
                min: MIN_SAMPLES_PER_BIT as u32,
                actual: samples_per_bit,
            });
        }
        let mark_level = !cfg.invert;
        let initial_byte = if mark_level { 1u8 << cfg.bit } else { 0 };
        Ok(UartDecoder {
            cfg,
            samples_per_bit,
            mark_level,
            tracker: LevelTracker::new(initial_byte),
            phase: Phase::Idle,
            unsynced_from: None,
            warned: false,
            mark_since: None,
            name: format!("UART @ {} baud", cfg.baud),
        })
    }

    fn stop_idx(&self) -> u8 {
        1 + self.cfg.data_bits + u8::from(self.cfg.parity != Parity::None)
    }

    fn frame_end(&self, start: u64) -> u64 {
        let total_units = 1.0 // start bit
            + self.cfg.data_bits as f64
            + f64::from(u8::from(self.cfg.parity != Parity::None))
            + self.cfg.stop_bits.units();
        start + (total_units * self.samples_per_bit).round() as u64
    }

    /// A start bit's edge at `sample`: one idle character time before it
    /// proves it is one. Shorter marks occur inside a character (0xFF).
    fn note_start_edge(&mut self, sample: u64) {
        let idle = self
            .mark_since
            .take()
            .map_or(0, |since| sample.saturating_sub(since));
        if idle >= self.frame_end(0) {
            self.unsynced_from = None;
        }
    }

    /// The warning due before `ann`, if it is the first character read
    /// without a known frame start. A break needs none: no character holds
    /// the line at space that long, wherever the input starts.
    fn mid_frame_warning(&mut self, ann: &Annotation) -> Option<Annotation> {
        let from = self.unsynced_from?;
        if self.warned || ann.kind == AnnotationKind::Break {
            return None;
        }
        self.warned = true;
        Some(Annotation {
            start_sample: from,
            end_sample: ann.start_sample.max(from),
            level: LEVEL_FRAME,
            kind: AnnotationKind::Incomplete,
            text: MAY_START_MID_FRAME.to_string(),
        })
    }

    /// Advance one frame as far as known input allows. Returns `Step::Done`
    /// with the finished annotation (success or error) once the frame's
    /// stop bit (or a false-start abort) has been resolved, else
    /// `Step::Pending` when more input is needed.
    fn step_frame(&mut self, state: &mut FrameState) -> Step {
        let stop_idx = self.stop_idx();
        loop {
            let idx = state.next_idx;
            let center = phase_center(state.start_sample, idx, self.samples_per_bit);
            if center > self.tracker.known_until() {
                return Step::Pending;
            }
            let is_mark = self.tracker.bit_at(center, self.cfg.bit) == self.mark_level;
            if idx == 0 {
                if is_mark {
                    // The line returned to mark before the start bit's
                    // center: a glitch, not a real start. Report it rather
                    // than silently mis-framing everything after it (this
                    // is what keeps the CAL-square-wave-at-wrong-baud case
                    // from cascading into nonsense).
                    return Step::Done(Annotation::new(
                        state.start_sample,
                        center,
                        LEVEL_FRAME,
                        AnnotationKind::Error("false start bit".into()),
                    ));
                }
            } else if idx <= self.cfg.data_bits {
                state.data_bits.push(is_mark);
            } else if idx == stop_idx {
                let end = self.frame_end(state.start_sample);
                return Step::Done(self.finalize(state, is_mark, end));
            } else {
                // Parity bit position.
                state.parity_bit = Some(is_mark);
            }
            state.next_idx += 1;
        }
    }

    fn assemble_byte(&self, bits: &[bool]) -> u16 {
        let mut value: u16 = 0;
        for (i, &mark) in bits.iter().enumerate() {
            if !mark {
                continue;
            }
            let pos = match self.cfg.bit_order {
                BitOrder::Lsb => i,
                BitOrder::Msb => bits.len() - 1 - i,
            };
            value |= 1 << pos;
        }
        value
    }

    fn finalize(&self, state: &FrameState, stop_is_mark: bool, end: u64) -> Annotation {
        let all_space = state.data_bits.iter().all(|&b| !b)
            && state.parity_bit.map(|p| !p).unwrap_or(true)
            && !stop_is_mark;
        let kind = if all_space {
            AnnotationKind::Break
        } else if !stop_is_mark {
            AnnotationKind::FramingError
        } else if let Some(parity_bit) = state.parity_bit {
            let ones = state.data_bits.iter().filter(|&&b| b).count() + usize::from(parity_bit);
            let ok = match self.cfg.parity {
                Parity::Even => ones.is_multiple_of(2),
                Parity::Odd => ones % 2 == 1,
                Parity::None => unreachable!("parity_bit only set when parity is configured"),
            };
            if ok {
                AnnotationKind::Data(self.assemble_byte(&state.data_bits))
            } else {
                AnnotationKind::ParityError
            }
        } else {
            AnnotationKind::Data(self.assemble_byte(&state.data_bits))
        };
        let mut annotation = Annotation::new(state.start_sample, end, LEVEL_FRAME, kind);
        // A UART byte is usually text: show the character too (`0x68 'h'`),
        // so a reader — or an agent — needs no ASCII table (live test B-12).
        if let AnnotationKind::Data(v) = annotation.kind {
            if (0x20..=0x7E).contains(&v) {
                annotation.text = format!("0x{v:02X} '{}'", v as u8 as char);
            }
        }
        annotation
    }
}

impl Decoder for UartDecoder {
    fn name(&self) -> &str {
        &self.name
    }

    fn required_channels(&self) -> &[ChannelRole] {
        &CHANNELS
    }

    fn options(&self) -> &[DecoderOption] {
        OPTIONS
    }

    fn feed(&mut self, transitions: &[Transition], valid_until: u64) -> Vec<Annotation> {
        self.tracker.push(transitions, valid_until);
        let mut out = Vec::new();
        loop {
            if matches!(self.phase, Phase::Idle) {
                match self.tracker.advance() {
                    Some((sample, before, after)) => {
                        let is_mark =
                            |levels: u8| ((levels >> self.cfg.bit) & 1 == 1) == self.mark_level;
                        if is_mark(after) {
                            // At mark while idle: keep scanning for the edge
                            // out of it.
                            self.mark_since.get_or_insert(sample);
                            continue;
                        }
                        if !is_mark(before) {
                            continue; // another channel's transition
                        }
                        self.note_start_edge(sample);
                        self.phase = Phase::Frame(FrameState {
                            start_sample: sample,
                            data_bits: Vec::with_capacity(self.cfg.data_bits as usize),
                            parity_bit: None,
                            next_idx: 0,
                        });
                    }
                    None => break,
                }
                continue;
            }
            let Phase::Frame(mut state) = std::mem::replace(&mut self.phase, Phase::Idle) else {
                unreachable!()
            };
            match self.step_frame(&mut state) {
                Step::Done(ann) => {
                    // The last bit sampled, where the line is known.
                    let at = phase_center(state.start_sample, state.next_idx, self.samples_per_bit);
                    if self.tracker.bit_at(at, self.cfg.bit) == self.mark_level {
                        self.mark_since = Some(at);
                    }
                    out.extend(self.mid_frame_warning(&ann));
                    out.push(ann);
                }
                Step::Pending => {
                    self.phase = Phase::Frame(state);
                    break;
                }
            }
        }
        out
    }

    fn seed(&mut self, levels: u8) {
        self.seed_at(0, levels);
    }

    /// The levels do not change how frames are found. A line at space (low)
    /// on the first sample may be a start bit — a capture that begins on one
    /// — and taking it as one is then exactly right; input that starts
    /// mid-frame misframes until the next idle gap whichever way it is read,
    /// because nothing on a UART line marks a frame boundary except idle.
    /// Waiting for that gap would lose everything on a line that never
    /// pauses, so characters before it are decoded, after one warning
    /// ([`MAY_START_MID_FRAME`]) that they may be wrong.
    fn seed_at(&mut self, sample: u64, levels: u8) {
        let is_mark = ((levels >> self.cfg.bit) & 1 == 1) == self.mark_level;
        self.unsynced_from = Some(sample);
        self.warned = false;
        self.mark_since = is_mark.then_some(sample);
    }

    fn finish(&mut self, end_sample: u64) -> Vec<Annotation> {
        let Phase::Frame(state) = std::mem::replace(&mut self.phase, Phase::Idle) else {
            return Vec::new();
        };
        let mut text = format!("incomplete frame: {} bit(s) sampled", state.data_bits.len());
        if !state.data_bits.is_empty() {
            let byte = self.assemble_byte(&state.data_bits);
            text = format!("{text} (partial value 0x{byte:X})");
        }
        vec![Annotation {
            start_sample: state.start_sample,
            end_sample: end_sample.max(state.start_sample),
            level: LEVEL_FRAME,
            kind: AnnotationKind::Incomplete,
            text,
        }]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::{assert_all_split_points, assert_same_result, build_plan};
    use proptest::proptest;

    /// Synthesises the transition list a real UART line would produce: an
    /// edge-driven waveform builder, mirroring the decoder's own notion of
    /// mark/space and center sampling, so tests exercise the decoder
    /// against something realistic rather than hand-picked transitions.
    struct Waveform {
        bit: u8,
        data_bits: u8,
        parity: Parity,
        stop_bits: StopBits,
        bit_order: BitOrder,
        invert: bool,
        samples_per_bit: f64,
        cursor: u64,
        mark: bool,
        transitions: Vec<Transition>,
    }

    fn natural_parity_bit(ones_in_data: usize, parity: Parity) -> bool {
        match parity {
            Parity::Even => ones_in_data % 2 == 1,
            Parity::Odd => ones_in_data.is_multiple_of(2),
            Parity::None => false,
        }
    }

    impl Waveform {
        fn new(cfg: &UartConfig) -> Self {
            Waveform {
                bit: cfg.bit,
                data_bits: cfg.data_bits,
                parity: cfg.parity,
                stop_bits: cfg.stop_bits,
                bit_order: cfg.bit_order,
                invert: cfg.invert,
                samples_per_bit: cfg.sample_rate_hz as f64 / cfg.baud as f64,
                cursor: 0,
                mark: true,
                transitions: Vec::new(),
            }
        }

        fn set_mark(&mut self, mark: bool) {
            if mark != self.mark {
                let physical_high = mark == !self.invert;
                let value = if physical_high { 1u8 << self.bit } else { 0 };
                self.transitions.push(Transition {
                    sample_index: self.cursor,
                    value,
                });
                self.mark = mark;
            }
        }

        fn advance_units(&mut self, units: f64) {
            self.cursor += (units * self.samples_per_bit).round() as u64;
        }

        fn idle(&mut self, units: f64) {
            self.set_mark(true);
            self.advance_units(units);
        }

        fn bits_for(&self, value: u16) -> Vec<bool> {
            (0..self.data_bits)
                .map(|i| {
                    let pos = match self.bit_order {
                        BitOrder::Lsb => i,
                        BitOrder::Msb => self.data_bits - 1 - i,
                    };
                    (value >> pos) & 1 == 1
                })
                .collect()
        }

        /// Sends one frame. `parity_override` forces the parity bit's
        /// value (to inject a parity error); `stop_mark` forces the first
        /// stop bit's level (`false` to inject a framing error).
        fn send_custom(&mut self, value: u16, parity_override: Option<bool>, stop_mark: bool) {
            self.set_mark(false);
            self.advance_units(1.0);
            let bits = self.bits_for(value);
            for bit in &bits {
                self.set_mark(*bit);
                self.advance_units(1.0);
            }
            if self.parity != Parity::None {
                let ones = bits.iter().filter(|&&b| b).count();
                let p = parity_override.unwrap_or_else(|| natural_parity_bit(ones, self.parity));
                self.set_mark(p);
                self.advance_units(1.0);
            }
            self.set_mark(stop_mark);
            self.advance_units(self.stop_bits.units());
        }

        fn send(&mut self, value: u16) {
            self.send_custom(value, None, true);
        }

        /// Holds space through a whole frame duration and into where the
        /// stop bit should be: SPEC's "line low longer than a frame".
        fn send_break(&mut self) {
            let total_units = 1.0
                + self.data_bits as f64
                + f64::from(u8::from(self.parity != Parity::None))
                + self.stop_bits.units();
            self.set_mark(false);
            self.advance_units(total_units);
            self.set_mark(true);
        }

        fn finish(self) -> (Vec<Transition>, u64) {
            (self.transitions, self.cursor)
        }
    }

    #[allow(clippy::too_many_arguments)] // test helper mirroring UartConfig's fields 1:1
    fn cfg(
        bit: u8,
        sample_rate_hz: u64,
        baud: u32,
        data_bits: u8,
        parity: Parity,
        stop_bits: StopBits,
        bit_order: BitOrder,
        invert: bool,
    ) -> UartConfig {
        UartConfig {
            bit,
            sample_rate_hz,
            baud,
            data_bits,
            parity,
            stop_bits,
            bit_order,
            invert,
        }
    }

    fn decode_all(c: UartConfig, transitions: &[Transition], end: u64) -> Vec<Annotation> {
        let mut d = UartDecoder::new(c).unwrap();
        let mut out = d.feed(transitions, end);
        out.extend(d.finish(end));
        out
    }

    #[test]
    fn decodes_bytes_115200_at_1mhz() {
        let c = cfg(
            0,
            1_000_000,
            115_200,
            8,
            Parity::None,
            StopBits::One,
            BitOrder::Lsb,
            false,
        );
        let mut w = Waveform::new(&c);
        w.idle(3.0);
        for &b in &[0x41u16, 0x00, 0xFF, 0xAA, 0x55] {
            w.send(b);
        }
        w.idle(3.0);
        let (transitions, end) = w.finish();
        let kinds: Vec<_> = decode_all(c, &transitions, end)
            .into_iter()
            .map(|a| a.kind)
            .collect();
        assert_eq!(
            kinds,
            vec![
                AnnotationKind::Data(0x41),
                AnnotationKind::Data(0x00),
                AnnotationKind::Data(0xFF),
                AnnotationKind::Data(0xAA),
                AnnotationKind::Data(0x55),
            ]
        );
    }

    #[test]
    fn decodes_bytes_115200_at_24mhz() {
        let c = cfg(
            0,
            24_000_000,
            115_200,
            8,
            Parity::None,
            StopBits::One,
            BitOrder::Lsb,
            false,
        );
        let mut w = Waveform::new(&c);
        w.idle(3.0);
        for &b in &[0x12u16, 0x34, 0x56] {
            w.send(b);
        }
        w.idle(3.0);
        let (transitions, end) = w.finish();
        let kinds: Vec<_> = decode_all(c, &transitions, end)
            .into_iter()
            .map(|a| a.kind)
            .collect();
        assert_eq!(
            kinds,
            vec![
                AnnotationKind::Data(0x12),
                AnnotationKind::Data(0x34),
                AnnotationKind::Data(0x56)
            ]
        );
    }

    #[test]
    fn msb_first_and_inverted_idle() {
        let c = cfg(
            0,
            1_000_000,
            9600,
            8,
            Parity::None,
            StopBits::One,
            BitOrder::Msb,
            true,
        );
        let mut w = Waveform::new(&c);
        w.idle(3.0);
        w.send(0b1011_0001);
        w.idle(3.0);
        let (transitions, end) = w.finish();
        let kinds: Vec<_> = decode_all(c, &transitions, end)
            .into_iter()
            .map(|a| a.kind)
            .collect();
        assert_eq!(kinds, vec![AnnotationKind::Data(0b1011_0001)]);
    }

    #[test]
    fn parity_ok_and_parity_error() {
        let c = cfg(
            0,
            1_000_000,
            115_200,
            8,
            Parity::Even,
            StopBits::One,
            BitOrder::Lsb,
            false,
        );
        let mut w = Waveform::new(&c);
        w.idle(3.0);
        w.send(0x41); // 2 ones: correct even parity computed automatically
        w.send_custom(0x41, Some(true), true); // force the wrong parity bit
        w.idle(3.0);
        let (transitions, end) = w.finish();
        let kinds: Vec<_> = decode_all(c, &transitions, end)
            .into_iter()
            .map(|a| a.kind)
            .collect();
        assert_eq!(
            kinds,
            vec![AnnotationKind::Data(0x41), AnnotationKind::ParityError]
        );
    }

    #[test]
    fn odd_parity_ok() {
        let c = cfg(
            0,
            1_000_000,
            115_200,
            8,
            Parity::Odd,
            StopBits::One,
            BitOrder::Lsb,
            false,
        );
        let mut w = Waveform::new(&c);
        w.idle(3.0);
        w.send(0x00); // 0 ones -> odd parity bit must be 1
        w.idle(3.0);
        let (transitions, end) = w.finish();
        let kinds: Vec<_> = decode_all(c, &transitions, end)
            .into_iter()
            .map(|a| a.kind)
            .collect();
        assert_eq!(kinds, vec![AnnotationKind::Data(0x00)]);
    }

    #[test]
    fn framing_error_on_low_stop_bit() {
        let c = cfg(
            0,
            1_000_000,
            115_200,
            8,
            Parity::None,
            StopBits::One,
            BitOrder::Lsb,
            false,
        );
        let mut w = Waveform::new(&c);
        w.idle(3.0);
        w.send_custom(0x3C, None, false);
        w.idle(3.0);
        let (transitions, end) = w.finish();
        let kinds: Vec<_> = decode_all(c, &transitions, end)
            .into_iter()
            .map(|a| a.kind)
            .collect();
        assert_eq!(kinds, vec![AnnotationKind::FramingError]);
    }

    #[test]
    fn break_is_reported_and_decoding_resumes() {
        let c = cfg(
            0,
            1_000_000,
            115_200,
            8,
            Parity::None,
            StopBits::One,
            BitOrder::Lsb,
            false,
        );
        let mut w = Waveform::new(&c);
        w.idle(3.0);
        w.send_break();
        w.idle(3.0);
        w.send(0x41);
        w.idle(3.0);
        let (transitions, end) = w.finish();
        let kinds: Vec<_> = decode_all(c, &transitions, end)
            .into_iter()
            .map(|a| a.kind)
            .collect();
        assert_eq!(
            kinds,
            vec![AnnotationKind::Break, AnnotationKind::Data(0x41)]
        );
    }

    fn seeded(c: UartConfig, from: u64, levels: u8, t: &[Transition], end: u64) -> Vec<Annotation> {
        let mut d = UartDecoder::new(c).unwrap();
        d.seed_at(from, levels);
        let mut out = d.feed(t, end);
        out.extend(d.finish(end));
        out
    }

    fn cfg_8n1() -> UartConfig {
        cfg(
            0,
            8_000_000,
            115_200,
            8,
            Parity::None,
            StopBits::One,
            BitOrder::Lsb,
            false,
        )
    }

    /// `text`, a pause, then "ok", from `skip_bits` into the first character.
    fn window(c: &UartConfig, text: &[u8], skip_bits: f64) -> (u64, u8, Vec<Transition>, u64) {
        let mut w = Waveform::new(c);
        for &b in text {
            w.send(b.into());
        }
        w.idle(20.0);
        w.send(b'o'.into());
        w.send(b'k'.into());
        w.idle(3.0);
        let from = (skip_bits * w.samples_per_bit) as u64;
        let (all, end) = w.finish();
        let levels = all.iter().rfind(|t| t.sample_index <= from).unwrap().value;
        // As a recording window arrives: its first run starts at `from`.
        let mut t = vec![Transition {
            sample_index: from,
            value: levels,
        }];
        t.extend(all.into_iter().filter(|t| t.sample_index > from));
        (from, levels, t, end)
    }

    fn warnings(anns: &[Annotation]) -> usize {
        anns.iter()
            .filter(|a| a.text == MAY_START_MID_FRAME)
            .count()
    }

    #[test]
    fn input_starting_mid_frame_warns_once_and_recovers_after_idle() {
        let c = cfg_8n1();
        for tenths in 1..95 {
            let (from, levels, t, end) = window(&c, b"shell 167\n", f64::from(tenths) / 10.0);
            let anns = seeded(c, from, levels, &t, end);
            assert_eq!(warnings(&anns), 1, "{tenths}: {anns:?}");
            assert_eq!(anns[0].text, MAY_START_MID_FRAME);
            assert_eq!(anns[0].start_sample, from);
            let tail: Vec<_> = anns[anns.len() - 2..].iter().map(|a| &a.kind).collect();
            assert_eq!(
                tail,
                [
                    &AnnotationKind::Data(b'o'.into()),
                    &AnnotationKind::Data(b'k'.into())
                ]
            );
        }
    }

    #[test]
    fn bytes_before_the_first_idle_are_kept() {
        // Starts exactly on a start bit: right, though it cannot be known.
        let c = cfg_8n1();
        let (from, levels, t, end) = window(&c, b"Hi", 0.0);
        let anns = seeded(c, from, levels, &t, end);
        assert_eq!(warnings(&anns), 1);
        assert_eq!(anns[1].kind, AnnotationKind::Data(b'H'.into()));
        assert_eq!(anns[2].kind, AnnotationKind::Data(b'i'.into()));
    }

    #[test]
    fn idle_before_the_first_character_needs_no_warning() {
        let c = cfg_8n1();
        for (idle, expected) in [(9.0, 1), (11.0, 0)] {
            let mut w = Waveform::new(&c);
            w.idle(idle);
            w.send(b'A'.into());
            w.idle(3.0);
            let (t, end) = w.finish();
            assert_eq!(warnings(&seeded(c, 0, 1, &t, end)), expected, "{idle}");
        }
    }

    #[test]
    fn a_break_at_the_start_is_still_a_break() {
        // 23.6 bits at space, 3 at mark, then characters.
        let c = cfg_8n1();
        let mut w = Waveform::new(&c);
        w.set_mark(false);
        w.advance_units(23.6);
        w.idle(3.0);
        w.send(b'A'.into());
        w.idle(3.0);
        let (t, end) = w.finish();
        let anns = seeded(c, 0, 0, &t, end);
        assert_eq!(anns[0].kind, AnnotationKind::Break);
        assert_eq!(anns[1].text, MAY_START_MID_FRAME);
        assert_eq!(anns[2].kind, AnnotationKind::Data(b'A'.into()));
    }

    #[test]
    fn a_seeded_mid_frame_start_is_chunking_invariant() {
        let c = cfg_8n1();
        let (from, levels, t, end) = window(&c, b"shell", 4.5);
        let make = || {
            let mut d = UartDecoder::new(c).unwrap();
            d.seed_at(from, levels);
            d
        };
        assert_all_split_points(&make, &t, end);
    }

    #[test]
    fn rejects_unresolvable_baud() {
        let c = cfg(
            0,
            1_000_000,
            500_000,
            8,
            Parity::None,
            StopBits::One,
            BitOrder::Lsb,
            false,
        );
        assert!(matches!(
            UartDecoder::new(c),
            Err(UartConfigError::BaudTooFast { .. })
        ));
    }

    #[test]
    fn rejects_bad_data_bits() {
        let c = cfg(
            0,
            1_000_000,
            9600,
            4,
            Parity::None,
            StopBits::One,
            BitOrder::Lsb,
            false,
        );
        assert_eq!(
            UartDecoder::new(c).unwrap_err(),
            UartConfigError::DataBits(4)
        );
    }

    #[test]
    fn finish_flushes_incomplete_frame() {
        let c = cfg(
            0,
            1_000_000,
            115_200,
            8,
            Parity::None,
            StopBits::One,
            BitOrder::Lsb,
            false,
        );
        let mut w = Waveform::new(&c);
        w.idle(1.0);
        w.set_mark(false); // start bit only, nothing else
        w.advance_units(1.0);
        w.set_mark(true);
        w.advance_units(2.0);
        let (transitions, end) = w.finish();
        let mut d = UartDecoder::new(c).unwrap();
        let mid = d.feed(&transitions, end);
        assert!(mid.is_empty(), "frame should still be open: {mid:?}");
        let flushed = d.finish(end);
        assert_eq!(flushed.len(), 1);
        assert_eq!(flushed[0].kind, AnnotationKind::Incomplete);
    }

    #[test]
    fn chunking_invariant() {
        let c = cfg(
            0,
            1_000_000,
            115_200,
            8,
            Parity::Even,
            StopBits::One,
            BitOrder::Lsb,
            false,
        );
        let mut w = Waveform::new(&c);
        w.idle(2.0);
        for &b in &[0x00u16, 0x41, 0xFF, 0x7E, 0x80] {
            w.send(b);
        }
        w.idle(2.0);
        let (transitions, end) = w.finish();
        let make = || UartDecoder::new(c).unwrap();
        assert_all_split_points(&make, &transitions, end);

        proptest!(|(
            cuts in proptest::collection::vec(0usize..transitions.len(), 0..6),
            slacks in proptest::collection::vec(0u64..2000, 0..6)
        )| {
            let plan = build_plan(&transitions, end, &cuts, &slacks);
            assert_same_result(&make, &transitions, end, &plan);
        });
    }

    #[test]
    fn cal_square_wave_does_not_panic() {
        // The bench's 1 kHz calibration square wave, fed to a UART decoder
        // configured for a baud that has nothing to do with it (SPEC's
        // "what does garbage input produce" acceptance case).
        let c = cfg(
            0,
            1_000_000,
            2000,
            8,
            Parity::None,
            StopBits::One,
            BitOrder::Lsb,
            false,
        );
        let half_period = 500u64; // 1 kHz at 1 MHz sample rate
        let mut transitions = Vec::new();
        let mut cursor = 0u64;
        let mut mark = true;
        for _ in 0..40 {
            cursor += half_period;
            mark = !mark;
            transitions.push(Transition {
                sample_index: cursor,
                value: if mark { 1 } else { 0 },
            });
        }
        let end = cursor + half_period;
        let mut d = UartDecoder::new(c).unwrap();
        let mut anns = d.feed(&transitions, end);
        anns.extend(d.finish(end));
        for a in &anns {
            assert!(a.start_sample <= a.end_sample);
            assert!(a.end_sample <= end);
        }
    }
}
