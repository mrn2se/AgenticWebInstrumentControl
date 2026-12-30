//! `rec.decode` (SPECIFICATION.md §6, T21): streams a recording's runs
//! through a decoder in bounded windows, mirroring `search.rs`'s
//! `search_digital` — never materializing `[t0_s, t1_s)`'s whole run list at
//! once, however long the requested range is.
//!
//! An analog recording has no runs: its range is cut out in one piece and
//! thresholded like an analog capture, so that range is bounded
//! ([`MAX_ANALOG_SAMPLES`]).

use awic_core::CaptureId;
use awic_proto::{RecDecodeResult, SearchedRange};

use super::snapshot::analog_range;
use super::{RecOpError, RecordingEntry, RecordingKindLocal};
use crate::decode::{
    auto_rate_channel, build_decoder, decode_capture_from, reject_analog_params, resolve_auto_baud,
    validate_channels, wants_auto_baud, DecodeCollector, DecodeSpec,
};

/// Same window size as `search.rs`'s `DIGITAL_WINDOW_SAMPLES`: bounds how
/// many runs live in memory at once for one `Recording::runs` call, not a
/// correctness knob (decoding cost is `O(edges)` regardless of window size —
/// SPEC §6).
const WINDOW_SAMPLES: u64 = 1_000_000;
/// The longest range of an analog recording one call decodes (2 s at 16 MS/s,
/// about 3 s of CPU). Its raw samples are held in memory meanwhile.
const MAX_ANALOG_SAMPLES: u64 = 32 * 1024 * 1024;
/// How many of the line's *own* edges are enough for `baud: "auto"` (UART)
/// or `bitrate: "auto"` (CAN) to estimate from. Counting edges per channel
/// rather than transitions matters on a busy analyzer: an I²C bus on
/// neighbouring channels produces tens of thousands of transitions in
/// milliseconds, and a shared budget would be spent on them before the UART
/// line said anything (live test, 2026-09-16).
const AUTO_BAUD_ENOUGH_EDGES: usize = 2_000;

/// The first [`AUTO_BAUD_ENOUGH_EDGES`] edges of bit `rx` in `[start, end)`,
/// for rate detection. The whole range is read, on that one bit only, so a
/// quiet stretch costs a walk of the summary tree, not its samples: the probe
/// used to stop after 16 M samples (1 s at 16 MS/s), and a line that only
/// spoke 5.7 s into a recording was "only 0 pulses" (ttyUSB bench,
/// 2026-10-08).
fn rate_probe_edges(
    rec: &awic_record::Recording,
    start: u64,
    end: u64,
    rx: u8,
) -> Result<Vec<awic_decode::Transition>, awic_record::RecordError> {
    let mut edges = Vec::new();
    let mut level: Option<bool> = None;
    let mut cur = start;
    while cur < end && edges.len() < AUTO_BAUD_ENOUGH_EDGES {
        let window_end = cur.saturating_add(WINDOW_SAMPLES).min(end);
        for run in rec.runs_masked(cur, window_end, 1 << rx)? {
            let high = (run.value >> rx) & 1 == 1;
            if level != Some(high) {
                if level.is_some() {
                    edges.push(awic_decode::Transition {
                        sample_index: run.start,
                        value: run.value,
                    });
                }
                level = Some(high);
            }
        }
        cur = window_end;
    }
    Ok(edges)
}

fn to_transitions(runs: &[awic_record::Run]) -> Vec<awic_decode::Transition> {
    runs.iter()
        .map(|r| awic_decode::Transition {
            sample_index: r.start,
            value: r.value,
        })
        .collect()
}

