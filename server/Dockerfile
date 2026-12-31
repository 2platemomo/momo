FROM node:22-bookworm-slim AS js-runtime

FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg aria2 ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=js-runtime /usr/local/bin/node /usr/local/bin/node
RUN node --version && useradd -m -u 1000 momo
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY main.py inspect_worker.py ./

ENV MOMO_WORK_DIR=/tmp/momo-jobs
EXPOSE 8080
USER momo

CMD ["sh", "-c", "exec uvicorn main:app --no-access-log --host 0.0.0.0 --port ${PORT:-8080}"]
