# Supported hardware

AWIC drives typical low-cost USB instruments that [sigrok](https://sigrok.org) also supports, with
its own native drivers. It loads the same open firmware sigrok uses, from the
`sigrok-firmware-fx2lafw` package.

| Device | Supported models | ID | Confirmed |
|---|---|---|---|
| Logic analyzer | The common 8-channel, 24 MHz USB logic analyzers built on a Cypress FX2 and run with sigrok's fx2lafw firmware | `0925:3881` | 8 ch, D0-D7, up to 16 MHz (24 MHz is not offered: it stalls too often on a shared USB bus) |
| Oscilloscope | FX2-based 2-channel USB oscilloscopes that take sigrok's fx2lafw-derived firmware | `04b4:602a` → `1d50:608e` | 2 ch, 16/8/4/1 MHz, 500/200/100 kHz (16 MHz can lose samples; 48/30/24 MHz exceed what USB sustains and are refused) |

Which models these are: sigrok's device notes, under
[fx2lafw](https://github.com/miek/libsigrok/blob/master/README.devices#L40) for the logic
analyzers and [hantek-6xxx](https://github.com/miek/libsigrok/blob/master/README.devices#L44) for
the oscilloscopes, and the sigrok wiki's [fx2lafw](https://sigrok.org/wiki/Fx2lafw) and
[supported hardware](https://sigrok.org/wiki/Supported_hardware#Oscilloscopes) pages.

Some of these oscilloscopes also have a logic-analyzer mode, chosen with a physical switch. In logic
mode the oscilloscope appears as `0925:3881`, **the same ID as the standalone logic analyzer**, and
AWIC drives it as one. So AWIC identifies devices by USB bus path, never by VID:PID.
