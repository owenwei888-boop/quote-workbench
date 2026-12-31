# Security Policy

## Supported versions

Security fixes are provided for the latest released version. The current release is **v0.25.1**.

## Reporting a vulnerability

Please do not open a public issue containing exploit details, credentials, customer data or private deployment information. Use the repository hosting platform's private vulnerability reporting channel, or contact the maintainer through the private contact method listed on the repository profile. Include the affected version, a concise reproduction path and the security impact you observed. We will acknowledge the report, assess severity privately and coordinate a fix before public disclosure.

## Production deployment checklist

- **Disable demo data.** Set `QW_SEED_DEMO=0` before the first production start. Run `QW_SEED_DEMO=0 npm run db:migrate` for schema-only migration on a fresh database; no demo accounts or sample business data are written. The server then requires `QW_ADMIN_EMAIL` and a strong `QW_ADMIN_PASSWORD` (at least 8 characters) to create the first administrator.
- **Use a strong session secret.** Set `QW_SESSION_SECRET` to at least 32 random characters (for example `openssl rand -hex 32`). Placeholder strings such as `CHANGE_ME*`, short secrets and repeated values are rejected at startup. The same secret derives encryption keys for stored SMTP, AI, WhatsApp and Feishu credentials; rotating it invalidates sessions and existing encrypted credentials.
- **Protect the database and uploads.** Restrict filesystem access to `data/`, keep backups encrypted/access-controlled and never expose SQLite files through the web server. Download endpoints return `private, no-store` and `nosniff` headers; do not proxy them through a cache that strips these headers.
- **TLS for SMTP.** Certificate verification is enabled by default for personal and system SMTP. Do not set `QW_SMTP_ALLOW_INSECURE_TLS=1` unless a trusted internal relay requires it, and never use it with a public mail provider.
- **Outbound request protection.** SMTP hosts, site probe URLs, AI base URLs, WhatsApp Graph/relay/media URLs and Feishu webhooks are validated against loopback, private networks, link-local/cloud metadata addresses and disallowed protocols. DNS results and redirect targets are checked where supported; redirects that would forward credentials are rejected. Set `QW_ALLOW_PRIVATE_OUTBOUND=1` only for local Mock servers or E2E tests, never in production.
- **Reverse proxy trust.** `X-Forwarded-For` is ignored unless `QW_TRUST_PROXY=1`. Enable it only when the app is reachable solely through a trusted reverse proxy that overwrites the forwarded client address. Login and share-password unlock failures are rate limited per account/link and client IP, and the WhatsApp webhook rejects payloads above 1 MB.
- **Least privilege.** Only super administrators may manage accounts or API keys carrying higher permissions or data scope. Non-super administrators cannot modify, disable or reset passwords of accounts above their own permissions/data scope, or bind API keys to such owners. Roles and API keys should be reviewed periodically.
- **Credential handling.** Stored SMTP passwords, AI keys, WhatsApp credentials, proxy URLs and Feishu webhook/signing secrets are encrypted with AES-256-GCM; API responses return presence flags and masks only. Avoid placing credentials in URLs, logs, screenshots or issue reports.
- **Public share pages.** Shared pages are served with a restrictive Content Security Policy, no-referrer policy, `nosniff` and HTML escaping for document metadata. Treat share links as secrets and revoke links that may have leaked.
- **Backup email.** `scripts/backup-email.mjs` now requires an explicit recipient through `QW_BACKUP_EMAIL_TO` or the saved system SMTP backup address and fails closed if neither is configured.
