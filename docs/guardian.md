# MOMO Guardian

Guardian records bounded, in-process aggregates for fixed component and outcome
names. It does not accept URLs, filenames, credentials or raw logs. It reports
latency histogram upper bounds, cache counts, repeated-failure incidents,
sample-qualified latency regressions and process resource estimates. Counters,
incidents and AI budgets reset on process restart and are not shared across replicas.
The disabled switch is `MOMO_GUARDIAN_ENABLED=false`. Downloads continue when
recording fails or Guardian is disabled.

Set a randomly generated `MOMO_GUARDIAN_KEY` of at least 32 characters on the
backend to enable owner access. Keep it in the hosting secret store. The owner
view sends the key in the Authorization header over HTTPS, or loopback HTTP for
local development. It retains the key in page memory only. The owner endpoints
are unavailable when the key is missing or Guardian is disabled.

The optional local AI action is disabled by default. An owner can explicitly
configure `MOMO_GUARDIAN_AI_ENABLED=true` and `MOMO_GUARDIAN_AI_MODEL` for an
already installed local Ollama model. Each owner-initiated analysis sends only
fixed incident categories to `127.0.0.1:11434`, with redirects and proxies
disabled. It reserves up to 256 output tokens per request, at most four requests
per process per day. No model is downloaded and no generated instruction is
executed. A cached analysis is reused for the same incident. The owner remains
responsible for reviewing suggestions. No external AI service, automatic code
changes, GitHub issues or deployment actions are enabled.

The circuit state is advisory until explicitly integrated with a particular
optional provider operation. Avoid using a component-wide circuit to block
unrelated sources or core downloads. A successful observation closes it.
