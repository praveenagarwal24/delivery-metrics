# delivery-metrics

Spyne Delivery Metrics dashboard.

## What this is

- **Type B** — a long-running web server (a container on ECS Fargate behind a
  load balancer). The dashboard itself is a static single-page app
  (`public/index.html` + `public/engine-360.js` + `public/config.json` +
  `public/access.json`), but it is wrapped in a minimal Express server
  (`server.js`) because every internal Spyne app must enforce a server-side
  Google sign-in and expose an unauthenticated `/health` — neither of which
  static hosting can do on its own. The provided CI build/deploy files build and
  push a Docker image to ECR and deploy a container, which is ECS Fargate, not
  S3+CloudFront.

## Running on Spyne AWS

- Runs on **Spyne's own AWS** as a container (ECS Fargate), served at
  **https://delivery-metrics.spyne.ai**.
- The pipeline **builds from the `aws-prod` branch**.
- Listens on `PORT` (default `3000`), bound to `0.0.0.0`.

## Configuration

- **All runtime config comes from one env var, `APP_SECRETS`** — a JSON string,
  parsed once at startup. The app fails fast at boot naming any missing key.
- Required keys (names only; the values live only in AWS, never in the code):
  `CLIENT_ID`, `CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, `GOOGLE_ALLOWED_DOMAIN`,
  `AUTH_SECRET`.
- Optional keys: `NAME` (the service name reported by `/health`),
  `ALLOWED_EMAILS` (comma-separated; when set, only those addresses may sign in),
  `PORT`.
- `public/config.json` is the separate, non-secret **client** runtime config the
  browser app reads (public Google client id, cost settings). It is not a secret
  and is unrelated to `APP_SECRETS`.

## Auth

- **Sign-in is required on every route except `/health` and the auth callback
  routes** (`/api/auth/login`, `/api/auth/callback/google`, `/api/auth/logout`).
- By default any `@spyne.ai` account with a verified email may sign in. If
  `ALLOWED_EMAILS` is set in `APP_SECRETS`, the signed-in address must be on it.
- `/health` returns `{ status, service, timestamp }`, is reachable without
  signing in, and never redirects.
