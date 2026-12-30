# Agentic Web Instrument Control (AWIC)

Browser, AI-agent and SCPI control for cheap USB bench instruments (oscilloscope, logic analyzer)
from one Rust server: native USB drivers, a vanilla-TypeScript web UI over WebSocket, an MCP server,
an SCPI socket, and USB hub port power switching.

> **First version, under development.** This is the first version of AWIC; it is still being
> developed and things will change. AWIC is developed entirely with
> [Claude Code](https://claude.com/claude-code).

**Status: in use on a real bench.** Logic analyzer, oscilloscope, decoders, live recorder, pattern
search, rendered views, MCP, SCPI and the terminal all work on hardware; a PSU module and export are
planned. Details in [docs/FEATURES.md](docs/FEATURES.md).
License: [MPL-2.0](LICENSE) — no GPL dependency.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/ui-guide/img/scope-i2c-dark.jpg">
  <img src="docs/ui-guide/img/scope-i2c.jpg" alt="An I²C transfer on the oscilloscope, clock and data, with the decoded bytes under the signals">
</picture>

*A distance sensor's I²C bus on a cheap USB oscilloscope, decoded.*

## What it does

| | |
|---|---|
| <img src="docs/ui-guide/img/uart-decode.jpg" alt="A UART line with the decoded characters under it"><br>**Capture and decode**: UART, I²C, SPI, CAN and 1-Wire, from the logic analyzer or the oscilloscope | <img src="docs/ui-guide/img/live-search.jpg" alt="A recording with the results of a pattern search"><br>**Record and search**: keep the history while signals run, then find the one event that matters |
| <img src="docs/ui-guide/img/mcp-tab.jpg" alt="The MCP tab with an agent's calls and a picture it received"><br>**Let an AI agent measure**: everything is there over MCP, and you can watch each call | <img src="docs/ui-guide/img/usb-tab.jpg" alt="The USB tree with a power switch for each port"><br>**Switch USB power**: power-cycle a stuck board, per hub port, with locks for what must stay on |

The **[web UI guide](docs/UI-GUIDE.md)** goes through all of it on a real board, picture by picture;
[docs/FEATURES.md](docs/FEATURES.md) is the full list.

## Try it first, no hardware needed

- **[Web demo](https://mrn2se.github.io/AgenticWebInstrumentControl/)**: the real web UI on a
  simulated bench, in your browser, with a scripted AI-agent session to watch. Nothing to install;
  the same page gives you the install commands for your setup.
- **Virtual bench**: the real server ([install](#install)), started with
  `./awic-linux-x86_64 --sim --set backends.native=false`, runs a simulated board under test with
  virtual instruments clipped onto its test points: a console you can type into, a sensor bus, a 555
  timer, an unmarked chip to identify, and faults to hunt down. Open the **Bench** tab, or connect
  your own AI agent over MCP.
- **[Example reports](example-report/README.md)**: what an agent and a person found with AWIC on a
  real bench.

All three are explained in **[docs/DEMOS.md](docs/DEMOS.md)**.

## Install

AWIC runs on **Linux** on x86_64 and ARM, Raspberry Pi included, as one executable with the web UI
inside. This downloads the latest release into a folder `awic` and starts it:

```sh
f=awic-linux-$(uname -m) && mkdir -p awic && cd awic && curl -fLO "https://github.com/mrn2se/AgenticWebInstrumentControl/releases/latest/download/$f" && chmod +x "$f" && "./$f"
```

Then open <http://127.0.0.1:8080/>; the [web UI guide](docs/UI-GUIDE.md) shows what to do there. On a
32-bit Raspberry Pi OS, begin the line with `f=awic-linux-armv7`.

**Real instruments need two more things**: their firmware package and USB access for your user. The
**[install assistant](https://mrn2se.github.io/AgenticWebInstrumentControl/)** writes the commands for
that. It also sets AWIC up as a systemd service, checks the download's build attestation, updates and
uninstalls.

By hand, step by step, and all about the settings: **[docs/INSTALL.md](docs/INSTALL.md)**. In a
container: [docs/CONTAINER.md](docs/CONTAINER.md). From source:
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#7-building-and-running-from-source).

AWIC listens on this machine only. Read [Security](#security) before you change that.

## Hardware

- **Logic analyzer**: the common 8-channel, 24 MHz USB analyzers with a Cypress FX2, up to 16 MHz.
- **Oscilloscope**: FX2-based 2-channel USB oscilloscopes, up to 16 MHz.

AWIC has its own native drivers and loads the open firmware of [sigrok](https://sigrok.org). Which
models these are, their USB IDs and limits: [docs/HARDWARE.md](docs/HARDWARE.md).

## Using AWIC from an AI agent

Point any MCP client at a running server:

```json
{ "mcpServers": { "awic": { "url": "http://127.0.0.1:8080/mcp" } } }
```

The **MCP** tab has the settings to paste into VS Code or Claude Code. Tokens, stdio and an example
session: [docs/MCP.md](docs/MCP.md). An agent also gets pictures with the numbers behind them, such as
eye diagrams and histograms: [docs/VIEWS.md](docs/VIEWS.md).

## Using AWIC from scripts and VISA clients

An SCPI socket on port 5025 works with pyvisa and other VISA stacks, without a special driver:
[docs/SCPI.md](docs/SCPI.md).

## Security

**AWIC has close to no security features, by the nature of the project.** It hands control of
physical hardware to whoever reaches it: a browser, a script or an AI agent. You are responsible for
where and how it runs.

- **Network.** There is no authentication by default and no encryption. Keep the default `127.0.0.1`
  bind, or bind only to a network you trust. **Never expose AWIC on an unprotected network or the
  internet.** The optional token is sent in clear text and does not cover SCPI.
- **Hardware.** AWIC switches USB power and writes to serial ports, also when an AI agent decides to.
  Make sure nothing on the bench can be damaged, or do damage, when that happens. The measurements are
  not calibrated.

**Read [docs/SECURITY.md](docs/SECURITY.md) before you use it on a network**: what the token covers,
what runs with which rights, and how releases are built. Report security problems privately through
[GitHub's form](https://github.com/mrn2se/AgenticWebInstrumentControl/security/advisories/new), not in
a public issue.

## No warranty

AWIC is provided **"as is", without warranty of any kind**, express or implied, including fitness
for a particular purpose, as stated in sections 6 and 7 of the [MPL-2.0](LICENSE). You use it at
your own risk; the authors are not liable for damage to hardware, devices under test, data or
anything else that results from its use.

## Documentation

| | |
|---|---|
| [docs/UI-GUIDE.md](docs/UI-GUIDE.md) | The web UI by example, with screenshots: capture, decode, trigger, record, search, measure |
| [docs/INSTALL.md](docs/INSTALL.md) | Installing by hand, as a service, checking a download, all ways to configure |
| [docs/FEATURES.md](docs/FEATURES.md) | What AWIC does, what is partial, what is planned |
| [docs/HARDWARE.md](docs/HARDWARE.md) | Supported instruments, their USB IDs, rates and limits |
| [docs/MCP.md](docs/MCP.md) | AI agents: connecting over HTTP or stdio, an example session |
| [docs/VIEWS.md](docs/VIEWS.md) | Rendered pictures: waveform, eye diagram, histogram, anomalies |
| [docs/SCPI.md](docs/SCPI.md) | SCPI from pyvisa, channel numbering |
| [docs/SECURITY.md](docs/SECURITY.md) | What is protected, what is not, how releases are built |
| [docs/DEMOS.md](docs/DEMOS.md) | The web demo, the virtual bench and the example reports |
| [docs/SPECIFICATION.md](docs/SPECIFICATION.md) | How it works: drivers, recorder, protocol, decoders, views, MCP, SCPI; the design decisions (§15) |
| [docs/CONTAINER.md](docs/CONTAINER.md) | Building and running the container image |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Building from source, code conventions, crate layout, tests, releases |
| [example-report/](example-report/README.md) | Example: a live bench surveyed over MCP, with server-rendered views and MCP tab screenshots |
| [tools/](tools/README.md) | Helper scripts outside the server: container runners, udev rules, VISA check, license notices |
