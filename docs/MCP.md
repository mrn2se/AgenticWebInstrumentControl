# Using AWIC from an AI agent

AWIC exposes an [MCP](https://modelcontextprotocol.io) server alongside the web UI and the SCPI
socket — the same core, the same port protection, the same mutation log (every agent action shows
up in the web UI's `log` terminal with its origin). Tools cover discovery, USB port power, captures,
measurements, decoding, rendered views, the recorder's pattern search and wait, and serial ports;
`tools/list` is the full catalog, with units, limits and an example in every description.

The web UI's **MCP** tab shows the endpoint, the settings to paste into VS Code or Claude Code, the
sessions connected, and a live log of every MCP request and response, including the pictures
`render_view` sent.

**HTTP.** Point any client that speaks Streamable HTTP at `http://<host>:8080/mcp`. With
`[auth] token` set, send it as `Authorization: Bearer <token>`:

```json
{
  "mcpServers": {
    "awic": {
      "url": "http://192.168.1.50:8080/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

**stdio.** `awic mcp-stdio` is a proxy in the same binary: newline-delimited JSON-RPC on
stdin/stdout, forwarded to a running server's `/mcp`:

```json
{
  "mcpServers": {
    "awic": {
      "command": "/path/to/awic",
      "args": ["mcp-stdio", "--url", "http://127.0.0.1:8080/mcp"],
      "env": { "AWIC_MCP_TOKEN": "<token if set>" }
    }
  }
}
```

(`AWIC_MCP_URL` works in place of `--url`.)

A typical session — find something in a live signal without pulling raw samples over the wire:

```jsonc
list_instruments()
// -> { "devices": [{ "id": "3-3.4.1.1", "label": "...", "capabilities": [{"kind":"digital", ...}] }] }
start_recording({ "device": "3-3.4.1.1", "rate_hz": 1000000, "channels": [0] })
// -> { "rec": 1, "cfg": { "rate_hz": 1000000, "continuous": true, ... } }
search_pattern({ "rec": 1, "pattern": "D0 f=2k 1010", "max_matches": 16 })
// -> { "matches": [{ "t_s": 0.000345, "sample": 345 }, { "t_s": 0.002345, ... }], "truncated": false }
snapshot_recording({ "rec": 1, "t0_s": 0.000345, "t1_s": 0.010345 })
// -> { "capture": "capture://..." }
measure({ "capture": "capture://...", "channel": 0, "measurements": ["frequency"] })
// -> { "results": [{ "kind": "frequency", "value": 1000.0, "unit": "Hz" }] }
stop_recording({ "rec": 1 })
delete_recording({ "rec": 1 })   // frees its memory; snapshots are kept
```
