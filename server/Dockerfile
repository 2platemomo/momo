FROM node:22-bookworm-slim AS js-runtime

FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*

COPY --from=js-runtime /usr/local/bin/node /usr/local/bin/node
RUN node --version && useradd -m -u 1000 momo && mkdir -m 0700 /tmp/momo-jobs && chown momo:momo /tmp/momo-jobs
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY main.py momo_native.py inspect_worker.py extractor_routing.py network_guard.py media_pipeline.py guarded_downloader.py public_cache.py diagnostics.py adguard_dns.py transfer_metrics.py healthcheck.py request_limits.py guardian.py guardian_probe.py ./

ENV MOMO_WORK_DIR=/tmp/momo-jobs
EXPOSE 8080
USER momo
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD ["python", "healthcheck.py"]

CMD ["sh", "-c", "exec uvicorn main:app --no-proxy-headers --no-access-log --host 0.0.0.0 --port ${PORT:-8080}"]
