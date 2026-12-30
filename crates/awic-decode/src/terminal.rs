//! Rendering a decoder's [`Annotation`] stream as terminal text - the
//! `decode` terminal source (SPECIFICATION.md §11.2): UART bytes as text,
//! I²C, SPI, CAN and 1-Wire as one line per transaction, frame or reset.
//!
//! Not part of the [`Decoder`](crate::Decoder) trait: the terminal is one
//! consumer among several (graph annotations, export). A live decode hands
//! over whatever is complete so far, so a transaction arrives in pieces;
//! [`TextRenderer`] remembers the line it is in the middle of.

use crate::{Annotation, AnnotationKind, LEVEL_FRAME};

const RED: &str = "\x1b[31m";
const YELLOW: &str = "\x1b[33m";
const DIM: &str = "\x1b[90m";
/// Back to the default foreground only: the text's own bold or background stays.
const PLAIN: &str = "\x1b[39m";

/// A CS-framed transfer longer than this many words goes on in a new line.
const MAX_SPI_WORDS: usize = 256;

/// What is being rendered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextProtocol {
    Uart,
    I2c,
    /// `cs`: a chip select is wired, so lines are transfers; without one
    /// every word is a line of its own.
    Spi {
        cs: bool,
    },
    Can,
    OneWire,
}

/// How a [`TextRenderer::notice`] is shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Notice {
    Info,
    Warning,
}

/// Turns annotations into terminal bytes, a chunk at a time.
///
/// With `diagnostics`, what is wrong stands out in colour: UART frames that
/// are no byte (red `<FE>`, `<PE>`, `<BREAK>`, `<ERR>`, repeats counted as
/// `×n`), bytes read at a speed that does not fit the line, an I²C address or
/// written byte nobody acknowledged, CAN and 1-Wire errors. Without it there
/// are no colours and no notices, and UART is the received bytes alone.
#[derive(Debug)]
pub struct TextRenderer {
    protocol: TextProtocol,
    diagnostics: bool,
    /// Something is on the current line.
    open: bool,
    /// The bytes are being read at a speed the line does not have.
    suspect: bool,
    /// The UART marker or CAN error line last written, and how many more of
    /// the same came since.
    repeated: Option<(String, u32)>,
    /// I²C: a NACK here means nobody answered - not a master ending its read.
    nack_is_error: bool,
    i2c_read: bool,
    mosi: Vec<Option<u32>>,
    miso: Vec<Option<u32>>,
    spi_problem: Option<String>,
}

impl TextRenderer {
    pub fn new(protocol: TextProtocol, diagnostics: bool) -> Self {
        Self {
            protocol,
            diagnostics,
            open: false,
            suspect: false,
            repeated: None,
            nack_is_error: false,
            i2c_read: false,
            mosi: Vec::new(),
            miso: Vec::new(),
            spi_problem: None,
        }
    }

    /// Marks the bytes that follow as read at the wrong speed, or as fine again.
    pub fn set_suspect(&mut self, suspect: bool) {
        self.suspect = suspect;
    }

    /// The text for the next annotations.
    pub fn push(&mut self, annotations: &[Annotation]) -> Vec<u8> {
        let mut out = Vec::new();
        for ann in annotations {
            match self.protocol {
                TextProtocol::Uart => self.uart(ann, &mut out),
                TextProtocol::I2c => self.i2c(ann, &mut out),
                TextProtocol::Spi { cs } => self.spi(ann, cs, &mut out),
                TextProtocol::Can => self.can(ann, &mut out),
                TextProtocol::OneWire => self.onewire(ann, &mut out),
            }
        }
        out
    }

    /// The end of the input: completes the line it stopped in.
    pub fn finish(&mut self) -> Vec<u8> {
        let mut out = Vec::new();
        self.end_repeats(&mut out);
        self.spi_line("", &mut out);
        if self.open && self.protocol != TextProtocol::Uart {
            self.newline(&mut out);
        }
        out
    }

