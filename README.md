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

Open <http://localhost:5173>. The API listens at <http://localhost:3001>. The API connects to the configured MongoDB database at startup and creates its indexes automatically. Check <http://localhost:3001/api/health> for the active database name. In Atlas, select that database (default `fieldnote`), open the `audits` collection, and refresh. Audit records, message attempts, and payments are stored in the `audits`, `message_attempts`, and `payments` collections.

To insert one fictional audit record into an empty database, run:

```powershell
npm run seed
```

Seed record: `https://example.com/`, lead `Avery Sample`, fictional Indian-format test phone `+919876543210`, no WhatsApp opt-in, completed audit. The phone must use `+91` followed by a valid 10-digit Indian mobile number. The seed command does not contact the website or send a message; it skips seeding if that sample audit already exists. Alternatively, submit an organizer-provided public test URL and fictional lead in the form.

To run tests:

```powershell
npm test
```

The GitHub Actions workflow at `.github/workflows/ci.yml` installs dependencies and runs this test command on pushes and pull requests. The tests use an in-memory store and do not require Atlas credentials. Remote CI has not been run from this local workspace.

## What it does

- Fetches a public HTTP(S) page server-side and reports final URL, HTTP status, title, meta description, canonical URL, first H1, and Open Graph title/description. Missing fields are shown as “Not found.”
- Saves audit successes and fetch failures in MongoDB. The history list opens the persisted details.
- Captures a fictional lead and validates an Indian mobile test number in `+91` format. WhatsApp follow-up requires a separate explicit opt-in and an explicit send action.
- Enforces at most one WhatsApp test attempt per audit.
- Shows the fixed-price extended audit offer (QAR 49) and a payment state. Local mock checkout can simulate signed `paid`/`failed` notifications.
- Provides one LinkedIn post and one WhatsApp follow-up draft. Each draft names its audience, call to action, and metric; neither draft is sent automatically.
- Uses Tailwind utility classes and a warm nude/sand, clay, and olive palette.

## Provider modes and blockers

### WhatsApp Cloud API

`WHATSAPP_MODE=mock` is the default and is visibly identified in the UI. Mock sends are recorded as accepted with a mock provider ID; they do not contact WhatsApp or a recipient.

The server contains the live Cloud API request for one approved template message:

```http
POST https://graph.facebook.com/{WHATSAPP_GRAPH_API_VERSION}/{WHATSAPP_PHONE_NUMBER_ID}/messages
Authorization: Bearer {WHATSAPP_ACCESS_TOKEN}
Content-Type: application/json

{
  "messaging_product": "whatsapp",
  "recipient_type": "individual",
  "to": "{WHATSAPP_APPROVED_RECIPIENT}",
  "type": "template",
  "template": {
    "name": "{WHATSAPP_TEMPLATE_NAME}",
    "language": { "code": "{WHATSAPP_TEMPLATE_LANGUAGE}" }
  }
}
```

For organizer-approved live verification, set `WHATSAPP_MODE=live` and supply the Meta access token, phone-number ID, approved test recipient, and an approved template name/language in the **server-only** `.env`. A live send is rejected unless the opted-in lead number exactly matches the configured approved recipient. Never use customer numbers. The `accepted` state and provider message ID do not prove delivery. No credentials are committed or sent to the browser.

### SkipCash

SkipCash is explicitly in **mock mode**: the organizers have not supplied sandbox credentials, and the current developer checkout/webhook requirements were not available during this implementation. The prototype therefore does not call SkipCash and never collects card details. Creating an order persists a mock provider reference and `pending` state; the two “Simulate” buttons exercise a local signed notification and state transition only. This is not a SkipCash checkout.

Before enabling a real adapter, obtain the organizer-provided sandbox credentials and confirm the current SkipCash documentation for checkout request authentication, hosted-checkout response/redirect fields, notification signature verification, and status lookup. Implement those exact request and verification rules server-side, persist the provider's reference, make verified notification processing idempotent, and verify payment status with the provider as documented. A browser return must never mark an order paid. Live SkipCash is intentionally not exposed by this prototype.

## Security and known limitations

- Audit URLs must use HTTP(S); credentials, local hostnames, and private, loopback, link-local, or reserved IP destinations are rejected. DNS results are checked and the selected public IP is pinned for the request. Each redirect is independently checked. Fetches have an 8-second timeout, 1 MB response limit, and four-redirect limit.
- Some sites return an HTTP 401/403 access-denied page to automated requests. Those responses are saved as failed audits with the HTTP status, not presented as the site's metadata. The app does not bypass site access controls; use a page you own or one that permits automated access.
- This is a basic metadata inspection, not a full SEO audit, malware scanner, or ranking prediction. Some unusual HTML encodings or malformed markup may not parse perfectly.
- Basic public-IP range filtering is not a full enterprise egress firewall. Run the server with outbound network controls in any shared or production environment.
- There is no authentication or rate limiting; run locally with fictional data only.
- Tailwind is loaded from its Play CDN for this lightweight prototype; internet access is needed for styling/fonts.
- Local mock payment notifications use a fixed, mock-only key. They are for demonstrating the workflow and are not a production webhook configuration.
- Existing records in the old SQLite file are not copied automatically. They remain in `Backend/.data/audits.sqlite`; new application records are saved to MongoDB.

## Architecture

- `Frontend/` — Tailwind-styled browser UI and a small static development server (`:5173`).
- `Backend/main.js` — JSON API, server-side public-page fetcher, WhatsApp adapter, payment mock, and MongoDB persistence (`:3001`).
- `Backend/main.test.js` — focused tests for metadata extraction, audit result mapping, URL blocking, and payment notification idempotency/signature validation.
- MongoDB collections — `audits`, `message_attempts`, and `payments`; indexes are created at backend startup.

## Acceptance checklist

- [x] URL audit and all requested metadata fields, with missing-value labels.
- [x] Redirect/DNS-aware SSRF protections, timeout, response-size and redirect limits.
- [x] Durable MongoDB audit history and detail view.
- [x] Fictional lead, test phone and explicit WhatsApp opt-in.
- [x] Server-side official WhatsApp Cloud API request shape with approved-recipient guard; mock mode is distinct.
- [x] Fixed-price extended-audit offer; local mock payment and signed, idempotent notification transition. Live SkipCash blocked and disclosed.
- [x] Drafts for LinkedIn and WhatsApp, each with audience, CTA and metric.
- [x] `.env.example`, automated tests, and CI workflow.

## AI work log

- **Tools used:** Copilot SDK in VS Code, Node.js built-in APIs, MongoDB Node.js driver, and GitHub Actions.
- **Planning/delegation:** reviewed the supplied PDF and implemented Application A only; frontend and backend are kept in separate directories and run separately. No agents were delegated work.
- **Representative prompts:** “Build the first project in the PDF with a separated frontend and backend, Tailwind, and nude color shades.” “Ensure the server-side audit rejects private destinations and verifies payment notifications idempotently.”
- **Correction/rejection:** did not present a WhatsApp share link or a mock payment as a real provider integration. Because no approved WhatsApp test setup or SkipCash sandbox details were supplied, both gaps are labeled and mock behavior is explicit.
- **Verification:** `npm test` covers metadata extraction, audit response mapping, URL restrictions, and payment signature/replay handling. The local CI workflow is configured; no remote CI run is claimed.
- **Approximate active time:** not measured in this generated workspace.
