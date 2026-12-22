# Fieldnote — Website Audit & Lead Follow-up

A prototype for **Application A** in the supplied practical-test brief. The frontend and backend are separate folders and run as separate Node.js processes. The backend uses Node.js built-ins, the official MongoDB Node.js driver, and MongoDB Atlas (or another MongoDB deployment).

## Requirements

- Node.js 24 or newer
- MongoDB Atlas cluster or a reachable MongoDB server
- Internet access for the Tailwind CDN, Google Fonts, and audits of public websites

## Run locally

From the project root, create `.env` from the example only if you do not already have a configured `.env`:

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

Put the primary `.env` beside `package.json` in the project root. The backend also supports `Backend/.env` as a fallback; when both exist, root `.env` wins. The backend resolves these paths relative to `Backend/main.js`, not the terminal's current directory. Configure MongoDB and SkipCash in the server environment as documented below. Keep `.env` private; it is excluded by `.gitignore`.

Install dependencies and, in two terminals, start the services:

```powershell
npm install
npm run start:api
npm run start:frontend
```

Open <http://localhost:5173>. The API listens at <http://localhost:3001> and is also available through the frontend's same-origin `/api` proxy, for example <http://localhost:5173/api/health>. The API connects to the configured MongoDB database at startup and creates its indexes automatically. In Atlas, select that database (default `fieldnote`), open the `audits` collection, and refresh. Audit records, WhatsApp attempts, and payments are stored in the `audits`, `whatsapp_attempts`, and `payments` collections.

To insert one fictional audit record into an empty database, run:

```powershell
npm run seed
```

Seed record: `https://example.com/`, lead `Avery Sample`, fictional email and phone, no WhatsApp opt-in, completed audit. The seed command does not contact the website or send a WhatsApp message; it skips seeding if that sample audit already exists. Alternatively, submit an organizer-provided public test URL and lead in the form.

To run tests:

```powershell
npm test
```

The GitHub Actions workflow at `.github/workflows/ci.yml` installs dependencies and runs this test command on pushes and pull requests. The tests use an in-memory store and do not require Atlas credentials. Remote CI has not been run from this local workspace.

## Deploy to Vercel

The root `vercel.json` deploys `Frontend/` as static files and routes `/api/*` to a Node.js function. From the project root, deploy with the Vercel CLI (`npx vercel`, then `npx vercel --prod`) or import the repository in Vercel. Vercel uses the root `package.json` and lockfile to install the MongoDB driver.

Add these server-side environment variables in Vercel Project Settings before deploying. Vercel does not automatically upload or read your local `.env` file:

