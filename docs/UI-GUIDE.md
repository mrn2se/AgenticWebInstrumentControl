# The web UI by example

What you can do in AWIC's web UI, shown on one small board. Every picture is a screenshot of the real
UI on real hardware; the numbers are what the instruments measured.

No hardware at hand? The [virtual bench and the web demo](DEMOS.md) have the same UI with other signals.

| I want to… | Go to |
|---|---|
| see what my lines are doing | [1. First capture](#1-first-capture) |
| read a serial line or a bus | [2. UART](#2-read-a-uart), [3. SPI](#3-read-an-spi-transfer), [6. I2C on the scope](#6-i2c-on-the-oscilloscope) |
| catch something that happens rarely | [4. Trigger](#4-catch-a-rare-pulse-with-a-trigger), [5. Record and search](#5-record-live-and-search) |
| measure a frequency or a pulse | [7. Measure and analyze](#7-measure-and-analyze) |
| talk to my board | [8. Terminal](#8-terminal) |
| switch my board off and on | [9. USB](#9-usb-ports) |
| let an AI agent do it | [10. MCP](#10-watch-an-ai-agent-work) |

## The bench

An RP2350 board reads a VL53L0X distance sensor ten times a second and tells the world about it in
several ways. The logic analyzer is on the digital lines, the oscilloscope on the sensor's bus.

| Line | RP2350 pin | Instrument | Signal |
|---|---|---|---|
| SCK, MOSI, CS | GP18, GP19, GP22 | D0, D1, D4 | the distance, shifted out as three SPI bytes |
| TX | GP20 | D2 | the distance as text, UART at 115200 baud |
| BUSY | GP40 | D6 | high while the sensor measures |
| ALARM | GP41 | D7 | one pulse of about 0.4 ms every 4 seconds |
| SCL, SDA | GP9, GP8 | CH1, CH2 | I²C to the sensor, 100 kHz |
| console | GP12, GP13 | USB-UART adapter | a small command line (only in [8. Terminal](#8-terminal)) |

Connect the grounds of the board and of both instruments. The two programs, for a Lua firmware on the
board, are [sensor-board.lua](ui-guide/sensor-board.lua) and [console.lua](ui-guide/console.lua). They
are short enough to translate to whatever your board runs.

## 1. First capture

Open the **Graph** tab.

1. Choose the **Device**: here the logic analyzer.
2. Leave the mode on **Single** and press **Start**.
3. Open **Channels & ranges** and untick the channels you don't use. It counts from the next Start.

![Five active lines over 200 ms, with the channel menu open](ui-guide/img/first-capture.jpg)

A Single capture on the analyzer is 200 ms long (20 ms on a scope); **Acquisition** changes that and
the sample rate. Two rounds of the program are visible: BUSY (D6) is high while the sensor measures,
then come a short SPI transfer (D0, D1, D4) and a burst of UART (D2). The ALARM line (D7) stayed quiet.

**Moving around the plot**

| Do this | To |
|---|---|
| turn the wheel, or pinch | zoom at the pointer |
| drag, Shift+wheel, or swipe sideways | move in time |
| double-click | fit the whole capture |

The labels at the bottom say how much more there is on each side, or **start** and **end**. **Display** has
the exact start and end of the view, and two cursors to measure the time between two points
([an example](#4-catch-a-rare-pulse-with-a-trigger)).

## 2. Read a UART

In the side panel under **Decode**: choose **UART**, set **RX** to D2, press **Decode**. The baud rate can
stay on **auto**.

![The UART line zoomed in, with the decoded characters under it and the text in the side panel](ui-guide/img/uart-decode.jpg)

AWIC found 115200 baud and shows the text, `#18 distance 85 mm`, with a **Hex** view and **Copy**. The rows
below it are the bytes with their times: click one to zoom to it. On the plot each character sits
under its own bits, as soon as there is room for it.

## 3. Read an SPI transfer

Choose **SPI** and give it **CLK** D0, **MOSI** D1 and **CS** D4. MISO can stay empty.

![Three SPI bytes, A5 00 55, under the clock and data lines](ui-guide/img/spi-decode.jpg)

One row per transfer. `A5 00 55` is a marker byte and the distance: `0x0055` is 85, the same 85 mm the UART
reported in the same round. Two decoders agreeing on two separate lines is a good sign that the wiring and
the settings are right.

## 4. Catch a rare pulse with a trigger

The ALARM pulse is less than half a millisecond long and comes every 4 seconds. A capture at a random
moment misses it.

1. **Trigger**: tick **Edge trigger**, channel **D7**, slope **Rising**.
2. **Acquisition**: a capture time of 2 ms is enough.
3. Press **Start**. The status says *armed — waiting for the trigger* until the pulse comes.

![A 2 ms capture with the alarm pulse at the trigger marker in the middle](ui-guide/img/trigger.jpg)

The **T** marks the trigger. It is always in the middle, so you also see what led up to it: here the last
characters of a UART message.

How long is the pulse? Open **Display** and type the times of its two edges into **Cursor A** and
**Cursor B**. Two lines marked A and B appear on the plot, and the menu shows the time between them:

![Two cursors on the edges of the alarm pulse, 377.6 µs apart](ui-guide/img/cursors.jpg)

377.6 µs, so the "about 0.4 ms" is right. To place a cursor exactly, zoom in on the edge first and read the
time below the plot. An empty field shows no line.

## 5. Record live and search

To look at more than one event, record. Switch to **Live** and press **Start**: the plot follows the signals
while the server keeps the history. Digital lines compress very well, about 830 times here: 20 seconds at
16 MS/s took under 400 KB of memory.

Type a pattern into **Pattern search** and press **Search**:

![A stopped recording, showing the second of five search results](ui-guide/img/live-search.jpg)

`D7 rising` found all five alarms in the recording, 4 seconds apart. A click on a result shows that moment.
**Wait for pattern** does the same for the future: it reported the next alarm when it came, *matched at
20.399 s*.

Some patterns to try:

| Pattern | Finds |
|---|---|
| `D7 rising` | a rising edge (also `falling`, `edge`) |
| `D6 high >40ms` | a high pulse longer than 40 ms; `<` and both together work too |
| `D1 clk=D0 rising 10100101` | these bits on D1, read at each rising edge of D0 |
| `D0 f=1k 100010x101` | these bits at 1000 bit/s, `x` being either |
| `CH1 falling 1.5V` | an analog line falling through 1.5 V |

Mind the space in `high >40ms`. The full syntax is in the
[specification](SPECIFICATION.md#29-pattern-search-and-wait-m13).

Good to know:

- **Stop** ends the recording but keeps it on screen to look through, search and decode. **Follow** goes back
  to the newest data after you moved the plot while recording.
- Recordings live on the server and are shared by everybody who has AWIC open. **Recordings on the server**
  lists them; **Delete** asks for a second click.
- They are kept in memory only: a restart of the server removes them.

## 6. I2C on the oscilloscope

The decoders work on analog signals too. Choose the oscilloscope and trigger on **CH2** (SDA), **Falling**, at
1.6 V: that is how an I²C transfer begins. Then decode **I2C** with **SCL** on CH1 and **SDA** on CH2.

![An I²C transfer on the oscilloscope with the decoded address and data under the waveform](ui-guide/img/scope-i2c.jpg)

The program asks the sensor (address `0x29`) for register `13`, its status, and the answer is `40`: the
measurement is not ready yet. AWIC found the switching thresholds itself and says which ones it used; set
your own under **threshold** if you need to.

A scope shows what a logic analyzer cannot. The rising edges are round because only the pull-up resistors
pull the lines up, and small spikes mark where one side lets go of the line and the other takes over.

- **A decode full of nonsense?** SCL and SDA may be swapped. AWIC says so when it looks like it.
- **For a differential pair** such as CAN, put the second channel in the box after the minus sign.
- **Absolute voltages** are not calibrated on these oscilloscopes, so read them as approximate.

There is a dark theme as well, chosen at the top right:

![The same transfer in the dark theme](ui-guide/img/scope-i2c-dark.jpg)

## 7. Measure and analyze

**Measure** next to a channel gives frequency, period, duty cycle, pulse widths and the number of edges. It is
under **Channels & ranges** for a Single capture. In Live, press **Snapshot** first: it keeps the visible range
as a capture, and its Measure buttons are in the side panel.

![Measurements of D6 and D0 in the side panel](ui-guide/img/snapshot-measure.jpg)

The BUSY line (D6) comes 9.991 times a second and is high for 51.6 ms: that is how long a distance
measurement takes. The SPI clock (D0) runs at 333.3 kHz.

**Analyze** opens a picture of the capture in a new tab, to look at, save or share:

<img src="ui-guide/img/analyze-menu.jpg" alt="The Analyze menu: eye diagram, histogram, anomalies, open plot as image" width="262">

**Eye diagram** lays all periods on top of each other. This is the sensor's I²C clock from the oscilloscope:

![Eye diagram of the I²C clock with slowly rising edges](ui-guide/img/eye-i2c-clock.svg)

Nearly all edges fall on one line, so the clock is steady; the few faint curves are clock pulses that came
after a pause. The slow rise shows how weak the pull-ups are.

**Histogram** counts the distances between edges. This is the UART line:

![Histogram of the UART line's intervals](ui-guide/img/histogram-uart.svg)

The peaks are at 17.4, 26.0 and 34.7 µs: 2, 3 and 4 times 8.68 µs, the length of one bit at 115200 baud. That
is a way to find the speed of an unknown line.

**Anomalies** lists the periods that are longer or shorter than the rest, and where they are.

## 8. Terminal

The **Terminal** tab talks to serial ports, and to more than that.

**A serial port.** Choose it, check the speed under **Settings**, press **Open** and type. Here the board runs
the small command line:

![A serial session: help, id, distance and uptime with the board's answers](ui-guide/img/terminal-serial.jpg)

A session is shared: open the same port in a second browser and both see the same text. **×** closes your
view, **⏏** releases the port for other programs.

**A line without an adapter.** Choose **Decode a signal…**, pick the analyzer and set RX to D2. While a Live
recording runs, the text on that wire appears here as it is sent:

![Text decoded live from an analyzer channel](ui-guide/img/terminal-decode.jpg)

This works for I²C, SPI, CAN and 1-Wire as well, with one line per transfer.

The list also has the **SCPI console** and the **Server log**, which shows who switched, started or wrote
what.

## 9. USB ports

The **USB** tab shows the hubs and what is plugged into them.

![The USB tree with two hubs, the instruments and the boards](ui-guide/img/usb-tab.jpg)

On hubs that can switch their ports:

- the **switch** turns a port off and on;
- **Power-cycle** does both, for a board that hangs;
- **`>_`** opens the device's serial port in the Terminal;
- the **arrow** at the end of a row opens its details, where you can also name a port or lock it.

Ports that feed a hub, a keyboard, a disk or Bluetooth are locked by default. Still, make sure that
nothing is harmed when a port loses power.

## 10. Watch an AI agent work

An AI agent can do all this over [MCP](../README.md#using-awic-from-an-ai-agent). The **MCP** tab has the
settings to paste into VS Code or Claude Code, and logs every call.

![The MCP tab with the log of one session and the picture it received](ui-guide/img/mcp-tab.jpg)

This session surveyed the channels, waited for the next alarm, decoded the UART message just before it
(`#280 distance 86 mm`), took a snapshot, measured it and asked for a picture. The picture is in the log too.
(In this screenshot the server's address is replaced by an example.)

Agents and people use the same recordings. You can watch in the Graph tab what an agent records, and it can
search what you recorded.

## When something does not work

| You see | Try |
|---|---|
| *armed — waiting for the trigger* and nothing else | Is the channel right, and on a scope the level inside the signal? Without a trigger, a capture shows what is there. |
| A decode without results | Check the channels, and raise the sample rate if there are fewer than about four samples per bit. |
| An unused channel shows pulses | An open input picks up its neighbours. Untick it. |
| *recording #3 is gone* | Somebody deleted it, or the server was restarted. Press Start for a new one. |
| Text missing under the plot | Zoom in until there is room. The Plotly renderer (**Display**) does not draw decoded bytes; use WebGL2. |
| Too little room for the plot | **Panel** hides the side panel. |

What AWIC can do beyond the UI is in [FEATURES.md](FEATURES.md).
