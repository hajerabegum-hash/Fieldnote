const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ObjectId } = require("mongodb");
const vercelApiHandler = require("../api/[...path]");
const { loadBackendEnvironment } = require("./environment");
const {
  AppError,
  auditWebsite,
  classifyAuditResponse,
  createApiServer,
  createSkipCashPayment,
  createSkipCashAuthorization,
  generateSkipCashSignature,
  extractMetadata,
  isPublicIp,
  isValidEmailAddress,
  isValidWhatsAppPhone,
  normalizeWhatsAppPhone,
  processPaymentNotification,
  signPaymentEvent,
  validateWebsiteUrl,
} = require("./main");
const {
  generateSkipCashWebhookSignature,
  mapSkipCashStatus,
  verifySkipCashWebhook,
} = require("./skipcash");
const { sendWhatsAppMessage } = require("./watsapp");
const {
  EmailError,
  classifySmtpError,
  createEmailTransport,
  getMissingSmtpVariables,
  getSmtpConfig,
  logSmtpFailure,
  isEmailSendRequestAllowed,
  sendEmail,
  verifySmtpAdminKey,
  verifySmtpConnection,
} = require("./email");

function createTestStore() {
  const audits = new Map();
  const whatsappAttempts = [];
  const emailAttempts = [];
  const payments = [];
  const keyOf = (id) => id instanceof ObjectId ? id.toHexString() : String(id);

  return {
    async ping() {},
    async insertAudit(document) {
      const row = { ...document, _id: new ObjectId(), created_at: new Date().toISOString() };
      audits.set(keyOf(row._id), row);
      return row;
    },
    async findSeedAudit() {
      return [...audits.values()].find((row) => row.input_url === "https://example.com/" && row.lead_name === "Avery Sample") || null;
    },
    async findAuditById(id) {
      return audits.get(keyOf(id)) || null;
    },
    async listAudits() {
      return [...audits.values()].map((row) => ({
        ...row,
        latest_whatsapp_state: whatsappAttempts.filter((attempt) => attempt.audit_id.equals(row._id)).at(-1)?.state || null,
        latest_whatsapp_mode: whatsappAttempts.filter((attempt) => attempt.audit_id.equals(row._id)).at(-1)?.mode || null,
        latest_email_state: emailAttempts.filter((attempt) => attempt.audit_id.equals(row._id)).at(-1)?.state || null,
        latest_email_recipient: emailAttempts.filter((attempt) => attempt.audit_id.equals(row._id)).at(-1)?.recipient || null,
        latest_email_subject: emailAttempts.filter((attempt) => attempt.audit_id.equals(row._id)).at(-1)?.subject || null,
        latest_email_sent_at: emailAttempts.filter((attempt) => attempt.audit_id.equals(row._id)).at(-1)?.sent_at || null,
        latest_payment_state: payments.filter((payment) => payment.audit_id.equals(row._id)).at(-1)?.state || null,
      }));
    },
    async findWhatsAppAttemptsByAuditId(id) {
      return whatsappAttempts.filter((attempt) => attempt.audit_id.equals(id));
    },
    async findEmailAttemptsByAuditId(id) {
      return emailAttempts.filter((attempt) => attempt.audit_id.equals(id)).sort((a, b) =>
        String(b.created_at).localeCompare(String(a.created_at)));
    },
    async findPaymentsByAuditId(id) {
      return payments.filter((payment) => payment.audit_id.equals(id));
    },
    async findWhatsAppAttemptByAuditId(auditId) {
      return whatsappAttempts.find((attempt) => attempt.audit_id.equals(auditId)) || null;
    },
    async claimMockWhatsAppAttempt(auditId) {
      const attempt = whatsappAttempts.find((candidate) => candidate.audit_id.equals(auditId));
      const claimable = attempt && attempt.mode === "mock" && ["accepted", "simulated"].includes(attempt.state);
      if (!claimable) return null;
      Object.assign(attempt, {
        state: "pending",
        mode: "live",
        message_id: null,
        error: null,
        created_at: new Date().toISOString(),
      });
      return attempt;
    },
    async insertWhatsAppAttempt(auditId, mode) {
      const attempt = {
        _id: new ObjectId(),
        audit_id: auditId,
        state: "pending",
        mode,
        message_id: null,
        error: null,
        created_at: new Date().toISOString(),
      };
      whatsappAttempts.push(attempt);
      return attempt;
    },
    async updateWhatsAppAttempt(id, changes) {
      const attempt = whatsappAttempts.find((candidate) => candidate._id.equals(id));
      Object.assign(attempt, changes);
    },
    async findEmailAttemptByAuditId(auditId) {
      return emailAttempts.find((attempt) => attempt.audit_id.equals(auditId)) || null;
    },
    async insertEmailAttempt(auditId, document) {
      if (emailAttempts.some((attempt) => attempt.audit_id.equals(auditId))) {
        throw new AppError("An email follow-up is already recorded for this audit.", 409);
      }
      const attempt = {
        _id: new ObjectId(),
        audit_id: auditId,
        recipient: document.recipient,
        subject: document.subject,
        message: document.message,
        state: "pending",
        message_id: null,
        accepted: [],
        error: null,
        created_at: new Date().toISOString(),
        sent_at: null,
      };
      emailAttempts.push(attempt);
      return attempt;
    },
    async updateEmailAttempt(id, changes) {
      const attempt = emailAttempts.find((candidate) => candidate._id.equals(id));
      Object.assign(attempt, changes, { updated_at: new Date().toISOString() });
      return attempt;
    },
    async insertPayment(document) {
      const now = new Date().toISOString();
      const payment = {
        ...document,
        _id: new ObjectId(),
        created_at: now,
        updated_at: now,
        processed_event_ids: [],
        notifications: [],
      };
      payments.push(payment);
      return payment;
    },
    async findPaymentById(id) {
      return payments.find((payment) => keyOf(payment._id) === keyOf(id)) || null;
    },
    async updatePayment(id, changes) {
      const payment = await this.findPaymentById(id);
      if (!payment) throw new Error("Payment was not found.");
      Object.assign(payment, changes, { updated_at: new Date().toISOString() });
      return payment;
    },
    async updatePaymentFromProvider(id, changes) {
      const payment = await this.findPaymentById(id);
      if (!payment) throw new Error("Payment was not found.");
      const state = payment.state === "paid" && changes.state !== "refunded"
        ? "paid"
        : payment.state === "refunded"
          ? "refunded"
          : changes.state;
      Object.assign(payment, changes, { state, updated_at: new Date().toISOString() });
      return payment;
    },
    async findPaymentByReference(reference) {
      return payments.find((payment) => payment.provider_reference === reference) || null;
    },
    async findPaymentByTransactionId(transactionId) {
      return payments.find((payment) => payment.merchant_transaction_id === transactionId) || null;
    },
    async applySkipCashWebhook(event) {
      const payment = payments.find((candidate) =>
        candidate.provider_reference === event.paymentId
        && candidate.merchant_transaction_id === event.transactionId
        && candidate.custom1 === event.custom1
        && candidate.amount_cents === event.amountCents);
      if (!payment) return null;
      if (payment.processed_event_ids.includes(event.eventId)) return { payment, duplicate: true };
      payment.processed_event_ids.push(event.eventId);
      payment.notifications.push(event);
      if (payment.state !== "refunded" && (payment.state !== "paid" || event.state === "refunded")) {
        payment.state = event.state;
      }
      payment.provider_status_id = event.statusId;
      payment.provider_status = event.providerStatus;
      if (event.visaId) payment.visa_id = event.visaId;
      if (event.state === "paid" && !payment.paid_at) payment.paid_at = new Date().toISOString();
      payment.updated_at = new Date().toISOString();
      return { payment, duplicate: false };
    },
    async recordIgnoredSkipCashWebhook(transactionId, event) {
      const payment = await this.findPaymentByTransactionId(transactionId);
      if (!payment) return null;
      if (payment.processed_event_ids.includes(event.eventId)) return { payment, duplicate: true };
      payment.processed_event_ids.push(event.eventId);
      payment.notifications.push({ ...event, ignored: true });
      return { payment, duplicate: false };
    },
    async applyPaymentNotification(event) {
      const payment = await this.findPaymentByReference(event.paymentReference);
      if (!payment) return null;
      if (payment.processed_event_ids.includes(event.eventId)) return { payment, duplicate: true };
      payment.processed_event_ids.push(event.eventId);
      payment.notifications.push({ event_id: event.eventId, status: event.status });
      if (payment.state === "pending") payment.state = event.status;
      payment.updated_at = new Date().toISOString();
      return { payment, duplicate: false };
    },
  };
}

