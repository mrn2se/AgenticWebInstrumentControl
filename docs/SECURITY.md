# Security

**AWIC has close to no security features, by the nature of the project.** It is a bench tool that
hands control of physical hardware to whoever reaches it — a browser, a script or an AI agent. You
are responsible for where and how it runs.

- **Network.** Anyone who reaches port 8080 or 5025 can switch USB power, drive the instruments and
  write to serial ports. There is no authentication by default, no encryption (plain HTTP, plain
  TCP for SCPI) and no user management. Keep the default `127.0.0.1` bind, or bind only to a
  network you trust. **Never expose AWIC on an unprotected network or the internet.** The optional
  `[auth] token` is a shared secret sent in clear text; it keeps out casual access, not an attacker
  on the same network. It covers the web UI, its API and `/mcp`, **not SCPI**, which has no way to
  send one: with a token set, port 5025 stays on this machine unless you open it with
  `[server] scpi_host`. A browser asks for the token once, or takes it from `http://<host>:8080/?token=<token>`.
  `/ws` and `/mcp` refuse requests from foreign browser origins and the SCPI port refuses HTTP, so a
  web page you visit cannot drive the bench, but that is not authentication either. Without a token
  the UI works under an IP address or a local name (`bench`, `bench.local`, `bench.lan`); list any
  other name in `[server] allowed_origins`.
- **Hardware safety.** AWIC switches USB port power and writes to whatever is attached, also when an
  AI agent decides to. Port protection (ports that feed a hub, a keyboard, a disk or Bluetooth are
  locked by default) reduces mistakes; it does not make it safe. Make sure nothing on the bench can be damaged,
  or do damage, when a port is switched off or on, a device is reset, or a serial port receives
  unexpected data. Do not connect AWIC to equipment where that matters. The instruments are hobby
  grade and the measurements are not calibrated.
- **What runs.** The server runs with your user's rights and, with the udev rules, can write to the
  USB devices and hub ports the rules name. The firmware it loads into the instruments is executed
  by them; it comes from the Debian package or your own `/etc/awic/firmware`. AWIC downloads nothing.
- **Dependencies.** The release is built by GitHub Actions from the tagged source. Every Rust crate
  and npm package comes from crates.io and the npm registry at the exact version recorded in
  `Cargo.lock` and `web/package-lock.json`, built with `--locked`/`npm ci`, and listed with its
  license in the release's SBOMs (`*.cdx.json`) and `THIRD-PARTY-LICENSES.txt`. A release is only
  built when `cargo audit` and `npm audit` report no known advisory and every npm package's
  registry signature verifies ([DEVELOPMENT.md](DEVELOPMENT.md#6-releases)). This rules
  out known problems, not unknown ones.

Report security problems privately through
[GitHub's vulnerability report form](https://github.com/mrn2se/AgenticWebInstrumentControl/security/advisories/new),
not in a public issue.
