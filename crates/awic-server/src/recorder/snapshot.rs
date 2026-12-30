//! `rec.snapshot` (SPECIFICATION.md §2.8.5): decompresses `[t0_s, t1_s)` of a
//! recording into an ordinary capture, carrying the recording's calibration
//! and channel list so `capture.measure`, decoders and export work on it
//! with no special case. `Recording::extract_packed`/`extract_analog`
//! already enforce the 64 Mi sample cap; this module just wires their output
//! into the `CaptureStore`.

use awic_core::{CaptureId, NewAnalogCapture, NewDigitalCapture};
use awic_proto::RecSnapshotResult;

use super::{RecOpError, RecorderManager, RecordingEntry, RecordingKindLocal};

pub fn snapshot(
    manager: &RecorderManager,
    entry: &RecordingEntry,
    t0_s: f64,
    t1_s: f64,
) -> Result<RecSnapshotResult, RecOpError> {
    let rate = entry.rate_hz.max(1) as f64;
    let start = (t0_s * rate).round().max(0.0) as u64;
    let end = (t1_s * rate).round().max(0.0) as u64;

    let capture_id = CaptureId::new();
    let channels: Vec<u8> = entry.channels.iter().map(|c| c.channel).collect();

    match entry.kind {
        RecordingKindLocal::Digital => {
            let packed = entry
                .recording
                .read()
                .unwrap()
                .extract_packed(start, end)
                .map_err(RecOpError::from)?;
            manager.capture_store.insert_digital(NewDigitalCapture {
                channels,
                id: capture_id,
                device: entry.device_id.clone(),
                rate_hz: entry.rate_hz,
                channel_count: entry.channels.len() as u8,
                packed,
                t0_ns: 0,
                trigger_position: None,
            });
        }
        RecordingKindLocal::Analog { .. } => {
            manager
                .capture_store
                .insert_analog(analog_range(entry, capture_id, start, end)?);
        }
    }

    Ok(RecSnapshotResult {
        capture: capture_id.to_string(),
    })
}

/// Samples per channel copied out under one read lock. Ingest needs the write
/// lock, and 2 s at 16 MS/s copied in one go (0.9 s) outlasted what the sink
/// and the USB transfers in flight can hold.
const SLICE_SAMPLES: u64 = 1024 * 1024;

/// `[start, end)` of an analog recording as a capture, with the recording's
/// calibration, copied in slices so that a running recording goes on.
/// `internal_error` on a digital one; `range_evicted` when the range's
/// beginning is dropped from memory meanwhile.
pub(super) fn analog_range(
    entry: &RecordingEntry,
    id: CaptureId,
    start: u64,
    end: u64,
) -> Result<NewAnalogCapture, RecOpError> {
    // Cut to what is recorded first: asking for more than there is, is fine.
    let end = end.min(entry.read_rec().head_sample());
    let samples = end.saturating_sub(start);
    if samples > awic_record::MAX_EXTRACT_SAMPLES {
        return Err(awic_record::RecordError::ExtractTooLarge { samples }.into());
    }
    let sample_bits = match entry.kind {
        RecordingKindLocal::Analog { sample_bits, .. } => sample_bits,
        RecordingKindLocal::Digital => 8,
    };
    let frame_bytes = entry.channels.len() * if sample_bits > 8 { 2 } else { 1 };
    let mut raw = Vec::with_capacity(samples as usize * frame_bytes);
    let mut cur = start;
    loop {
        // An empty range still asks once, for its error.
        let next = (cur + SLICE_SAMPLES).min(end);
        raw.extend(entry.read_rec().extract_analog(cur, next)?);
        cur = next;
        if cur >= end {
            break;
        }
    }
    let (channel_scale, channel_offset): (Vec<f32>, Vec<f32>) = entry
        .channels
        .iter()
        .map(|c| (c.calibration.scale, c.calibration.offset))
        .unzip();
    Ok(NewAnalogCapture {
        channels: entry.channels.iter().map(|c| c.channel).collect(),
        id,
        device: entry.device_id.clone(),
        rate_hz: entry.rate_hz,
        channel_count: entry.channels.len() as u8,
        sample_bits,
        channel_scale,
        channel_offset,
        raw,
        t0_ns: 0,
        trigger_position: None,
    })
}

#[cfg(test)]
mod tests {
    use super::super::decode::tests::analog_entry;
    use super::*;

    #[test]
    fn a_range_running_past_the_recording_gives_what_is_recorded() {
        let entry = analog_entry(2, &[&[1u8, 2].repeat(1000)]);
        let far = awic_record::MAX_EXTRACT_SAMPLES * 3;
        let capture = analog_range(&entry, CaptureId::new(), 400, far).unwrap();
        assert_eq!(capture.raw, [1u8, 2].repeat(600));
    }
}