    /// A remark about the decode itself, on a line of its own. Nothing
    /// without diagnostics.
    pub fn notice(&mut self, level: Notice, text: &str) -> Vec<u8> {
        if !self.diagnostics {
            return Vec::new();
        }
        let mut out = Vec::new();
        self.end_repeats(&mut out);
        self.spi_line(" …", &mut out);
        if self.open {
            self.newline(&mut out);
        }
        let colour = match level {
            Notice::Info => DIM,
            Notice::Warning => YELLOW,
        };
        out.extend_from_slice(format!("{colour}[{text}]{PLAIN}\r\n").as_bytes());
        out
    }

    fn newline(&mut self, out: &mut Vec<u8>) {
        out.extend_from_slice(b"\r\n");
        self.open = false;
    }

    /// `text` as something wrong: red, with diagnostics.
    fn bad(&self, text: &str) -> String {
        if self.diagnostics {
            format!("{RED}{text}{PLAIN}")
        } else {
            text.to_string()
        }
    }

    /// Appends `text` to the current line, after `separator` if it is not the first.
    fn token(&mut self, separator: &str, text: &str, out: &mut Vec<u8>) {
        if self.open {
            out.extend_from_slice(separator.as_bytes());
        }
        out.extend_from_slice(text.as_bytes());
        self.open = true;
    }

    /// Closes a run of equal markers with its count.
    fn end_repeats(&mut self, out: &mut Vec<u8>) {
        if let Some((_, more @ 1..)) = self.repeated.take() {
            let text = if self.protocol == TextProtocol::Uart {
                format!("×{}", more + 1)
            } else {
                format!("  can  … {more} more like this\r\n")
            };
            out.extend_from_slice(self.bad(&text).as_bytes());
        }
    }

    /// Whether `text` repeats the last marker, and so is only counted.
    fn repeats(&mut self, text: &str, out: &mut Vec<u8>) -> bool {
        if let Some((last, more)) = &mut self.repeated {
            if last == text {
                *more += 1;
                return true;
            }
        }
        self.end_repeats(out);
        self.repeated = Some((text.to_string(), 0));
        false
    }

    /// A 9-bit data word is cut to its low 8 bits - a terminal has no way to
    /// show a wider byte anyway.
    fn uart(&mut self, ann: &Annotation, out: &mut Vec<u8>) {
        let marker = match &ann.kind {
            AnnotationKind::Data(b) => {
                let byte = (*b & 0xFF) as u8;
                self.end_repeats(out);
                if self.suspect && self.diagnostics {
                    // Escaped: a misread byte could be any control code.
                    let shown = match byte {
                        0x20..=0x7E => char::from(byte).to_string(),
                        _ => format!("\\x{byte:02X}"),
                    };
                    out.extend_from_slice(self.bad(&shown).as_bytes());
                    self.open = true;
                } else {
                    out.push(byte);
                    self.open = byte != b'\n';
                }
                return;
            }
            AnnotationKind::FramingError => "<FE>",
            AnnotationKind::ParityError => "<PE>",
            AnnotationKind::Break => "<BREAK>",
            AnnotationKind::Error(_) => "<ERR>",
            _ => return,
        };
        if self.diagnostics && !self.repeats(marker, out) {
            out.extend_from_slice(self.bad(marker).as_bytes());
            self.open = true;
        }
    }

    /// `S 0x48 W A 0x01 A Sr 0x48 R A 0x9C N P`: every annotation's own text
    /// is already the right token.
    fn i2c(&mut self, ann: &Annotation, out: &mut Vec<u8>) {
        let mut text = ann.text.clone();
        match &ann.kind {
            AnnotationKind::Start if self.open => self.newline(out),
            AnnotationKind::Address { read, .. } => {
                self.nack_is_error = true;
                self.i2c_read = *read;
            }
            AnnotationKind::Data(_) => self.nack_is_error = !self.i2c_read,
            AnnotationKind::Nack if self.nack_is_error => text = self.bad(&text),
            AnnotationKind::Incomplete => text = self.bad(&format!("[{}]", ann.text)),
            AnnotationKind::Error(msg) => text = self.bad(&format!("[{msg}]")),
            _ => {}
        }
        self.token(" ", &text, out);
        if ann.kind == AnnotationKind::Stop {
            self.newline(out);
        }
    }