- `MONGODB_URI` and `MONGODB_DB`
- `WHATSAPP_MODE`, `WHATSAPP_API_VERSION`, `WHATSAPP_TOKEN`, and `PHONE_NUMBER_ID`
- `SKIPCASH_ENVIRONMENT=sandbox`, `SKIPCASH_KEY_ID`, `SKIPCASH_SECRET_KEY`, `SKIPCASH_CLIENT_ID`, `SKIPCASH_WEBHOOK_KEY`, `SKIPCASH_SANDBOX_URL`, and `PUBLIC_APP_URL`
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_SENDER_NAME`, `SMTP_ADMIN_API_KEY`, and optionally `EMAIL_FOLLOWUP_ALLOWED_IPS`

Do not upload `.env` to source control or expose secrets in frontend variables. Allow the Vercel function to connect to MongoDB Atlas using an appropriate network-access configuration and a least-privilege database user. The local two-terminal server commands are for development only.

## What it does

- Fetches a public HTTP(S) page server-side and reports final URL, HTTP status, title, meta description, canonical URL, first H1, and Open Graph title/description. Missing fields are shown as “Not found.”
- Saves audit successes and fetch failures in MongoDB. The history list opens the persisted details.
- Captures a lead, email address, and international phone number. WhatsApp follow-up requires a separate explicit opt-in and an explicit send action.
- Supports explicit email follow-ups from a composition modal. SMTP credentials remain server-side; successful SMTP acceptance is recorded as submitted, not delivered.
- Prevents duplicate WhatsApp sends. Mock attempts may be promoted to one live attempt after WhatsApp Cloud API credentials are configured.
- Shows the fixed-price extended audit offer (QAR 49), redirects to SkipCash's hosted sandbox checkout, and verifies payment state with the provider.
- Provides one LinkedIn post and one WhatsApp follow-up draft. Each draft names its audience, call to action, and metric; neither draft is sent automatically.
- Uses Tailwind utility classes and a warm nude/sand, clay, and olive palette.

## Provider modes and blockers

### WhatsApp Cloud API

`WHATSAPP_MODE=mock` is the default; mock attempts are recorded but do not contact WhatsApp. For live sends, set `WHATSAPP_MODE=live` and configure `WHATSAPP_TOKEN` and `PHONE_NUMBER_ID` in the server `.env` or Vercel Project Settings. Get these values from your Meta WhatsApp Business Platform setup and keep them server-side. The sender defaults to Graph API `v27.0`; set `WHATSAPP_API_VERSION` to a supported version when Meta updates its API. Live follow-ups require the lead's explicit WhatsApp opt-in and a deliberate send action. A mock attempt can be promoted to one live attempt; accepted or failed live attempts are not automatically retried to avoid duplicate messages.

The current sender uses a free-form text message. WhatsApp allows free-form business replies only within its customer-service window; outside that window, Meta requires an approved message template. Update the message payload in `Backend/watsapp.js` to use your approved template if your follow-ups are sent outside that window. See Meta's [Graph API version changelog](https://developers.facebook.com/documentation/development/graph-api/changelog) for supported versions.

### Email follow-up with SMTP

Email is sent explicitly through `POST /api/audits/:id/email-followup` (the `/api/leads/:id/email-followup` alias is also available). Open an audit, press **Email follow-up**, review the recipient, subject and plain-text message, then press **Send Email**. The Send button is disabled while the request is in progress. The browser does not receive SMTP credentials or an email authorization key.

Configure these server-only variables in the root `.env` (or fallback `Backend/.env`):

```text
SMTP_HOST=your-provider-smtp-host
SMTP_PORT=your-provider-smtp-port
SMTP_SECURE=your-provider-tls-setting
SMTP_USER=sender@example.com
SMTP_PASS=your-smtp-password-or-app-password
SMTP_SENDER_NAME=Fieldnote
SMTP_ADMIN_API_KEY=generate-a-long-random-administrator-secret
EMAIL_FOLLOWUP_ALLOWED_IPS=127.0.0.1,::1
```

`SMTP_USER` is used as the sender address and `SMTP_PASS` is the SMTP password or app password. `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, and `SMTP_PASS` are all required; the backend does not guess the provider. For Gmail, use `smtp.gmail.com`, port `587`, and `SMTP_SECURE=false` (STARTTLS), or port `465` and `SMTP_SECURE=true`. For another provider, use that provider's SMTP hostname and TLS settings. When `SMTP_SECURE` is omitted, it defaults to `true` for port 465 and `false` for other ports.

For Gmail, enable an app password for the Google account and use `smtp.gmail.com`, port `587`, `SMTP_SECURE=false`, `SMTP_USER=your-address@gmail.com`, and the app password as `SMTP_PASS`. Provider account security and 2-step verification rules apply. Gmail application passwords should not be confused with the regular account password.

The email follow-up route does not require a separate email API key. Configure `SMTP_ADMIN_API_KEY` only to protect the administrator-only SMTP verification endpoint `POST /api/admin/email/smtp/verify`. Generate it with a password manager or `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`, keep it server-side, and send it as a Bearer token only from a trusted administrator tool. It is not used by the email composition UI or by email sends. Missing or invalid admin keys return `503` or `401`; SMTP credentials and server details are never included in API errors.

Email sending is restricted server-side to loopback requests by default, which allows the local frontend proxy to work without exposing an unauthenticated mail endpoint. To allow remote administrators, set `EMAIL_FOLLOWUP_ALLOWED_IPS` to a comma-separated allowlist of exact IPs seen by the backend. The backend does not trust `X-Forwarded-For`. For a public deployment, use an identity-aware reverse proxy/VPN or a stable administrator IP allowlist; do not expose the email route publicly without one of these controls.

At startup, missing required SMTP variable names are logged without their values. If SMTP is incomplete, the rest of the application still starts; an email send or verification request returns a safe configuration error listing the missing variable names.

On SMTP failures, backend diagnostics log the Nodemailer error code, numeric SMTP response code (when present), failure category, and a non-sensitive explanation. Raw SMTP responses, credentials, recipient addresses, and server details are not logged or returned to the browser.

The backend stores one MongoDB `email_attempts` record per audit, with lead ID, recipient, subject, plain-text message, status, timestamp, and provider message ID when available. This preserves the existing unique audit index and prevents duplicate/repeated sends; failed attempts are recorded and are not automatically retried. `submitted` means the SMTP provider accepted the request; it does not confirm delivery. Plain-text-only messages avoid HTML rendering/injection.

### Backend routes

