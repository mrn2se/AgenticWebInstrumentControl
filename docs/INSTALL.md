# Installing and configuring AWIC

The [install assistant](https://mrn2se.github.io/AgenticWebInstrumentControl/) writes all of these
commands for your setup, ready to paste. This page is the same by hand, with the reasons.

## What to download

AWIC runs on **Linux** on x86_64 and ARM, Raspberry Pi included. Each [GitHub
release](https://github.com/mrn2se/AgenticWebInstrumentControl/releases) carries one statically
linked executable per architecture with the web UI compiled in, so it needs no Rust, no Node and no
container:

| File | For |
|---|---|
| `awic-linux-x86_64` | 64-bit PCs and servers |
| `awic-linux-aarch64` | 64-bit ARM: Raspberry Pi 3/4/5 on a 64-bit OS, other ARM64 boards |
| `awic-linux-armv7` | 32-bit ARM: Raspberry Pi 2/3/4 on a 32-bit OS |

`uname -m` tells which one: `x86_64`, `aarch64`, or `armv7l`. To run AWIC in a container instead,
see [CONTAINER.md](CONTAINER.md); to build it yourself,
[DEVELOPMENT.md](DEVELOPMENT.md#7-building-and-running-from-source).

## 1. Packages

The firmware AWIC loads into the instruments, and a font for the labels in PNG views (Debian and
Ubuntu names):

```sh
sudo apt install sigrok-firmware-fx2lafw fonts-dejavu-core
```

`sigrok-firmware-fx2lafw` installs into `/usr/share/sigrok-firmware`. Without it, put the two `.fw`
files (`fx2lafw-saleae-logic.fw`, `fx2lafw-hantek-6022bl.fw`) into `/etc/awic/firmware`.

## 2. USB access without root

The udev rules give the `plugdev` group the instruments, the USB hubs and the hubs' port-power
switches. As they are, the rules open every matching instrument and every hub's port power on the
machine to the group. Use them only if you want that; otherwise adjust `99-awic.rules` to the
devices and hubs AWIC should reach:

```sh
curl -LO https://raw.githubusercontent.com/mrn2se/AgenticWebInstrumentControl/main/tools/udev/99-awic.rules
sudo cp 99-awic.rules /etc/udev/rules.d/ && sudo udevadm control --reload-rules && sudo udevadm trigger
sudo usermod -aG plugdev,dialout $USER   # then log out and back in, and replug the instruments
```

## 3. Download and run

The latest release (shown for x86_64; use your architecture's file from the table above). Or clone
the repository and build it from source
([DEVELOPMENT.md](DEVELOPMENT.md#7-building-and-running-from-source)).

```sh
mkdir awic && cd awic
curl -LO https://github.com/mrn2se/AgenticWebInstrumentControl/releases/latest/download/awic-linux-x86_64
chmod +x awic-linux-x86_64
./awic-linux-x86_64
```

Open <http://127.0.0.1:8080/>; [UI-GUIDE.md](UI-GUIDE.md) shows what to do there. SCPI listens on
port 5025. `--help` lists the options. Your USB port locks are kept across restarts in
`~/.local/state/awic` (or `$XDG_STATE_HOME/awic`). Distribute `THIRD-PARTY-LICENSES.txt` from the
release along with the executable.

## Run it as a service

The [demo page's install assistant](https://mrn2se.github.io/AgenticWebInstrumentControl/) writes
the commands for your choice of new install, update or uninstall, by hand or as a systemd service,
with or without the packages above and attestation checking. Its **Run demo** choice only downloads
the PC executable into an `awic` folder, as a hand install does, and starts it on the [virtual
bench](DEMOS.md#2-the-virtual-bench), with no packages, udev rules, group changes or service. The
service runs as its own unprivileged user in the `plugdev` and `dialout` groups, from
`/usr/local/bin/awic`, with its state in `/var/lib/awic`.

## Verify a download

Releases after v0.2.3 carry a GitHub build attestation, proving this repository's CI built the file:

```sh
gh attestation verify awic-linux-x86_64 --repo mrn2se/AgenticWebInstrumentControl
```

They also carry an attestation tying each executable to its SBOM. Add `--predicate-type
https://cyclonedx.org/bom` to check that one.

## Configuration

Every setting in [`config/awic.toml`](../config/awic.toml) (download it as a starting point) can be
given three ways. Each one overrides the ones above it:

1. **The config file:** `--config PATH`, else `$AWIC_CONFIG`, else `/etc/awic/awic.toml`. Without
   one, AWIC uses its defaults. A file named by `--config` or `AWIC_CONFIG` must exist.
2. **Environment variables:** `AWIC_<SECTION>__<KEY>`, e.g. `AWIC_SERVER__BIND=0.0.0.0:8080`. A
   variable that names no setting is logged as a warning.
3. **Server arguments:** `--set section.key=value` (repeatable), or `--bind ADDR` for
   `server.bind`. An unknown key is refused.

Values parse like TOML (`true`, `5025`, `[a, b]`), otherwise as a plain string:

```sh
./awic-linux-x86_64 --config awic.toml --set recorder.memory_mb=512
AWIC_AUTH__TOKEN=secret ./awic-linux-x86_64 --bind 0.0.0.0:8080
```

The server binds `127.0.0.1:8080` by default, reachable from this machine only. Read
[Security](SECURITY.md) before binding it to anything else.