    /// `MOSI: 9F 00  MISO: -- EF`, one line per CS-framed transfer.
    fn spi(&mut self, ann: &Annotation, cs: bool, out: &mut Vec<u8>) {
        match &ann.kind {
            AnnotationKind::ChipSelect { .. } => self.spi_line("", out),
            AnnotationKind::Word { mosi, miso } => {
                self.mosi.push(*mosi);
                self.miso.push(*miso);
                if !cs {
                    self.spi_line("", out);
                } else if self.mosi.len() >= MAX_SPI_WORDS {
                    self.spi_line(" …", out);
                }
            }
            AnnotationKind::Incomplete | AnnotationKind::Error(_) if self.diagnostics => {
                self.spi_problem = Some(ann.text.clone());
            }
            _ => {}
        }
    }

    fn spi_line(&mut self, end: &str, out: &mut Vec<u8>) {
        let problem = self.spi_problem.take().map(|p| self.bad(&format!("[{p}]")));
        if self.mosi.is_empty() && problem.is_none() {
            return;
        }
        let (mosi, miso) = (
            std::mem::take(&mut self.mosi),
            std::mem::take(&mut self.miso),
        );
        let parts: Vec<String> = [("MOSI", &mosi), ("MISO", &miso)]
            .into_iter()
            .filter(|(_, words)| words.iter().any(Option::is_some))
            .map(|(name, words)| format!("{name}: {}", hex_words(words)))
            .chain(problem)
            .collect();
        out.extend_from_slice(format!("{}{end}\r\n", parts.join("  ")).as_bytes());
    }

    /// CAN as one candump-style line per frame, e.g.
    /// `  can  123   [8]  DE AD BE EF 01 02 03 04` (identifiers padded to
    /// three hex digits, eight for an extended frame), with `  NO-ACK` and
    /// `  CRC-ERR` flags after it, `remote` in place of the data of a remote
    /// frame, and `ERROR FRAME`, `STUFF ERROR` and the like for what was not
    /// a frame; the same one over and over is counted.
    fn can(&mut self, ann: &Annotation, out: &mut Vec<u8>) {
        if ann.level != LEVEL_FRAME {
            return;
        }
        let problem = match &ann.kind {
            AnnotationKind::CanFrame {
                id,
                extended,
                remote,
                dlc,
                data,
                crc_ok,
                acked,
            } => {
                self.end_repeats(out);
                let id = if *extended {
                    format!("{id:08X}")
                } else {
                    format!("{id:03X}")
                };
                let mut line = format!("  can  {id}   [{dlc}]");
                if *remote {
                    line.push_str("  remote");
                } else {
                    let bytes: Vec<String> = data.iter().map(|b| format!("{b:02X}")).collect();
                    line.push_str(&format!("  {}", bytes.join(" ")));
                }
                if !acked {
                    line.push_str(&self.bad("  NO-ACK"));
                }
                if !crc_ok {
                    line.push_str(&self.bad("  CRC-ERR"));
                }
                out.extend_from_slice(format!("{line}\r\n").as_bytes());
                return;
            }
            AnnotationKind::CanErrorFrame => "  can  ERROR FRAME".to_string(),
            AnnotationKind::Error(msg) => format!("  can  {}", msg.to_uppercase()),
            AnnotationKind::Incomplete => "  can  INCOMPLETE".to_string(),
            _ => return,
        };
        if !self.repeats(&problem, out) {
            out.extend_from_slice(format!("{}\r\n", self.bad(&problem)).as_bytes());
        }
    }

    /// 1-Wire as one line per reset, e.g.
    /// `reset  Match ROM  28-00000A1B2C3D  44` - the reset (with `NO-PRESENCE`
    /// when no device answered, `overdrive` when it was timed at overdrive
    /// speed), the ROM command, the ROM code it carried (`CRC-ERR` after a bad
    /// one), then the data bytes as hex. Errors and incomplete ends appear in
    /// brackets where they happened.
    fn onewire(&mut self, ann: &Annotation, out: &mut Vec<u8>) {
        let text = match &ann.kind {
            AnnotationKind::OneWireReset {
                presence,
                overdrive,
            } => {
                if self.open {
                    self.newline(out);
                }
                let mut reset = "reset".to_string();
                if *overdrive {
                    reset.push_str(" overdrive");
                }
                if !presence {
                    reset.push_str(&self.bad(" NO-PRESENCE"));
                }
                reset
            }
            AnnotationKind::OneWireRomCommand(_) => ann.text.clone(),
            AnnotationKind::OneWireRom { rom, crc_ok } => {
                let mut text = crate::onewire::format_rom(*rom);
                if !crc_ok {
                    text.push_str(&self.bad(" CRC-ERR"));
                }
                text
            }
            AnnotationKind::Data(b) => format!("{b:02X}"),
            AnnotationKind::Incomplete | AnnotationKind::Error(_) => {
                self.bad(&format!("[{}]", ann.text))
            }
            _ => return,
        };
        self.token("  ", &text, out);
    }
}