Use the API base `http://localhost:3001/api` locally or the same-origin `/api` proxy in the frontend. The route handlers and validation are in `Backend/main.js`.

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Check database and provider modes |
| `GET` | `/outreach` | Retrieve LinkedIn and WhatsApp drafts |
| `GET` | `/audits` | List recent audits and latest send/payment states |
| `POST` | `/audits` | Create an audit and save lead contact/WhatsApp consent |
| `GET` | `/audits/:id` | Read audit details, WhatsApp attempts, and payments |
| `POST` | `/audits/:id/whatsapp` | Send or simulate one consented WhatsApp follow-up |
| `POST` | `/audits/:id/email-followup` | Submit an explicit email follow-up through SMTP |
| `POST` | `/leads/:id/email-followup` | Lead-style alias for the email follow-up endpoint |
| `POST` | `/admin/email/smtp/verify` | Verify SMTP connection (requires `SMTP_ADMIN_API_KEY`) |
| `POST` | `/audits/:id/payments` | Create a mock or sandbox checkout |
| `POST` | `/payments/create` | Create a SkipCash checkout |
| `GET` | `/payments/:id` | Verify and retrieve payment status |
| `POST` | `/payments/:id/refresh` | Manually verify payment status |
| `POST` | `/webhooks/skipcash` | Receive authenticated SkipCash notifications |

Example audit request:

```json
{
  "url": "https://example.com",
  "leadName": "Alex Sample",
  "leadEmail": "alex@example.com",
  "leadPhone": "+97455551234",
  "whatsappOptIn": true
}
```

The email address remains part of lead/payment information; it is no longer used for follow-up messaging.

After creating an audit with `whatsappOptIn: true`, send its one follow-up with:

```sh
curl -X POST http://localhost:3001/api/audits/<audit-id>/whatsapp \
  -H "Content-Type: application/json" \
  -d "{}"
```

### SkipCash

SkipCash is sandbox by default. Configure `SKIPCASH_ENVIRONMENT=sandbox`, `SKIPCASH_KEY_ID`, `SKIPCASH_SECRET_KEY`, `SKIPCASH_CLIENT_ID`, `SKIPCASH_WEBHOOK_KEY`, and a public `PUBLIC_APP_URL` in the server environment. The API validates required credentials at startup. `SKIPCASH_SANDBOX_URL` and `SKIPCASH_PRODUCTION_URL` default to the documented provider URLs. Production is selected only when `SKIPCASH_ENVIRONMENT=production` is explicitly set; never copy sandbox credentials into production settings.

The frontend creates the fixed QAR 49.00 order with `POST /api/payments/create`, then redirects to SkipCash's hosted checkout. MongoDB stores a unique merchant `TransactionId`, UUID `Custom1`, provider payment ID, checkout URL, amount/currency, status/status ID, and reconciliation fields. The app does not collect card data. The provider create response and subsequent status response are checked against the saved order.

After checkout, SkipCash returns the browser to `/payment/return?paymentId=...`. The return page calls `GET /api/payments/:id`, which retrieves the latest provider state using the merchant `ClientId`; query parameters never mark a payment as paid. The API also supports manual status refresh. Provider status IDs map to: `0 new`, `1 pending`, `2 paid`, `3 cancelled`, `4 failed`, `5 rejected`, `6 refunded`, `7 pending_refund`, `8 refund_failed`, and `12 customer_started_payment`. Only status ID `2` means paid; ID `12` is not successful.

Configure the public `POST /api/webhooks/skipcash` URL in the SkipCash Sandbox Credentials portal. The payment request includes `WebhookUrl` and `ReturnUrl`; for local development use a public HTTPS tunnel if webhook delivery is required. The endpoint authenticates the `Authorization` header with HMAC-SHA256/Base64 using `SKIPCASH_WEBHOOK_KEY`, signing the documented ordered fields `PaymentId, Amount, StatusId, TransactionId, Custom1, VisaId` and omitting optional empty fields. It validates the provider payment ID, unique transaction ID, custom reference, and amount before updating MongoDB. Event fingerprints and notification data are stored on the payment record; repeat notifications are idempotent and a paid payment cannot be downgraded by a late failed/cancelled notification. A failed webhook attempt returns a non-200 response so SkipCash may retry.

To test webhook delivery, create a sandbox payment and configure the public webhook URL in the Sandbox portal. In the SkipCash Webhook Simulator, use that payment ID, the matching amount and transaction ID, then test success, failure and cancellation; also verify the simulator's wrong-key scenarios are rejected. The automated test suite mocks provider calls and webhook payloads; it never creates a real transaction.

The integration follows SkipCash's official [API integration](https://dev.skipcash.app/doc/api-integration/), [authentication](https://dev.skipcash.app/doc/authentication/), [webhook](https://dev.skipcash.app/doc/web-hooks/), and [transaction details](https://dev.skipcash.app/doc/api-integration/get-transaction-details/) guides. Creation authorization is a Base64 HMAC, not the raw secret: `KeyId` is in the request body; `ClientId` is sent as the status lookup authorization value. Keep all credentials server-side. The database uses atomic single-payment MongoDB updates, which is sufficient because payment/webhook state is stored in one document; no multi-document order transaction is required.

