# Views an agent (or a person) can look at

`render_view` over MCP, `GET /api/render` in a browser and the Graph tab's **Analyze** menu go
through one server-side renderer, so the picture a person shares and the picture an agent receives
are the same:

```
GET /api/render?capture=capture://...&kind=eye&channels=0
```

| `kind` | Shows | Answers |
|---|---|---|
| `waveform` | amplitude against time, every column the min/max of the samples behind it | where in a capture something happens |
| `eye` | every period of one channel folded and shaded by density | how repeatable the signal is — jitter, overshoot, a slow edge |
| `histogram` | the distribution of interval lengths on a log axis, with populations named | what the signal *normally* does, and what else is in there |
| `anomalies` | the intervals that do not fit, and where they are | which timestamps are worth looking at |

Every view returns its numbers as well as the picture, plus `findings` located in time. One second
of an SSD1306's I²C clock — 21 046 periods, recorded at 24 MS/s before AWIC limited the analyzer to
16 — comes back as five lines:

```
population_1  1.13 us  99.4 %   the clock
population_2  5.42 us   0.6 %   held longer between bytes and at the ACK
population_3  7.67 us   0.0 %
population_4  9.85 us   0.0 %
population_5   471 ms   0.0 %   the gap between display frames
```