fn hex_words(words: &[Option<u32>]) -> String {
    words
        .iter()
        .map(|w| w.map_or("--".to_string(), |x| format!("{x:02X}")))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Everything rendered in one go, as lines, for the decoders' own tests.
#[cfg(test)]
pub(crate) fn render_lines(protocol: TextProtocol, annotations: &[Annotation]) -> Vec<String> {
    let mut renderer = TextRenderer::new(protocol, false);
    let mut out = renderer.push(annotations);
    out.extend(renderer.finish());
    let text = String::from_utf8(out).unwrap();
    text.lines().map(str::to_string).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(id: u32, extended: bool, remote: bool, data: &[u8], acked: bool) -> Annotation {
        Annotation::new(
            0,
            100,
            LEVEL_FRAME,
            AnnotationKind::CanFrame {
                id,
                extended,
                remote,
                dlc: data.len() as u8,
                data: data.to_vec(),
                crc_ok: true,
                acked,
            },
        )
    }

    #[test]
    fn can_lines_look_like_candump() {
        let anns = vec![
            frame(
                0x123,
                false,
                false,
                &[0xDE, 0xAD, 0xBE, 0xEF, 1, 2, 3, 4],
                false,
            ),
            frame(0x1ABC_DEF0, true, false, &[1], true),
            frame(0x7FF, false, true, &[0; 2], true),
            Annotation::new(0, 10, LEVEL_FRAME, AnnotationKind::CanErrorFrame),
            Annotation::new(
                0,
                10,
                LEVEL_FRAME,
                AnnotationKind::Error("stuff error".into()),
            ),
            Annotation::new(0, 1, 1, AnnotationKind::Data(7)),
        ];
        assert_eq!(
            render_lines(TextProtocol::Can, &anns),
            [
                "  can  123   [8]  DE AD BE EF 01 02 03 04  NO-ACK",
                "  can  1ABCDEF0   [1]  01",
                "  can  7FF   [2]  remote",
                "  can  ERROR FRAME",
                "  can  STUFF ERROR",
            ]
        );
    }

    #[test]
    fn onewire_lines_start_at_each_reset() {
        use crate::{LEVEL_BIT, LEVEL_FIELD};
        let reset = |presence| {
            Annotation::new(
                0,
                1,
                LEVEL_FRAME,
                AnnotationKind::OneWireReset {
                    presence,
                    overdrive: false,
                },
            )
        };
        let anns = vec![
            reset(true),
            Annotation::new(0, 1, LEVEL_BIT, AnnotationKind::OneWireBit(true)),
            Annotation::new(0, 1, LEVEL_FIELD, AnnotationKind::OneWireRomCommand(0x55)),
            Annotation::new(
                0,
                1,
                LEVEL_FIELD,
                AnnotationKind::OneWireRom {
                    rom: 0xA200_000A_1B2C_3D28,
                    crc_ok: false,
                },
            ),
            Annotation::new(0, 1, LEVEL_FIELD, AnnotationKind::Data(0x44)),
            reset(false),
        ];
        assert_eq!(
            render_lines(TextProtocol::OneWire, &anns),
            [
                "reset  Match ROM  28-00000A1B2C3D CRC-ERR  44",
                "reset NO-PRESENCE",
            ]
        );
    }

    fn field(kind: AnnotationKind) -> Annotation {
        Annotation::new(0, 1, 1, kind)
    }

    fn i2c_transaction() -> Vec<Annotation> {
        [
            AnnotationKind::Start,
            AnnotationKind::Address {
                address: 0x48,
                read: false,
            },
            AnnotationKind::Ack,
            AnnotationKind::Data(1),
            AnnotationKind::Nack,
            AnnotationKind::RepeatedStart,
            AnnotationKind::Address {
                address: 0x48,
                read: true,
            },
            AnnotationKind::Ack,
            AnnotationKind::Data(0x9C),
            AnnotationKind::Nack,
            AnnotationKind::Stop,
        ]
        .map(field)
        .to_vec()
    }

    fn spi_transfer() -> Vec<Annotation> {
        let word = |m, s| {
            field(AnnotationKind::Word {
                mosi: Some(m),
                miso: Some(s),
            })
        };
        vec![
            field(AnnotationKind::ChipSelect { active: true }),
            word(0x9F, 0),
            word(0, 0xEF),
            field(AnnotationKind::ChipSelect { active: false }),
        ]
    }

    /// A live decode delivers a transaction in pieces: wherever it is cut,
    /// the text is the same.
    #[test]
    fn a_transaction_in_pieces_reads_the_same() {
        for (protocol, anns, expected) in [
            (
                TextProtocol::I2c,
                i2c_transaction(),
                "S 0x48 W A 0x01 N Sr 0x48 R A 0x9C N P\r\n",
            ),
            (
                TextProtocol::Spi { cs: true },
                spi_transfer(),
                "MOSI: 9F 00  MISO: 00 EF\r\n",
            ),
        ] {
            for cut in 0..=anns.len() {
                let mut r = TextRenderer::new(protocol, false);
                let mut out = r.push(&anns[..cut]);
                out.extend(r.push(&anns[cut..]));
                out.extend(r.finish());
                assert_eq!(String::from_utf8(out).unwrap(), expected, "cut at {cut}");
            }
        }
    }

    #[test]
    fn only_a_nack_that_means_nobody_answered_is_red() {
        let out = TextRenderer::new(TextProtocol::I2c, true).push(&i2c_transaction());
        assert_eq!(
            String::from_utf8(out).unwrap(),
            "S 0x48 W A 0x01 \x1b[31mN\x1b[39m Sr 0x48 R A 0x9C N P\r\n"
        );
    }

    #[test]
    fn uart_markers_are_red_and_counted_and_absent_without_diagnostics() {
        let mut anns = vec![field(AnnotationKind::Data(b'a'.into()))];
        anns.extend((0..3).map(|_| field(AnnotationKind::Break)));
        anns.push(field(AnnotationKind::Data(b'b'.into())));
        let text = |diagnostics| {
            String::from_utf8(TextRenderer::new(TextProtocol::Uart, diagnostics).push(&anns))
                .unwrap()
        };
        assert_eq!(text(true), "a\x1b[31m<BREAK>\x1b[39m\x1b[31m×3\x1b[39mb");
        assert_eq!(text(false), "ab");
    }

    #[test]
    fn bytes_at_the_wrong_speed_are_red_and_escaped() {
        let anns = [b'A', 0x1B].map(|b| field(AnnotationKind::Data(b.into())));
        let mut r = TextRenderer::new(TextProtocol::Uart, true);
        r.set_suspect(true);
        assert_eq!(
            String::from_utf8(r.push(&anns)).unwrap(),
            "\x1b[31mA\x1b[39m\x1b[31m\\x1B\x1b[39m"
        );
    }

    #[test]
    fn a_notice_gets_its_own_line() {
        let mut r = TextRenderer::new(TextProtocol::Uart, true);
        r.push(&[field(AnnotationKind::Data(b'a'.into()))]);
        assert_eq!(
            String::from_utf8(r.notice(Notice::Warning, "wrong speed")).unwrap(),
            "\r\n\x1b[33m[wrong speed]\x1b[39m\r\n"
        );
        assert!(TextRenderer::new(TextProtocol::Uart, false)
            .notice(Notice::Info, "x")
            .is_empty());
    }

    #[test]
    fn a_flood_of_the_same_can_error_is_counted() {
        let error = || {
            Annotation::new(
                0,
                1,
                LEVEL_FRAME,
                AnnotationKind::Error("stuff error".into()),
            )
        };
        let anns = [
            error(),
            error(),
            error(),
            frame(0x1, false, false, &[], true),
        ];
        assert_eq!(
            render_lines(TextProtocol::Can, &anns),
            [
                "  can  STUFF ERROR",
                "  can  … 2 more like this",
                "  can  001   [0]  "
            ]
        );
    }
}