## Security and known limitations

- Audit URLs must use HTTP(S); credentials, local hostnames, and private, loopback, link-local, or reserved IP destinations are rejected. DNS results are checked and the selected public IP is pinned for the request. Each redirect is independently checked. Fetches have an 8-second timeout, 1 MB response limit, and four-redirect limit.
- Some sites return an HTTP 401/403 access-denied page to automated requests. Those responses are saved as failed audits with the HTTP status, not presented as the site's metadata. The app does not bypass site access controls; use a page you own or one that permits automated access.
- This is a basic metadata inspection, not a full SEO audit, malware scanner, or ranking prediction. Some unusual HTML encodings or malformed markup may not parse perfectly.
- Basic public-IP range filtering is not a full enterprise egress firewall. Run the server with outbound network controls in any shared or production environment.
- SMTP verification requires `SMTP_ADMIN_API_KEY` and uses constant-time Bearer-key comparison. This endpoint key is only for administrator verification; email sends do not require a separate email API key.
- The project has no general user accounts or role-based authorization. The email send API is loopback-only unless exact administrator IPs are configured; use an identity-aware deployment control and HTTPS if internet-facing.
- Email inputs are limited to a valid recipient, 200-character subject, and 5000-character plain-text message. SMTP credentials are never logged or returned; provider response details are reduced to generic errors.
- Tailwind is loaded from its Play CDN for this lightweight prototype; internet access is needed for styling/fonts.
- Mock checkout is available only through explicit `SKIPCASH_MODE=mock` configuration; it uses a fixed mock-only key and is not a SkipCash webhook configuration.
- Legacy WhatsApp attempts in other collections are not automatically copied; new attempts are stored in `whatsapp_attempts`. Email attempts are stored separately in `email_attempts`.
- Existing records in the old SQLite file are not copied automatically. They remain in `Backend/.data/audits.sqlite`; new application records are saved to MongoDB.

## Architecture

- `Frontend/` — Tailwind-styled browser UI and a small static development server (`:5173`).
- `Backend/main.js` — JSON API, server-side public-page fetcher, WhatsApp follow-up route, SkipCash payment routes, webhook processing, and MongoDB persistence (`:3001`).
- `Backend/skipcash.js` — SkipCash request authentication, payment creation/response validation, webhook authentication, environment selection, and status mapping.
- `Backend/environment.js` — loads the root `.env` and falls back to `Backend/.env`, independent of the current working directory.
- `Backend/watsapp.js` — WhatsApp Cloud API sender and phone-number validation.
- `Backend/email.js` — Nodemailer SMTP configuration, sending, input validation, SMTP verification, and admin-key verification.
- `Backend/main.test.js` — focused tests for metadata extraction, audit result mapping, URL blocking, SkipCash signatures/status mapping, and webhook idempotency.
- MongoDB collections — `audits`, `whatsapp_attempts`, `email_attempts`, and `payments`; indexes are created at backend startup.

## Acceptance checklist

- [x] URL audit and all requested metadata fields, with missing-value labels.
- [x] Redirect/DNS-aware SSRF protections, timeout, response-size and redirect limits.
- [x] Durable MongoDB audit history and detail view.
- [x] Lead phone validation and explicit WhatsApp opt-in.
- [x] Server-side WhatsApp Cloud API send route; mock mode is distinct.
- [x] Server-side SMTP email follow-up modal, administrator-only SMTP verification, and email activity history.
- [x] Fixed-price extended-audit offer; SkipCash sandbox checkout with provider-side status verification.
- [x] Drafts for LinkedIn and WhatsApp, each with audience, CTA and metric.
- [x] `.env.example`, automated tests, and CI workflow.

## AI work log

- **Tools used:** Copilot SDK in VS Code, Node.js built-in APIs, MongoDB Node.js driver, and GitHub Actions.
- **Planning/delegation:** reviewed the supplied PDF and implemented Application A only; frontend and backend are kept in separate directories and run separately. No agents were delegated work.
- **Representative prompts:** “Build the first project in the PDF with a separated frontend and backend, Tailwind, and nude color shades.” “Ensure the server-side audit rejects private destinations and verifies payment notifications idempotently.”
- **Correction/rejection:** did not present mock WhatsApp behavior as a real provider integration. WhatsApp credentials were not supplied, so WhatsApp mock behavior remains explicit. SkipCash sandbox is the payment default; production requires explicit configuration.
- **Verification:** `npm test` covers metadata extraction, audit response mapping, URL restrictions, SkipCash request signatures, provider status mapping, mocked checkout/status calls, and webhook idempotency. No external sandbox request or remote CI run is claimed.
- **Approximate active time:** not measured in this generated workspace.
