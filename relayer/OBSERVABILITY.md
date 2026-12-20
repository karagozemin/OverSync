# Relayer observability

The relayer's JSON `GET /metrics` response includes `gasFeeTrends`, alongside
the health metrics and relay-submission counters. This is operational
telemetry; it does not change gas prices used for quotes or transactions.

`gasFeeTrends.standard` and `.priority` summarize valid integer fee samples from
the gas tracker over the trailing five minutes. The tracker keeps at most 100
samples and replaces an observation if it has the same timestamp as an
existing sample. Fee values and statistics are decimal strings so large values
remain exact.

Each fee summary has a `sampleCount`, `median`, nearest-rank 95th
`highPercentile`, `freshestSampleAt` (Unix milliseconds), `sampleAgeMs`,
`freshness`, and `sufficientData`. Median and high percentile are `null` until
three valid samples are available. Freshness is `fresh` through 60 seconds,
`stale` after that, or `unavailable` when the window contains no samples.

See [`examples/relayer-gas-fee-trends.example.json`](examples/relayer-gas-fee-trends.example.json)
for a representative response fragment.
