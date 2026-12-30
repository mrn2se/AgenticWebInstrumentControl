# Using AWIC from a VISA client

The SCPI socket (TCP **5025**) is driveable from any standard VISA stack — no AWIC-specific client
code, no NI-VISA install:

```python
import pyvisa
instr = pyvisa.ResourceManager("@py").open_resource("TCPIP::<host>::5025::SOCKET")
instr.read_termination = "\n"          # the write side can stay at pyvisa's default "\r\n"
print(instr.query("*IDN?"))            # AWIC,awic,0,<version>
print(instr.query("INST:CAT?"))        # "3-3.4.2","3-3.4.1.1"
instr.write('INST:SEL "3-3.4.2"')
instr.write("ACQ:RATE 8E6; :ACQ:CHAN (@1); :ACQ:RANG 2.5; :ACQ:SAMP 100000")
instr.write("SYST:COMM:ERR:INL ON")    # so a failed query answers instead of timing out
print(instr.query("ACQ:STAR"))         # capture://...
print(instr.query("MEAS:FREQ? CH1"))   # 1.0002E+3
```

**Channel numbers start at 1 in SCPI**, for digital channels too: `(@1)` and `CH1` are D0 on the logic
analyzer and CH1 on the oscilloscope. MCP tools and `/api/render` count from 0 (D0 and CH1 are both
`0`). Patterns use the names on the instrument (`D0`, `CH1`) everywhere.

The IEEE 488.2 mandatory command set and SCPI-99's required subsystems are all there, so a generic
driver's startup sequence works as written. [tools/visa](../tools/visa/README.md) checks conformance
against a live server.