test("extracts page metadata and labels absent values as null", () => {
  const result = extractMetadata(`<!doctype html><html><head>
    <title>Studio &amp; Co</title>
    <meta name="description" content="A considered &quot;studio&quot;">
    <meta property="og:title" content="Social title">
    <link rel="canonical" href="https://example.com/">
    </head><body><h1>First <em>heading</em></h1><h1>Second</h1></body></html>`);

  assert.deepEqual(result, {
    title: "Studio & Co",
    metaDescription: 'A considered "studio"',
    canonicalUrl: "https://example.com/",
    firstH1: "First heading",
    ogTitle: "Social title",
    ogDescription: null,
  });
});

test("audit fetcher maps a successful public HTML response", async () => {
  const result = await auditWebsite("https://example.com", async () => ({
    html: "<title>Example</title><h1>Hello</h1>",
    statusCode: 200,
    finalUrl: "https://example.com/",
  }));
  assert.equal(result.statusCode, 200);
  assert.equal(result.finalUrl, "https://example.com/");
  assert.equal(result.title, "Example");
  assert.equal(result.firstH1, "Hello");
});

test("resolves relative canonical URLs against the final page URL", async () => {
  const result = await auditWebsite("https://example.com/start", async () => ({
    html: '<link rel="canonical" href="/canonical">',
    statusCode: 200,
    finalUrl: "https://example.com/final/page",
  }));
  assert.equal(result.canonicalUrl, "https://example.com/canonical");
});

test("marks HTTP access-denied pages as failed and does not report their metadata as website metadata", () => {
  const outcome = classifyAuditResponse({
    inputUrl: "https://example.com/",
    finalUrl: "https://example.com/",
    statusCode: 403,
    title: "Access Denied",
    firstH1: "Access Denied",
  });
  assert.equal(outcome.auditState, "failed");
  assert.match(outcome.auditError, /HTTP 403 \(access denied\)/);
  assert.equal(outcome.result.statusCode, 403);
  assert.equal(outcome.result.title, undefined);
  assert.equal(outcome.result.firstH1, undefined);
});

test("rejects local and reserved destinations before any network request", async () => {
  assert.equal(isPublicIp("127.0.0.1"), false);
  assert.equal(isPublicIp("10.2.3.4"), false);
  assert.equal(isPublicIp("169.254.1.1"), false);
  assert.equal(isPublicIp("::1"), false);
  assert.equal(isPublicIp("::ffff:7f00:1"), false);
  await assert.rejects(validateWebsiteUrl("http://127.0.0.1/"), /not allowed|network address/i);
  await assert.rejects(validateWebsiteUrl("file:///etc/passwd"), /HTTP or HTTPS/);
});

test("validates email addresses and normalizes their case and whitespace", () => {
  assert.equal(isValidEmailAddress("alex@example.com"), true);
  assert.equal(isValidEmailAddress("a+b@sub.example.co.uk"), true);
  assert.equal(isValidEmailAddress("not-an-email"), false);
  assert.equal(isValidEmailAddress("alex @example.com"), false);
  assert.equal(isValidEmailAddress(`${"a".repeat(250)}@example.com`), false);
});

test("validates and normalizes WhatsApp phone numbers", async () => {
  assert.equal(normalizeWhatsAppPhone(" +1 (555) 555-1234 "), "+15555551234");
  assert.equal(isValidWhatsAppPhone("+15555551234"), true);
  assert.equal(isValidWhatsAppPhone("555-1234"), false);

  const previousMode = process.env.WHATSAPP_MODE;
  process.env.WHATSAPP_MODE = "mock";
  try {
    const result = await sendWhatsAppMessage("+15555551234", {
      leadName: "Avery Sample",
      websiteUrl: "https://example.com/",
    });
    assert.equal(result.success, true);
    assert.equal(result.data.state, "simulated");
    assert.equal(result.data.mode, "mock");
  } finally {
    if (previousMode === undefined) delete process.env.WHATSAPP_MODE;
    else process.env.WHATSAPP_MODE = previousMode;
  }
});

