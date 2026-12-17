# Development

How to run K-SSO (KAuth) locally, check a change and deploy it. For the product overview see the [README](../README.md).

## Requirements

- Node.js 24.15 or later within 24.x (`api/.nvmrc` pins 24).
- A MongoDB **replica set**. Transactions need one. The examples use `rs0` on port 27017.

## Set up

```bash
npm --prefix api ci
npm --prefix app ci
```

Create `api/.env` from the example, then point it at your replica set:

```bash
cp api/.env.example api/.env
```

Provision local keys. This writes private files to `api/.secrets/`, which is ignored by git:

```bash
cd api && node scripts/provision-local-env.mjs
```

Build, apply migrations and register the portal client. Use your own database name in place of `ksso_development`:

```bash
cd api
npm run build
npm run operator -- db:status
npm run operator -- db:migrate --confirm-database ksso_development
npm run operator -- portal:provision --confirm-database ksso_development
```

The portal client stores the public origin. Use a different database for each origin (local and production) or the API refuses to start.

## Run

```bash
npm run dev
```

This starts the API, the mail worker and the Vite app. Open the origin printed by the script (`http://localhost:5173` by default). The API reports readiness at `/api/v1/health/ready`.

## Check

```bash
npm --prefix api run lint
npm --prefix api test
npm --prefix app run lint
npm run build
```

Integration, end-to-end and browser suites are described in the [API guide](../api/README.md#testing).

## Deploy with Docker

`deploy/` builds one image that runs the API (which also serves the built portal) and the mail worker. It publishes no host port, so put it behind your own reverse proxy or tunnel and send traffic to `ksso-api:3011`.

```bash
docker build -f deploy/Dockerfile -t ksso:latest .
```

On the server, next to `deploy/docker-compose.yml`, keep two things that are never committed:

- `.env` with the production settings. Set `NODE_ENV=production`, `HOST=0.0.0.0`, `KSSO_PUBLIC_ORIGIN`, `KSSO_ISSUER` (the origin plus `/oidc`), `KSSO_STATIC_ROOT=/app/web`, `KSSO_TRUST_PROXY` to the proxy network and `KSSO_PASSWORD_BLOCKLIST_FILE`. Production also requires TLS to MongoDB and SMTP.
- `secrets/` with the key files, mounted read-only at `/run/ksso-secrets`.

Then start it:

```bash
docker compose up -d --no-build
```

Operator commands such as `db:status` and `portal:status` run inside the same image. See [operator commands](13-operator-commands.md) and [operations](09-operations.md).

`deploy.sh` is the earlier systemd based tool. It targets a different server layout, so check [its guide](27-vm-deploy-tool.md) before using it.
