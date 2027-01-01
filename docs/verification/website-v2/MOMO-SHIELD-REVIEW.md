# MOMO Shield security review

## Scope

Reviewed the website API, extraction and network guards, job storage, file delivery, Guardian access and dependency boundaries. Tests ran against a temporary local API. This is a focused code review and automated assessment. It does not establish that the service is free of vulnerabilities or replace an independent penetration test.

## Findings and changes

- Forwarded client addresses could be spoofed when an ingress appended to an existing header. The API now uses the rightmost valid address, ignores malformed forwarding data and applies a locked process-wide limit to expensive requests. Correct per-client identification still requires a trusted ingress that appends or replaces the header.
- The feed proxy did not share the inspect and download rate limits. It now rejects excess requests before URL resolution or network access.
- DASH checks based on byte patterns could miss XML declarations encoded as UTF-16. Parsing now forbids DTDs, entities and external references using defusedxml, and rejects protected manifests.
- The job root now rejects symlinks and checks ownership on POSIX. The container creates it with private permissions. The application still requires a trusted parent directory.
- A production smoke test previously accepted a WebM file named MP4. Output validation now checks the actual container and codec, and the smoke test probes and decodes the full downloaded file.

## Verification

- Backend unit tests 78 passed, including 8 adversarial Shield tests.
- Frontend tests 32 passed and production build passed.
- Local security smoke checks 16 of 16 passed.
- Gitleaks found no findings in scanned Git history, working tree or build.
- npm audit found 0 vulnerabilities. pip-audit found 0 vulnerabilities across 27 resolved packages at the time of the scan.
- Bandit reported 6 items. Five low-severity subprocess import or invocation warnings were reviewed against fixed executable argument lists. One medium-severity warning identifies the configurable temporary job directory, which now checks ownership and permissions and is pre-created privately in the container.
- A real authorized NASA silent visualization downloaded locally as H.264 MP4 and passed full decode. The observed inspection took 1,963 ms and queue acknowledgment took 17 ms. Source transfer measured 6.223 MB/s in this run. These are local API and source observations, with no claim about production throughput.

## Remaining boundaries

The global limit is per process and is not a distributed denial-of-service control. Proxy trust depends on the hosting ingress. Public source compatibility and production security depend on the deployed environment. Live release verification remains necessary after deployment.