test("live WhatsApp sender posts a personalized message to the Cloud API", async () => {
  const previous = {
    mode: process.env.WHATSAPP_MODE,
    apiVersion: process.env.WHATSAPP_API_VERSION,
    token: process.env.WHATSAPP_TOKEN,
    phoneId: process.env.PHONE_NUMBER_ID,
  };
  const originalFetch = global.fetch;
  Object.assign(process.env, {
    WHATSAPP_MODE: "live",
    WHATSAPP_TOKEN: "test-token",
    PHONE_NUMBER_ID: "test-phone-id",
  });
  let requestUrl;
  let requestBody;
  global.fetch = async (url, options) => {
    requestUrl = url;
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      async json() {
        return { messages: [{ id: "wamid.test-message-id" }] };
      },
    };
  };
  try {
    const result = await sendWhatsAppMessage("+15555551234", {
      leadName: "Avery",
      websiteUrl: "https://example.com/",
      auditState: "complete",
    });
    assert.equal(requestUrl, "https://graph.facebook.com/v27.0/test-phone-id/messages");
    assert.equal(requestBody.to, "15555551234");
    assert.match(requestBody.text.body, /Hi Avery/);
    assert.equal(result.success, true);
    assert.equal(result.data.messageId, "wamid.test-message-id");
    assert.equal(result.data.mode, "live");
  } finally {
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries({
      WHATSAPP_MODE: previous.mode,
      WHATSAPP_API_VERSION: previous.apiVersion,
      WHATSAPP_TOKEN: previous.token,
      PHONE_NUMBER_ID: previous.phoneId,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("health endpoint identifies the active MongoDB database", async () => {
  const server = createApiServer(createTestStore());
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
    const health = await response.json();
    assert.equal(response.status, 200);
    assert.equal(health.database, "mongodb");
    assert.equal(health.databaseName, process.env.MONGODB_DB || "fieldnote");
    assert.equal(health.whatsappMode, process.env.WHATSAPP_MODE || "mock");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Vercel API explains when MONGODB_URI is missing", async () => {
  const previousUri = process.env.MONGODB_URI;
  delete process.env.MONGODB_URI;
  let responseBody;
  const response = {
    setHeader() {},
    end(body) {
      responseBody = JSON.parse(body);
    },
  };
  try {
    await vercelApiHandler({}, response);
    assert.equal(response.statusCode, 503);
    assert.match(responseBody.error, /Missing MONGODB_URI.*Vercel.*redeploy/i);
  } finally {
    if (previousUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = previousUri;
  }
});

test("WhatsApp route requires consent, records one attempt, and promotes mock to live", async () => {
  const previousMode = process.env.WHATSAPP_MODE;
  process.env.WHATSAPP_MODE = "mock";
  const store = createTestStore();
  let sendCount = 0;
  const server = createApiServer(store, async (phone, details) => {
    sendCount += 1;
    assert.equal(phone, "+15555551234");
    assert.equal(details.leadName, "Sample");
    return {
      success: true,
      data: process.env.WHATSAPP_MODE === "mock"
        ? { state: "simulated", messageId: "mock-whatsapp-id", mode: "mock" }
        : { state: "accepted", messageId: "live-whatsapp-id", mode: "live" },
    };
  });
  try {
    const audit = await store.insertAudit({
      input_url: "https://example.com/",
      lead_name: "Sample",
      lead_email: "sample@example.com",
      lead_phone: "+15555551234",
      whatsapp_opt_in: false,
      audit_state: "complete",
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const endpoint = `http://127.0.0.1:${address.port}/api/audits/${audit._id.toHexString()}/whatsapp`;
    const denied = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(denied.status, 403);
    assert.equal(await store.findWhatsAppAttemptByAuditId(audit._id), null);

    audit.whatsapp_opt_in = true;
    const sent = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const result = await sent.json();
    assert.equal(sent.status, 200);
    assert.equal(result.state, "simulated");
    assert.equal(result.mode, "mock");
    assert.match(result.note, /no WhatsApp message was sent/i);
    assert.equal((await store.findWhatsAppAttemptsByAuditId(audit._id))[0].state, "simulated");
    assert.equal((await store.findWhatsAppAttemptsByAuditId(audit._id))[0].mode, "mock");

    process.env.WHATSAPP_MODE = "live";
    const liveSent = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const liveResult = await liveSent.json();
    assert.equal(liveSent.status, 200);
    assert.equal(liveResult.state, "accepted");
    assert.equal(liveResult.mode, "live");
    assert.equal((await store.findWhatsAppAttemptsByAuditId(audit._id)).length, 1);
    assert.equal((await store.findWhatsAppAttemptsByAuditId(audit._id))[0].mode, "live");
    assert.equal(sendCount, 2);

    const repeated = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(repeated.status, 409);

    const removedEmailRoute = await fetch(`${endpoint.slice(0, endpoint.lastIndexOf("/"))}/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(removedEmailRoute.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previousMode === undefined) delete process.env.WHATSAPP_MODE;
    else process.env.WHATSAPP_MODE = previousMode;
  }
});

test("backend dotenv loader reads the project .env first and fills missing values from Backend/.env", () => {
  const rootDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "fieldnote-env-test-"));
  const backendDirectory = path.join(rootDirectory, "Backend");
  fs.mkdirSync(backendDirectory);
  fs.writeFileSync(
    path.join(rootDirectory, ".env"),
    "SMTP_HOST=smtp.root.example.test\nSMTP_PORT=587\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(backendDirectory, ".env"),
    "SMTP_HOST=smtp.backend.example.test\nSMTP_SECURE=false\nSMTP_USER=sender@example.test\nSMTP_PASS=test-password\n",
    "utf8",
  );
  const environment = {};
  try {
    const loadedPaths = loadBackendEnvironment(backendDirectory, environment);
    assert.equal(loadedPaths.length, 2);
    assert.equal(environment.SMTP_HOST, "smtp.root.example.test");
    assert.equal(environment.SMTP_PORT, "587");
    assert.equal(environment.SMTP_SECURE, "false");
    assert.equal(environment.SMTP_USER, "sender@example.test");
    assert.equal(environment.SMTP_PASS, "test-password");
  } finally {
    fs.rmSync(rootDirectory, { recursive: true, force: true });
  }
});

test("SMTP configuration reports missing variable names and creates a Nodemailer transport", () => {
  const missingConfig = {
    SMTP_PORT: "587",
    SMTP_USER: "sender@example.test",
    SMTP_PASS: "test-password",
  };
  assert.deepEqual(getMissingSmtpVariables(missingConfig), ["SMTP_HOST"]);
  assert.throws(
    () => getSmtpConfig(missingConfig),
    (error) => error.message.includes("SMTP_HOST") && !error.message.includes("test-password"),
  );

  const validConfig = {
    SMTP_HOST: "smtp.example.test",
    SMTP_PORT: "587",
    SMTP_SECURE: "false",
    SMTP_USER: "sender@example.test",
    SMTP_PASS: "test-password",
  };
  const transport = createEmailTransport(validConfig);
  assert.equal(typeof transport.verify, "function");
  assert.deepEqual(getSmtpConfig(validConfig), {
    host: "smtp.example.test",
    port: 587,
    secure: false,
    auth: { user: "sender@example.test", pass: "test-password" },
  });
});

test("email send endpoint is loopback-only unless trusted IPs are configured", () => {
  assert.equal(isEmailSendRequestAllowed({ socket: { remoteAddress: "127.0.0.1" } }, {}), true);
  assert.equal(isEmailSendRequestAllowed({ socket: { remoteAddress: "203.0.113.8" } }, {}), false);
  assert.equal(
    isEmailSendRequestAllowed(
      { socket: { remoteAddress: "203.0.113.8" } },
      { EMAIL_FOLLOWUP_ALLOWED_IPS: "198.51.100.2, 203.0.113.8" },
    ),
    true,
  );
});

test("email follow-up sends successfully and saves submitted activity", async () => {
  const previous = {
    smtpHost: process.env.SMTP_HOST,
    smtpPort: process.env.SMTP_PORT,
    smtpSecure: process.env.SMTP_SECURE,
    smtpUser: process.env.SMTP_USER,
    smtpPass: process.env.SMTP_PASS,
    senderName: process.env.SMTP_SENDER_NAME,
  };
  Object.assign(process.env, {
    SMTP_HOST: "smtp.example.test",
    SMTP_PORT: "587",
    SMTP_SECURE: "false",
    SMTP_USER: "sender@example.test",
    SMTP_PASS: "test-password",
    SMTP_SENDER_NAME: "Fieldnote Test",
  });
  const store = createTestStore();
  const audit = await store.insertAudit({
    input_url: "https://example.com/",
    lead_name: "Sample",
    lead_email: "sample@example.test",
    lead_phone: "+97455551234",
    whatsapp_opt_in: false,
    audit_state: "complete",
  });
  let sentOptions;
  let sendCount = 0;
  const mockTransport = {
    async sendMail(options) {
      sendCount += 1;
      sentOptions = options;
      return { messageId: "smtp-message-1", accepted: [options.to] };
    },
  };
  const emailSender = (options) => sendEmail(options, mockTransport);
  const server = createApiServer(store, undefined, undefined, emailSender);
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${server.address().port}/api/audits/${audit._id.toHexString()}/email-followup`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        to: "sample@example.test",
        subject: "Website Audit Follow-up",
        message: "Hello, we reviewed your website.",
      }),
    });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.success, true);
    assert.equal(result.state, "submitted");
    assert.equal(sentOptions.to, "sample@example.test");
    assert.equal(sentOptions.from, '"Fieldnote Test" <sender@example.test>');
    assert.equal(sentOptions.text, "Hello, we reviewed your website.");
    const detailResponse = await fetch(endpoint.replace("/email-followup", ""));
    const detail = await detailResponse.json();
    assert.equal(detail.emailAttempts.length, 1);
    assert.equal(detail.emailAttempts[0].recipient, "sample@example.test");
    assert.equal(detail.emailAttempts[0].subject, "Website Audit Follow-up");
    assert.equal(detail.emailAttempts[0].state, "submitted");
    const duplicateResponse = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        to: "sample@example.test",
        subject: "Website Audit Follow-up",
        message: "Duplicate click",
      }),
    });
    assert.equal(duplicateResponse.status, 409);
    assert.equal(sendCount, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries({
      SMTP_HOST: previous.smtpHost,
      SMTP_PORT: previous.smtpPort,
      SMTP_SECURE: previous.smtpSecure,
      SMTP_USER: previous.smtpUser,
      SMTP_PASS: previous.smtpPass,
      SMTP_SENDER_NAME: previous.senderName,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("email follow-up rejects invalid recipients without requiring a separate email API key", async () => {
  const store = createTestStore();
  const audit = await store.insertAudit({
    input_url: "https://example.com/",
    lead_name: "Sample",
    lead_email: "sample@example.test",
    audit_state: "complete",
  });
  const server = createApiServer(store, undefined, undefined, async () => {
    throw new Error("email sender should not run");
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${server.address().port}/api/leads/${audit._id.toHexString()}/email-followup`;
    const invalid = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to: "not-an-email", subject: "Audit", message: "Hello" }),
    });
    assert.equal(invalid.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("email follow-up records SMTP authentication and connection failures", async () => {
  const previous = {
    smtpHost: process.env.SMTP_HOST,
    smtpPort: process.env.SMTP_PORT,
    smtpSecure: process.env.SMTP_SECURE,
    smtpUser: process.env.SMTP_USER,
    smtpPass: process.env.SMTP_PASS,
  };
  Object.assign(process.env, {
    SMTP_HOST: "smtp.example.test",
    SMTP_PORT: "587",
    SMTP_SECURE: "false",
    SMTP_USER: "sender@example.test",
    SMTP_PASS: "test-password",
  });
  const store = createTestStore();
  const audit = await store.insertAudit({
    input_url: "https://example.com/",
    lead_name: "Sample",
    lead_email: "sample@example.test",
    audit_state: "complete",
  });
  const server = createApiServer(store, undefined, undefined, async () => {
    throw new EmailError("SMTP authentication failed.", 502);
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${server.address().port}/api/audits/${audit._id.toHexString()}/email-followup`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to: "sample@example.test", subject: "Audit", message: "Hello" }),
    });
    assert.equal(response.status, 502);
    const detail = await (await fetch(endpoint.replace("/email-followup", ""))).json();
    assert.equal(detail.emailAttempts.length, 1);
    assert.equal(detail.emailAttempts[0].state, "failed");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries({
      SMTP_HOST: previous.smtpHost,
      SMTP_PORT: previous.smtpPort,
      SMTP_SECURE: previous.smtpSecure,
      SMTP_USER: previous.smtpUser,
      SMTP_PASS: previous.smtpPass,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Nodemailer service maps authentication and connection errors safely", async () => {
  const previous = {
    host: process.env.SMTP_HOST,
    port: process.env.SMTP_PORT,
    secure: process.env.SMTP_SECURE,
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  };
  Object.assign(process.env, {
    SMTP_HOST: "smtp.example.test",
    SMTP_PORT: "587",
    SMTP_SECURE: "false",
    SMTP_USER: "sender@example.test",
    SMTP_PASS: "test-password",
  });
  try {
    await assert.rejects(
      () => sendEmail(
        { to: "recipient@example.test", subject: "Audit", message: "Hello" },
        { sendMail: async () => { const error = new Error("authentication failed"); error.code = "EAUTH"; throw error; } },
      ),
      /SMTP authentication failed/,
    );
    await assert.rejects(
      () => sendEmail(
        { to: "recipient@example.test", subject: "Audit", message: "Hello" },
        { sendMail: async () => { const error = new Error("connection refused"); error.code = "ECONNECTION"; throw error; } },
      ),
      /Could not connect/,
    );
    await assert.rejects(
      () => sendEmail(
        { to: "recipient@example.test", subject: "Audit", message: "Hello" },
        { sendMail: async () => ({ accepted: [], rejected: ["recipient@example.test"] }) },
      ),
      /rejected the recipient email address/,
    );
    assert.deepEqual(getSmtpConfig(), {
      host: "smtp.example.test",
      port: 587,
      secure: false,
      auth: { user: "sender@example.test", pass: "test-password" },
    });
  } finally {
    for (const [key, value] of Object.entries({
      SMTP_HOST: previous.host,
      SMTP_PORT: previous.port,
      SMTP_SECURE: previous.secure,
      SMTP_USER: previous.user,
      SMTP_PASS: previous.pass,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("SMTP diagnostics distinguish auth, TLS, connection, timeout, and recipient failures safely", () => {
  const cases = [
    [{ code: "EAUTH", responseCode: 535, response: "account@example.test secret-password" }, "authentication"],
    [{ code: "ETLS", responseCode: 454, command: "STARTTLS", response: "private-server-detail" }, "tls"],
    [{ code: "ECONNECTION", responseCode: 421 }, "connection"],
    [{ code: "ETIMEDOUT" }, "timeout"],
    [{ code: "EENVELOPE", responseCode: 550, command: "RCPT TO", response: "recipient rejected" }, "recipient"],
  ];
  for (const [error, expectedCategory] of cases) {
    assert.equal(classifySmtpError(error).category, expectedCategory);
  }

  let logArguments;
  const diagnostic = logSmtpFailure(
    {
      code: "EAUTH",
      responseCode: 535,
      response: "account@example.test secret-password private-server-detail",
    },
    "verify",
    (...args) => { logArguments = args; },
  );
  const serializedLog = JSON.stringify(logArguments);
  assert.equal(diagnostic.code, "EAUTH");
  assert.equal(diagnostic.responseCode, 535);
  assert.match(serializedLog, /authentication was rejected/);
  assert.doesNotMatch(serializedLog, /account@example\.test|secret-password|private-server-detail/);
});

test("SMTP verification endpoint is administrator-only and verifies the backend transport", async () => {
  const previousKey = process.env.SMTP_ADMIN_API_KEY;
  process.env.SMTP_ADMIN_API_KEY = "admin-only-test-key";
  const store = createTestStore();
  let verifyCount = 0;
  let shouldFailVerification = false;
  const server = createApiServer(store, undefined, undefined, undefined, async () => {
    verifyCount += 1;
    if (shouldFailVerification) throw new EmailError("SMTP authentication failed.", 502);
    return { verified: true };
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${server.address().port}/api/admin/email/smtp/verify`;
    const unauthorized = await fetch(endpoint, { method: "POST" });
    assert.equal(unauthorized.status, 401);
    assert.equal(verifyCount, 0);

    const verifiedResponse = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: "Bearer admin-only-test-key" },
    });
    assert.equal(verifiedResponse.status, 200);
    assert.equal((await verifiedResponse.json()).verified, true);
    assert.equal(verifyCount, 1);

    shouldFailVerification = true;
    const failedResponse = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: "Bearer admin-only-test-key" },
    });
    assert.equal(failedResponse.status, 502);
    const failure = await failedResponse.json();
    assert.equal(failure.error, "SMTP authentication failed.");
    assert.doesNotMatch(JSON.stringify(failure), /admin-only-test-key|smtp\.example/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previousKey === undefined) delete process.env.SMTP_ADMIN_API_KEY;
    else process.env.SMTP_ADMIN_API_KEY = previousKey;
  }
});

test("SMTP transport verification uses Nodemailer and returns safe errors", async () => {
  let verifyCount = 0;
  const result = await verifySmtpConnection({
    async verify() {
      verifyCount += 1;
    },
  });
  assert.equal(result.verified, true);
  assert.equal(verifyCount, 1);

  await assert.rejects(
    () => verifySmtpConnection({
      async verify() {
        const error = new Error("535 invalid password smtp.secret-provider.test");
        error.code = "EAUTH";
        throw error;
      },
    }),
    (error) => error.message.startsWith("SMTP authentication failed.")
      && !error.message.includes("secret-provider"),
  );
});

test("WhatsApp provider failures are returned and prevent duplicate retries", async () => {
  const previousMode = process.env.WHATSAPP_MODE;
  process.env.WHATSAPP_MODE = "live";
  const store = createTestStore();
  let sendCount = 0;
  const server = createApiServer(store, async () => {
    sendCount += 1;
    return { success: false, error: "WhatsApp API is unavailable." };
  });
  try {
    const audit = await store.insertAudit({
      input_url: "https://example.com/",
      lead_name: "Sample",
      lead_phone: "+15555551234",
      whatsapp_opt_in: true,
      audit_state: "complete",
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${server.address().port}/api/audits/${audit._id.toHexString()}/whatsapp`;

    const failed = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(failed.status, 502);
    assert.match((await failed.json()).error, /WhatsApp API is unavailable/);
    const attempt = await store.findWhatsAppAttemptByAuditId(audit._id);
    assert.equal(attempt.state, "failed");
    assert.match(attempt.error, /WhatsApp API is unavailable/);

    const duplicate = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(duplicate.status, 409);
    assert.equal(sendCount, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previousMode === undefined) delete process.env.WHATSAPP_MODE;
    else process.env.WHATSAPP_MODE = previousMode;
  }
});

test("SkipCash create signature uses documented field order and skips empty optional fields", () => {
  const paymentData = {
    Uid: "uid-1",
    KeyId: "key-1",
    Amount: "49.00",
    FirstName: "Sample",
    LastName: "Person",
    Phone: "+97455551234",
    Email: "sample@example.com",
    Street: "",
    TransactionId: "transaction-1",
    Custom1: "custom-1",
    Subject: "not signed",
  };
  const combined = [
    "Uid=uid-1",
    "KeyId=key-1",
    "Amount=49.00",
    "FirstName=Sample",
    "LastName=Person",
    "Phone=+97455551234",
    "Email=sample@example.com",
    "TransactionId=transaction-1",
    "Custom1=custom-1",
  ].join(",");
  const expected = crypto.createHmac("sha256", "signature-test-key").update(combined).digest("base64");
  assert.equal(generateSkipCashSignature(paymentData, "signature-test-key"), expected);
  assert.equal(createSkipCashAuthorization(paymentData, "signature-test-key"), expected);
});

test("SkipCash status IDs map without treating customer-started as paid", () => {
  assert.equal(mapSkipCashStatus(0).state, "new");
  assert.equal(mapSkipCashStatus(2).state, "paid");
  assert.equal(mapSkipCashStatus(3).state, "cancelled");
  assert.equal(mapSkipCashStatus(6).state, "refunded");
  assert.equal(mapSkipCashStatus(12).state, "customer_started_payment");
  assert.notEqual(mapSkipCashStatus(12).state, "paid");
  assert.throws(() => mapSkipCashStatus(99), /unknown payment status/);
});

test("SkipCash sandbox creates a signed checkout and verifies returned status server-side", async () => {
  const previous = {
    mode: process.env.SKIPCASH_MODE,
    environment: process.env.SKIPCASH_ENVIRONMENT,
    keyId: process.env.SKIPCASH_KEY_ID,
    secretKey: process.env.SKIPCASH_SECRET_KEY,
    clientId: process.env.SKIPCASH_CLIENT_ID,
    webhookKey: process.env.SKIPCASH_WEBHOOK_KEY,
    sandboxUrl: process.env.SKIPCASH_SANDBOX_URL,
    publicAppUrl: process.env.PUBLIC_APP_URL,
  };
  delete process.env.SKIPCASH_ENVIRONMENT;
  Object.assign(process.env, {
    SKIPCASH_MODE: "sandbox",
    SKIPCASH_KEY_ID: "sandbox-key-id",
    SKIPCASH_SECRET_KEY: "sandbox-secret",
    SKIPCASH_CLIENT_ID: "sandbox-client-id",
    SKIPCASH_WEBHOOK_KEY: "sandbox-webhook-key",
    PUBLIC_APP_URL: "https://app.example.test",
  });
  const store = createTestStore();
  const audit = await store.insertAudit({
    input_url: "https://example.com/",
    lead_name: "Sample",
    lead_email: "sample@example.com",
    audit_state: "complete",
  });
  let createdRequest;
  let providerStatus = "new";
  const server = createApiServer(store, undefined, async (url, options) => {
    if (options.method === "POST") {
      createdRequest = { url, options, body: JSON.parse(options.body) };
      return {
        ok: true,
        async json() {
          return {
            resultObj: {
              id: "sandbox-provider-id",
              payUrl: "https://skipcashtest.azurewebsites.net/pay/sandbox-provider-id",
              status: "new",
              statusId: 0,
              amount: createdRequest.body.Amount,
              currency: "QAR",
              transactionId: createdRequest.body.TransactionId,
              custom1: createdRequest.body.Custom1,
            },
          };
        },
      };
    }
    assert.equal(url, "https://skipcashtest.azurewebsites.net/api/v1/payments/sandbox-provider-id");
    assert.equal(options.headers.Authorization, "sandbox-client-id");
    return {
      ok: true,
      async json() {
        return {
          resultObj: {
            id: "sandbox-provider-id",
            amount: "49.00",
            currency: "QAR",
            status: providerStatus,
            statusId: providerStatus === "paid" ? 2 : 0,
            transactionId: createdRequest.body.TransactionId,
            custom1: createdRequest.body.Custom1,
            finishedDate: providerStatus === "paid" ? "2026-12-22T10:00:00Z" : null,
            visaId: providerStatus === "paid" ? "visa-test-reference" : null,
          },
        };
      },
    };
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const root = `http://127.0.0.1:${server.address().port}/api`;
    const checkoutResponse = await fetch(`${root}/audits/${audit._id.toHexString()}/payments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ firstName: "Sample", lastName: "Person", phone: "+97455551234" }),
    });
    const checkoutResult = await checkoutResponse.json();
    assert.equal(checkoutResponse.status, 201);
    assert.equal(checkoutResult.mode, "sandbox");
    assert.equal(checkoutResult.payment.state, "new");
    assert.equal(checkoutResult.payment.status_id, 0);
    assert.ok(checkoutResult.payment.transaction_id);
    assert.equal(checkoutResult.payment.checkout_url, "https://skipcashtest.azurewebsites.net/pay/sandbox-provider-id");
    assert.equal(createdRequest.url, "https://skipcashtest.azurewebsites.net/api/v1/payments");
    assert.equal(createdRequest.body.Amount, "49.00");
    assert.equal(createdRequest.body.Email, "sample@example.com");
    assert.match(createdRequest.body.ReturnUrl, /\/payment\/return\?paymentId=/);
    assert.match(createdRequest.body.WebhookUrl, /\/api\/webhooks\/skipcash$/);
    assert.ok(createdRequest.body.Custom1);
    assert.equal(createdRequest.body.Subject, "Extended Website Audit");
    assert.ok(createdRequest.body.Description);
    assert.equal(
      createdRequest.options.headers.Authorization,
      createSkipCashAuthorization(createdRequest.body, "sandbox-secret"),
    );

    const refreshResponse = await fetch(`${root}/payments/${checkoutResult.payment.id}/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const refreshResult = await refreshResponse.json();
    assert.equal(refreshResponse.status, 200);
    assert.equal(refreshResult.payment.state, "new");
    providerStatus = "paid";
    const paidResponse = await fetch(`${root}/payments/${checkoutResult.payment.id}/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const paidResult = await paidResponse.json();
    assert.equal(paidResponse.status, 200);
    assert.equal(paidResult.payment.state, "paid");
    assert.equal((await store.findPaymentsByAuditId(audit._id))[0].provider_status, "paid");

    const newCheckoutResponse = await fetch(`${root}/payments/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        auditId: audit._id.toHexString(),
        amount: "49.00",
        currency: "QAR",
        customer: { name: "Sample Person", email: "sample@example.com", phone: "+97455551234" },
      }),
    });
    const newCheckout = await newCheckoutResponse.json();
    assert.equal(newCheckoutResponse.status, 201);
    assert.equal(newCheckout.paymentUrl, "https://skipcashtest.azurewebsites.net/pay/sandbox-provider-id");
    assert.ok(newCheckout.paymentId);
    const statusResponse = await fetch(`${root}/payments/${newCheckout.paymentId}`);
    const statusResult = await statusResponse.json();
    assert.equal(statusResponse.status, 200);
    assert.equal(statusResult.status, "paid");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries({
      SKIPCASH_MODE: previous.mode,
      SKIPCASH_ENVIRONMENT: previous.environment,
      SKIPCASH_KEY_ID: previous.keyId,
      SKIPCASH_SECRET_KEY: previous.secretKey,
      SKIPCASH_CLIENT_ID: previous.clientId,
      SKIPCASH_WEBHOOK_KEY: previous.webhookKey,
      SKIPCASH_SANDBOX_URL: previous.sandboxUrl,
      PUBLIC_APP_URL: previous.publicAppUrl,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("SkipCash payment creation selects its configured sandbox or production URL", async () => {
  const previous = {
    environment: process.env.SKIPCASH_ENVIRONMENT,
    mode: process.env.SKIPCASH_MODE,
    sandboxUrl: process.env.SKIPCASH_SANDBOX_URL,
    productionUrl: process.env.SKIPCASH_PRODUCTION_URL,
    keyId: process.env.SKIPCASH_KEY_ID,
    secretKey: process.env.SKIPCASH_SECRET_KEY,
    clientId: process.env.SKIPCASH_CLIENT_ID,
    webhookKey: process.env.SKIPCASH_WEBHOOK_KEY,
  };
  Object.assign(process.env, {
    SKIPCASH_KEY_ID: "test-key-id",
    SKIPCASH_SECRET_KEY: "test-secret",
    SKIPCASH_CLIENT_ID: "test-client",
    SKIPCASH_WEBHOOK_KEY: "test-webhook",
    SKIPCASH_SANDBOX_URL: "https://sandbox.example.test",
    SKIPCASH_PRODUCTION_URL: "https://production.example.test",
  });
  delete process.env.SKIPCASH_MODE;
  const urls = [];
  const fetchMock = async (url, options) => {
    urls.push(url);
    const host = new URL(url).hostname;
    const body = JSON.parse(options.body);
    return {
      ok: true,
      async json() {
        return {
          resultObj: {
            id: `payment-${urls.length}`,
            payUrl: `https://${host}/pay/${urls.length}`,
            amount: body.Amount,
            currency: "QAR",
            transactionId: body.TransactionId,
            custom1: body.Custom1,
            status: "new",
            statusId: 0,
          },
        };
      },
    };
  };
  const input = {
    amount: 49,
    currency: "QAR",
    orderId: "order-123",
    customerName: "Sample Person",
    customerEmail: "sample@example.com",
    customerPhone: "+97455551234",
    returnUrl: "https://app.example.test/?payment-return=order-123",
    cancelUrl: "https://app.example.test/?payment-cancel=order-123",
  };
  try {
    process.env.SKIPCASH_ENVIRONMENT = "sandbox";
    await createSkipCashPayment(input, fetchMock);
    process.env.SKIPCASH_ENVIRONMENT = "production";
    await createSkipCashPayment(input, fetchMock);
    assert.deepEqual(urls, [
      "https://sandbox.example.test/api/v1/payments",
      "https://production.example.test/api/v1/payments",
    ]);
  } finally {
    for (const [key, value] of Object.entries({
      SKIPCASH_ENVIRONMENT: previous.environment,
      SKIPCASH_MODE: previous.mode,
      SKIPCASH_SANDBOX_URL: previous.sandboxUrl,
      SKIPCASH_PRODUCTION_URL: previous.productionUrl,
      SKIPCASH_KEY_ID: previous.keyId,
      SKIPCASH_SECRET_KEY: previous.secretKey,
      SKIPCASH_CLIENT_ID: previous.clientId,
        SKIPCASH_WEBHOOK_KEY: previous.webhookKey,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("SkipCash rejects unsuccessful or malformed payment creation responses", async () => {
  const previous = {
    environment: process.env.SKIPCASH_ENVIRONMENT,
    keyId: process.env.SKIPCASH_KEY_ID,
    secretKey: process.env.SKIPCASH_SECRET_KEY,
    clientId: process.env.SKIPCASH_CLIENT_ID,
    webhookKey: process.env.SKIPCASH_WEBHOOK_KEY,
  };
  Object.assign(process.env, {
    SKIPCASH_ENVIRONMENT: "sandbox",
    SKIPCASH_KEY_ID: "test-key-id",
    SKIPCASH_SECRET_KEY: "test-secret",
    SKIPCASH_CLIENT_ID: "test-client",
    SKIPCASH_WEBHOOK_KEY: "test-webhook",
  });
  try {
    await assert.rejects(createSkipCashPayment({
      amount: "49.00",
      currency: "QAR",
      orderId: "transaction-001",
      customerName: "Sample Person",
      customerEmail: "sample@example.com",
      customerPhone: "+97455551234",
      returnUrl: "https://app.example.test/payment/return?paymentId=abc",
    }, async () => ({
      ok: false,
      async json() {
        return { hasError: true, errorMessage: "Invalid merchant key." };
      },
    })), /SkipCash checkout failed: Invalid merchant key/);
  } finally {
    for (const [key, value] of Object.entries({
      SKIPCASH_ENVIRONMENT: previous.environment,
      SKIPCASH_KEY_ID: previous.keyId,
      SKIPCASH_SECRET_KEY: previous.secretKey,
      SKIPCASH_CLIENT_ID: previous.clientId,
      SKIPCASH_WEBHOOK_KEY: previous.webhookKey,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("SkipCash webhook authenticates documented fields and applies status idempotently", async () => {
  const previous = {
    webhookKey: process.env.SKIPCASH_WEBHOOK_KEY,
    environment: process.env.SKIPCASH_ENVIRONMENT,
  };
  process.env.SKIPCASH_WEBHOOK_KEY = "test-webhook-key";
  delete process.env.SKIPCASH_ENVIRONMENT;
  const store = createTestStore();
  const audit = await store.insertAudit({
    input_url: "https://example.com/",
    lead_name: "Sample",
    lead_email: "sample@example.com",
    audit_state: "complete",
  });
  const payment = await store.insertPayment({
    audit_id: audit._id,
    provider_reference: "provider-payment-001",
    merchant_transaction_id: "transaction-001",
    custom1: "custom-uuid-001",
    amount_cents: 4900,
    currency: "QAR",
    state: "pending",
  });
  const server = createApiServer(store);
  const rawBody = JSON.stringify({
    PaymentId: payment.provider_reference,
    Amount: "49.00",
    StatusId: 2,
    TransactionId: payment.merchant_transaction_id,
    Custom1: payment.custom1,
    VisaId: "visa-001",
  });
  const notification = JSON.parse(rawBody);
  const signature = generateSkipCashWebhookSignature(notification, process.env.SKIPCASH_WEBHOOK_KEY);
  const signedFields = [
    "PaymentId=provider-payment-001",
    "Amount=49.00",
    "StatusId=2",
    "TransactionId=transaction-001",
    "Custom1=custom-uuid-001",
    "VisaId=visa-001",
  ].join(",");
  assert.equal(
    signature,
    crypto.createHmac("sha256", "test-webhook-key").update(signedFields).digest("base64"),
  );
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${server.address().port}/api/webhooks/skipcash`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: signature },
      body: rawBody,
    });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.payment.state, "paid");
    assert.equal(result.payment.status_id, 2);
    assert.equal(result.duplicate, false);
    const replayResponse = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: signature },
      body: rawBody,
    });
    const replay = await replayResponse.json();
    assert.equal(replayResponse.status, 200);
    assert.equal(replay.duplicate, true);

    const lateFailure = { ...notification, StatusId: 4 };
    const lateFailureBody = JSON.stringify(lateFailure);
    const lateFailureResponse = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: generateSkipCashWebhookSignature(lateFailure, process.env.SKIPCASH_WEBHOOK_KEY),
      },
      body: lateFailureBody,
    });
    const lateFailureResult = await lateFailureResponse.json();
    assert.equal(lateFailureResponse.status, 200);
    assert.equal(lateFailureResult.payment.state, "paid");

    const badAmount = { ...notification, Amount: "48.00" };
    const badAmountResponse = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: generateSkipCashWebhookSignature(badAmount, process.env.SKIPCASH_WEBHOOK_KEY),
      },
      body: JSON.stringify(badAmount),
    });
    assert.equal(badAmountResponse.status, 400);
    assert.throws(() => verifySkipCashWebhook({
      headers: { authorization: "invalid" },
      body: notification,
    }), /signature is invalid/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries({
      SKIPCASH_WEBHOOK_KEY: previous.webhookKey,
      SKIPCASH_ENVIRONMENT: previous.environment,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("verified payment notifications are idempotent and do not regress a final state", async () => {
  const store = createTestStore();
  const audit = await store.insertAudit({
    input_url: "https://example.com/",
    lead_name: "Sample",
    lead_email: "sample@example.com",
    audit_state: "complete",
  });
  const payment = await store.insertPayment({
    audit_id: audit._id,
    provider_reference: "mock-payment-reference",
    amount_cents: 4900,
    currency: "QAR",
    state: "pending",
  });
  const secret = "test-webhook-secret";
  const rawBody = JSON.stringify({
    eventId: "event-001",
    paymentReference: payment.provider_reference,
    status: "paid",
  });
  const signature = signPaymentEvent(rawBody, secret);

  const first = await processPaymentNotification(store, rawBody, signature, secret);
  assert.equal(first.duplicate, false);
  assert.equal(first.payment.state, "paid");
  const replay = await processPaymentNotification(store, rawBody, signature, secret);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.payment.state, "paid");
  const lateFailure = JSON.stringify({
    eventId: "event-002",
    paymentReference: payment.provider_reference,
    status: "failed",
  });
  const noRegression = await processPaymentNotification(store, lateFailure, signPaymentEvent(lateFailure, secret), secret);
  assert.equal(noRegression.payment.state, "paid");
  assert.equal((await store.findPaymentsByAuditId(audit._id))[0].processed_event_ids.length, 2);
  await assert.rejects(processPaymentNotification(store, rawBody, "invalid", secret), /signature is invalid/);
});
