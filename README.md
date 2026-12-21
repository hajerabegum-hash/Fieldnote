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

In the root `.env`, replace the MongoDB URI placeholder with your Atlas connection string and set the database name. In Atlas, create a database user and allow your development IP address under Network Access. Keep `.env` private; it is excluded by `.gitignore`. If your database password contains reserved URL characters, URL-encode those characters in the connection string.

Install dependencies and, in two terminals, start the services:

```powershell
npm install
npm run start:api
npm run start:frontend
```

Open <http://localhost:5173>. The API listens at <http://localhost:3001> and is also available through the frontend's same-origin `/api` proxy, for example <http://localhost:5173/api/health>. The API connects to the configured MongoDB database at startup and creates its indexes automatically. In Atlas, select that database (default `fieldnote`), open the `audits` collection, and refresh. Audit records, email attempts, and payments are stored in the `audits`, `email_attempts`, and `payments` collections.

To insert one fictional audit record into an empty database, run:

```powershell
npm run seed
```

Seed record: `https://example.com/`, lead `Avery Sample`, fictional email `avery@example.com`, no email opt-in, completed audit. The seed command does not contact the website or send an email; it skips seeding if that sample audit already exists. Alternatively, submit an organizer-provided public test URL and lead in the form.

To run tests:

```powershell
npm test
```

The GitHub Actions workflow at `.github/workflows/ci.yml` installs dependencies and runs this test command on pushes and pull requests. The tests use an in-memory store and do not require Atlas credentials. Remote CI has not been run from this local workspace.

## Deploy to Vercel

The root `vercel.json` deploys `Frontend/` as static files and routes `/api/*` to a Node.js function. From the project root, deploy with the Vercel CLI (`npx vercel`, then `npx vercel --prod`) or import the repository in Vercel. Vercel uses the root `package.json` and lockfile to install the MongoDB driver.

Add these server-side environment variables in Vercel Project Settings before deploying. Vercel does not automatically upload or read your local `.env` file:

- `MONGODB_URI` and `MONGODB_DB`
- `EMAIL_MODE`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM`, and optionally `EMAIL_REPLY_TO`
- `SKIPCASH_MODE`, `SKIPCASH_KEY_ID`, `SKIPCASH_SECRET_KEY`, `SKIPCASH_CLIENT_ID`, and `PUBLIC_APP_URL` (only enable the sandbox mode with merchant-provided sandbox credentials)

Do not upload `.env` to source control or expose secrets in frontend variables. Allow the Vercel function to connect to MongoDB Atlas using an appropriate network-access configuration and a least-privilege database user. SMTP connectivity from serverless functions depends on the platform and SMTP provider; confirm outbound access to your provider's configured port before relying on live mail. The local two-terminal server commands are for development only.

## What it does

- Fetches a public HTTP(S) page server-side and reports final URL, HTTP status, title, meta description, canonical URL, first H1, and Open Graph title/description. Missing fields are shown as “Not found.”
- Saves audit successes and fetch failures in MongoDB. The history list opens the persisted details.
- Captures a lead and validates an email address. Email follow-up requires a separate explicit opt-in and an explicit send action.
- Prevents duplicate email sends; an SMTP authentication rejection can be retried after credentials are corrected because the server rejected that send.
- Shows the fixed-price extended audit offer (QAR 49) and a payment state. Local mock checkout can simulate signed `paid`/`failed` notifications.
- Provides one LinkedIn post and one email follow-up draft. Each draft names its audience, call to action, and metric; neither draft is sent automatically.
- Uses Tailwind utility classes and a warm nude/sand, clay, and olive palette.

## Provider modes and blockers

### Email with Nodemailer

`EMAIL_MODE=mock` is the default. Mock attempts are recorded in MongoDB but do not contact an SMTP server or send email.

To enable live email, set `EMAIL_MODE=live` and configure SMTP values in the root `.env` locally and in Vercel Project Settings for deployment. For Gmail, the backend can infer `smtp.gmail.com` from a Gmail `SMTP_USER` and defaults `EMAIL_FROM` to that account; other providers need an explicit `SMTP_HOST`. Use an SMTP account or relay with permission to send from the configured sender; use a provider-issued app password or SMTP password, not your personal account password. Keep all SMTP credentials server-side. The backend sends a personalized plain-text thank-you only after explicit opt-in and a deliberate send action.

A mock attempt is not a real email and may be promoted to a live attempt after `EMAIL_MODE=live` is configured. Accepted messages and other failed live attempts are not retried, to avoid accidentally sending duplicates. An SMTP authentication rejection (`EAUTH` or response `535`) is marked retryable; correct the SMTP credentials before using the retry action.

For Gmail, use `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, and `SMTP_SECURE=true`. Enable 2-Step Verification on the Google account, create a current Google App Password, and use that app password as `SMTP_PASS`. Set `SMTP_USER` and `EMAIL_FROM` to the Gmail account or an authorized sender. The backend removes grouping whitespace from Gmail app passwords. If you see `EAUTH`, verify that the app password belongs to the exact `SMTP_USER` account and replace any revoked or exposed credential; never use your normal Google account password.