pub fn decode(
    entry: &RecordingEntry,
    spec: &DecodeSpec,
    t0_s: Option<f64>,
    t1_s: Option<f64>,
) -> Result<RecDecodeResult, RecOpError> {
    let analog = matches!(entry.kind, RecordingKindLocal::Analog { .. });
    if !analog {
        reject_analog_params(spec.channels, spec.options)
            .map_err(|e| RecOpError::new(e.code, e.msg))?;
    }
    let available: Vec<u8> = entry.channels.iter().map(|c| c.channel).collect();
    validate_channels(&available, spec.channels).map_err(|e| RecOpError::new(e.code, e.msg))?;

    let rate = entry.rate_hz.max(1) as f64;
    let (first, head) = {
        let g = entry.read_rec();
        (g.first_sample(), g.head_sample())
    };
    let start = t0_s.map_or(first, |s| (s * rate).round().max(0.0) as u64);
    let end = t1_s
        .map_or(head, |s| (s * rate).round().max(0.0) as u64)
        .min(head);

    if start < first {
        return Err(RecOpError::new(
            "range_evicted",
            format!(
                "recording {} retains [{:.6}s, {:.6}s); the requested decode start ({:.6}s) is before that",
                entry.id,
                first as f64 / rate,
                head as f64 / rate,
                start as f64 / rate,
            ),
        ));
    }
    if start >= end {
        return Err(RecOpError::new(
            "empty_range",
            format!("decode range [{start}, {end}) is empty"),
        ));
    }

    if analog {
        return decode_analog(entry, spec, start, end);
    }

    let rec = entry.read_rec();

    let (options, detected_baud) = if wants_auto_baud(spec.decoder, spec.options) {
        let rx = auto_rate_channel(spec.decoder, spec.channels)
            .map_err(|e| RecOpError::new(e.code, e.msg))?;
        let edges = rate_probe_edges(&rec, start, end, rx)?;
        let (options, baud) = resolve_auto_baud(spec.options, spec.channels, &edges, entry.rate_hz)
            .map_err(|e| RecOpError::new(e.code, e.msg))?;
        (options, Some(baud))
    } else {
        (spec.options.to_vec(), None)
    };

    let mut instance = build_decoder(spec.decoder, spec.channels, &options, entry.rate_hz)
        .map_err(|e| RecOpError::new("invalid_decoder_config", e.to_string()))?;
    let mut collector = DecodeCollector::new(spec, entry.rate_hz);

    let mut cur = start;
    let mut complete = true;
    while cur < end {
        let window_end = (cur + WINDOW_SAMPLES).min(end);
        let runs = rec.runs(cur, window_end)?;
        if !runs.is_empty() {
            if cur == start {
                // `t0_s` is arbitrary — often mid-transaction.
                instance.seed_at(start, runs[0].value);
            }
            let known_until = runs.last().map(|r| r.start + r.len).unwrap_or(window_end);
            collector.push(instance.feed(&to_transitions(&runs), known_until.min(window_end)));
            if collector.is_full() {
                complete = false;
                break;
            }
        }
        cur = window_end;
    }
    if complete {
        collector.push(instance.finish(end));
    }
    drop(rec);

    let mut out = collector.finish(complete);
    let (annotations, transactions) = out.take_lists();
    Ok(RecDecodeResult {
        rec: entry.id,
        decoder: spec.decoder,
        annotations,
        transactions,
        summary: out.summary,
        truncated: out.truncated,
        omitted: out.omitted,
        detected_baud,
        note: entry.range_note(start, end),
        decoded: SearchedRange {
            t0_s: start as f64 / rate,
            t1_s: end as f64 / rate,
        },
    })
}

