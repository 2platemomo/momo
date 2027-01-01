# Security

Report suspected vulnerabilities privately through the repository's [Security tab](https://github.com/2platemomo/momo/security) when private reporting is available. Avoid posting credentials, sensitive URLs or exploit details in public issues.

## Trust boundaries

- Treat submitted URLs, redirects, DNS answers, manifests, filenames and metadata as untrusted.
- The API validates public destinations at socket resolution and restricts extractor network handlers. Never disable these controls on a public deployment.
- Job directories and filenames are server-controlled. The API bounds concurrency, request rates, storage and job lifetime.
- Keep the server API key and Guardian key in the hosting secret manager. Never use a `VITE_` variable for a secret.
- A user-entered backend key is held in page memory. Use only a key intended for that backend and browser client. Changing the backend URL clears the key.

## Deployment safeguards

Set a specific CORS allowlist, use HTTPS, limit filesystem permissions and monitor disk use. A public anonymous instance needs infrastructure-level abuse controls and capacity limits. CORS alone does not authorize requests. Review provider terms and content permissions before enabling integrations.

The backend's authenticated health response and file tokens are retained when an API key is configured. Configure host health checks accordingly. Do not publish private credentials to make monitoring work.

## Verification

Run the unit tests, `scripts/web-api-smoke.py` and `scripts/security-audit.py`. The latter accepts paths to Gitleaks and pip-audit. See the website release verification report for scope, findings and limitations.

## Request and storage controls

Enable forwarded headers only behind a trusted ingress that appends or replaces the client address. The API uses the rightmost address and applies a process-wide limit to expensive inspect, download and feed requests as well as per-client limits. Configure `MOMO_GLOBAL_RATE_LIMIT_PER_MIN` for the instance capacity. Setting `MOMO_RATE_LIMIT_PER_MIN=0` disables these limits and is intended only for local testing. Protect the ingress against distributed abuse across replicas.

The job directory must be owned by the service account and private. DASH manifests are parsed with DTDs, entities and external references forbidden. Protected media remains unsupported.
