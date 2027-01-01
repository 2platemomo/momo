# MOMO API

The website uses the FastAPI service in this directory for media inspection, processing and delivery.

## Docker

Build from this directory and configure allowed origins in the host environment.

```sh
docker build -t momo-api ./server
docker run --rm -p 127.0.0.1:8080:8080 -e MOMO_ALLOWED_ORIGINS=http://127.0.0.1:5174 momo-api
```

For production use HTTPS, a specific origin allowlist and resource limits. The root render.yaml provides a Render blueprint. Keep MOMO_API_KEY and MOMO_GUARDIAN_KEY in the host secret manager. See [SECURITY.md](../SECURITY.md) and [Guardian](../docs/guardian.md).

## Tests

```sh
python -m pip install -r server/requirements.txt
python -m unittest discover -s server -p "test_*.py"
```