/// `[start, end)` of an analog recording, cut into logic levels at a threshold
/// found on that range (or the one given) and then decoded like a digital one.
fn decode_analog(
    entry: &RecordingEntry,
    spec: &DecodeSpec,
    start: u64,
    end: u64,
) -> Result<RecDecodeResult, RecOpError> {
    let rate = entry.rate_hz.max(1) as f64;
    if end - start > MAX_ANALOG_SAMPLES {
        return Err(RecOpError::new(
            "extract_too_large",
            format!(
                "an analog recording is decoded at most {:.3} s at a time at this rate, and the \
                 range is {:.3} s long; give a shorter one with t0_s and t1_s",
                MAX_ANALOG_SAMPLES as f64 / rate,
                (end - start) as f64 / rate,
            ),
        ));
    }
    let range = analog_range(entry, CaptureId::new(), start, end)?.into();
    let mut out = decode_capture_from(&range, spec, None, None, start)
        .map_err(|e| RecOpError::new(e.code, e.msg))?;
    let (annotations, transactions) = out.take_lists();
    let notes: Vec<String> = [out.note, entry.range_note(start, end)]
        .into_iter()
        .flatten()
        .collect();
    Ok(RecDecodeResult {
        rec: entry.id,
        decoder: spec.decoder,
        annotations,
        transactions,
        summary: out.summary,
        truncated: out.truncated,
        omitted: out.omitted,
        detected_baud: out.detected_baud,
        note: (!notes.is_empty()).then(|| notes.join("; ")),
        decoded: SearchedRange {
            t0_s: start as f64 / rate,
            t1_s: end as f64 / rate,
        },
    })
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use awic_record::{Recording, RecordingKind, RecordingSpec};

    /// An analog recording at 1 MHz, 8 bits, 0.1 V a code, already ended.
    pub(in crate::recorder) fn analog_entry(
        channels: u8,
        chunks: &[&[u8]],
    ) -> std::sync::Arc<RecordingEntry> {
        let manager = super::super::RecorderManager::new(
            256,
            awic_core::EventBus::default(),
            std::sync::Arc::new(awic_core::CaptureStore::with_defaults()),
        );
        let device_id: awic_core::DeviceId = "1-1".parse().unwrap();
        let instrument: crate::state::SharedInstrument =
            std::sync::Arc::new(tokio::sync::Mutex::new(Box::new(
                awic_fake::AnalogInstrument::new(awic_fake::AnalogDeviceSpec::scope_2ch_like()),
            )));
        let channels: Vec<_> = (0..channels)
            .map(|channel| super::super::RecChannel {
                channel,
                name: format!("CH{}", channel + 1),
                calibration: awic_core::ChannelCalibration {
                    channel,
                    scale: 0.1,
                    offset: 0.0,
                    unit: "V".into(),
                    range_v: None,
                },
            })
            .collect();
        let entry = manager.insert(
            "1-1".to_string(),
            device_id,
            1_000_000,
            RecordingKindLocal::Analog {
                channel_count: channels.len() as u8,
                sample_bits: 8,
            },
            channels,
            instrument,
        );
        for chunk in chunks {
            entry.append(chunk).unwrap();
        }
        entry
    }

    fn uart_spec<'a>(
        channels: &'a [awic_proto::ChannelMapping],
        options: &'a [awic_proto::OptionSetting],
    ) -> DecodeSpec<'a> {
        DecodeSpec {
            decoder: awic_proto::DecoderId::Uart,
            channels,
            options,
            max_annotations: None,
            max_level: None,
            format: Some(awic_proto::DecodeFormat::Transactions),
            max_bytes: None,
            fold: None,
        }
    }

    /// "Hello" on a differential pair, sent across the boundary between two of
    /// the slices the range is copied in, read as transactions.
    #[test]
    fn an_analog_range_longer_than_one_slice_decodes_whole() {
        let idle = [30u8, 0].repeat(1024 * 1024 - 300);
        let mut line = Vec::new();
        for &c in b"Hello" {
            let bits = std::iter::once(0)
                .chain((0..8).map(|i| (c >> i) & 1))
                .chain(std::iter::once(1));
            for b in bits {
                line.extend((if b == 1 { [30u8, 0] } else { [0, 30] }).repeat(100));
            }
        }
        let entry = analog_entry(2, &[&idle, &line, &idle]);
        let channels = [awic_proto::ChannelMapping {
            role: awic_proto::ChannelRole::Rx,
            channel: 0,
            minus: Some(1),
        }];
        let options = [awic_proto::OptionSetting {
            id: "baud".into(),
            value: awic_proto::OptionValue::Int(10_000),
        }];
        let out = decode(&entry, &uart_spec(&channels, &options), Some(0.5), None).unwrap();
        let transactions = out.transactions.unwrap();
        assert_eq!(transactions.len(), 1, "{transactions:?}");
        assert_eq!(transactions[0].text.as_deref(), Some("Hello"));
        let t = transactions[0].t_s;
        assert!((t - 1.048_276).abs() < 1e-4, "counted from the start: {t}");
        assert!(out.note.unwrap().contains("CH1-CH2"));
    }

    #[test]
    fn an_analog_range_past_the_cap_is_refused_with_the_way_out() {
        let chunk = vec![30u8; 1024 * 1024];
        let entry = analog_entry(1, &[chunk.as_slice(); 33]);
        let channels = [awic_proto::ChannelMapping {
            role: awic_proto::ChannelRole::Rx,
            channel: 0,
            minus: None,
        }];
        let err = decode(&entry, &uart_spec(&channels, &[]), None, None).unwrap_err();
        assert_eq!(err.code, "extract_too_large");
        assert!(err.msg.contains("t0_s and t1_s"), "{}", err.msg);
    }

    /// The ttyUSB bench: a UART line that only speaks well into the range.
    /// 20 M quiet samples at 1 MHz (past the old 16 M-sample probe), then
    /// "Hello" at 9600 Bd on bit 5.
    #[test]
    fn the_rate_probe_reads_past_a_long_quiet_stretch() {
        let mut rec = Recording::new(RecordingSpec {
            kind: RecordingKind::Digital,
            rate_hz: 1_000_000,
        });
        let quiet = vec![0xFFu8; 1_000_000];
        for _ in 0..20 {
            rec.append_packed(&quiet).unwrap();
        }
        let bit = 1_000_000 / 9600;
        let mut line = Vec::new();
        for &c in b"Hello" {
            let bits = std::iter::once(0)
                .chain((0..8).map(|i| (c >> i) & 1))
                .chain(std::iter::once(1));
            for b in bits {
                let v = if b == 1 { 0xFF } else { !(1u8 << 5) };
                line.extend(std::iter::repeat_n(v, bit as usize));
            }
        }
        line.extend(std::iter::repeat_n(0xFF, 1000));
        rec.append_packed(&line).unwrap();

        let end = rec.head_sample();
        let edges = rate_probe_edges(&rec, 0, end, 5).unwrap();
        assert!(edges.len() >= 20, "{} edges", edges.len());
        assert!(edges[0].sample_index >= 20_000_000);
        let e = awic_decode::baud::estimate_baud(&edges, 5, 1_000_000).expect("a rate");
        assert_eq!(e.baud, 9600, "{e:?}");
    }
}