An accepted SMTP response means the SMTP server accepted the message for delivery; it does not guarantee inbox delivery. SMTP delivery and spam filtering depend on your provider and the recipient's mail system. Vercel/serverless platforms can restrict outbound SMTP ports, so check the provider's allowed ports and Vercel's current networking limits. If SMTP connections time out in production, run the Nodemailer backend on a host that permits SMTP or use an email provider's HTTP API.

### SkipCash

`SKIPCASH_MODE=mock` is the default and does not contact SkipCash. To use the provider's **sandbox**, obtain the sandbox `KeyId`, secret key, and client ID from your SkipCash merchant account, then set `SKIPCASH_MODE=sandbox`, `SKIPCASH_KEY_ID`, `SKIPCASH_SECRET_KEY`, `SKIPCASH_CLIENT_ID`, and `PUBLIC_APP_URL` in the server environment. The backend signs payment creation requests and calls only SkipCash's documented sandbox host; no production payment endpoint is configured. The customer enters first/last name and an international E.164 phone number at checkout.

The app opens the provider-hosted sandbox checkout; it does not collect card details. When the customer returns, the backend retrieves the payment using the provider's documented status endpoint and client ID, checks the returned ID, amount, and currency against the saved order, and only then updates the state. You can also refresh a pending payment manually. Browser query parameters alone never mark an order as paid. No unverified webhook handler is enabled.

The implementation follows SkipCash's [official API integration guide](https://dev.skipcash.app/doc/api-integration/) and [Node.js example](https://dev.skipcash.app/doc/api-integration/nodejs/). Keep sandbox credentials private and server-side. The merchant must provide sandbox credentials; tests use a mocked provider and never send a real request. Production payment support is intentionally not enabled.

## Security and known limitations

- Audit URLs must use HTTP(S); credentials, local hostnames, and private, loopback, link-local, or reserved IP destinations are rejected. DNS results are checked and the selected public IP is pinned for the request. Each redirect is independently checked. Fetches have an 8-second timeout, 1 MB response limit, and four-redirect limit.
- Some sites return an HTTP 401/403 access-denied page to automated requests. Those responses are saved as failed audits with the HTTP status, not presented as the site's metadata. The app does not bypass site access controls; use a page you own or one that permits automated access.
- This is a basic metadata inspection, not a full SEO audit, malware scanner, or ranking prediction. Some unusual HTML encodings or malformed markup may not parse perfectly.
- Basic public-IP range filtering is not a full enterprise egress firewall. Run the server with outbound network controls in any shared or production environment.
- There is no authentication or rate limiting; run locally with fictional data only.
- Tailwind is loaded from its Play CDN for this lightweight prototype; internet access is needed for styling/fonts.
- Local mock payment notifications use a fixed, mock-only key. They are for demonstrating the workflow and are not a production webhook configuration.
- Historical WhatsApp data in `message_attempts` and audit records containing only phone numbers are not migrated to email. Those records remain unchanged and cannot send email because they have no saved email opt-in.
- Existing records in the old SQLite file are not copied automatically. They remain in `Backend/.data/audits.sqlite`; new application records are saved to MongoDB.

## Architecture

- `Frontend/` — Tailwind-styled browser UI and a small static development server (`:5173`).
- `Backend/main.js` — JSON API, server-side public-page fetcher, Nodemailer SMTP adapter, SkipCash sandbox/mock adapter, and MongoDB persistence (`:3001`).
- `Backend/main.test.js` — focused tests for metadata extraction, audit result mapping, URL blocking, and payment notification idempotency/signature validation.
- MongoDB collections — `audits`, `email_attempts`, and `payments`; indexes are created at backend startup.

## Acceptance checklist

- [x] URL audit and all requested metadata fields, with missing-value labels.
- [x] Redirect/DNS-aware SSRF protections, timeout, response-size and redirect limits.
- [x] Durable MongoDB audit history and detail view.
- [x] Lead email validation and explicit email opt-in.
- [x] Server-side Nodemailer SMTP send to the opted-in email address; mock mode is distinct.
- [x] Fixed-price extended-audit offer; local mock payment and optional SkipCash sandbox checkout with provider-side status verification.
- [x] Drafts for LinkedIn and email, each with audience, CTA and metric.
- [x] `.env.example`, automated tests, and CI workflow.

## AI work log

- **Tools used:** Copilot SDK in VS Code, Node.js built-in APIs, MongoDB Node.js driver, and GitHub Actions.
- **Planning/delegation:** reviewed the supplied PDF and implemented Application A only; frontend and backend are kept in separate directories and run separately. No agents were delegated work.
- **Representative prompts:** “Build the first project in the PDF with a separated frontend and backend, Tailwind, and nude color shades.” “Ensure the server-side audit rejects private destinations and verifies payment notifications idempotently.”
- **Correction/rejection:** did not present a mock email or payment as a real provider integration. SMTP credentials were not supplied, so email mock behavior remains explicit. SkipCash sandbox mode is implemented, but mock remains the default until merchant credentials are configured.
- **Verification:** `npm test` covers metadata extraction, audit response mapping, URL restrictions, mock payment notification idempotency, and the SkipCash sandbox checkout/status flow with a mocked provider. No external sandbox request or remote CI run is claimed.
- **Approximate active time:** not measured in this generated workspace.
