const test = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const vercelApiHandler = require("../api/[...path]");
const {
  AppError,
  auditWebsite,
  classifyAuditResponse,
  createApiServer,
  createPayment,
  createSkipCashAuthorization,
  extractMetadata,
  isPublicIp,
  isValidEmailAddress,
  processPaymentNotification,
  signPaymentEvent,
  sendEmailFollowup,
  validateWebsiteUrl,
} = require("./main");

function createTestStore() {
  const audits = new Map();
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
        latest_email_state: emailAttempts.filter((attempt) => attempt.audit_id.equals(row._id)).at(-1)?.state || null,
        latest_email_mode: emailAttempts.filter((attempt) => attempt.audit_id.equals(row._id)).at(-1)?.mode || null,
        latest_payment_state: payments.filter((payment) => payment.audit_id.equals(row._id)).at(-1)?.state || null,
      }));
    },
    async findEmailAttemptsByAuditId(id) {
      return emailAttempts.filter((attempt) => attempt.audit_id.equals(id));
    },
    async findPaymentsByAuditId(id) {
      return payments.filter((payment) => payment.audit_id.equals(id));
    },
    async findEmailAttemptByAuditId(auditId) {
      return emailAttempts.find((attempt) => attempt.audit_id.equals(auditId)) || null;
    },
    async claimMockEmailAttempt(auditId) {
      const attempt = emailAttempts.find((candidate) => candidate.audit_id.equals(auditId));
      const claimable = attempt && (
        (attempt.mode === "mock" && ["accepted", "simulated"].includes(attempt.state))
        || (!attempt.mode && attempt.state === "accepted")
      );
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
    async claimRetryableEmailAttempt(auditId) {
      const attempt = emailAttempts.find((candidate) => candidate.audit_id.equals(auditId));
      const claimable = attempt
        && attempt.mode === "live"
        && attempt.state === "failed"
        && (attempt.retryable === true || (attempt.retryable === undefined && /EAUTH|535/.test(attempt.error || "")));
      if (!claimable) return null;
      Object.assign(attempt, {
        state: "pending",
        retryable: false,
        message_id: null,
        error: null,
        created_at: new Date().toISOString(),
      });
      return attempt;
    },
    async insertEmailAttempt(auditId, mode) {
      const attempt = {
        _id: new ObjectId(),
        audit_id: auditId,
        state: "pending",
        mode,
        message_id: null,
        error: null,
        created_at: new Date().toISOString(),
      };
      emailAttempts.push(attempt);
      return attempt;
    },
    async updateEmailAttempt(id, changes) {
      const attempt = emailAttempts.find((candidate) => candidate._id.equals(id));
      Object.assign(attempt, changes);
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
    async updatePendingPayment(id, changes) {
      const payment = await this.findPaymentById(id);
      if (!payment) throw new Error("Payment was not found.");
      if (payment.state === "pending") {
        Object.assign(payment, changes, { updated_at: new Date().toISOString() });
      }
      return payment;
    },
    async findPaymentByReference(reference) {
      return payments.find((payment) => payment.provider_reference === reference) || null;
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

test("live email sends a personalized thank-you through the configured SMTP transport", async () => {
  const keys = [
    "EMAIL_MODE",
    "SMTP_HOST",
    "SMTP_PORT",
    "SMTP_SECURE",
    "SMTP_USER",
    "SMTP_PASS",
    "EMAIL_FROM",
    "EMAIL_REPLY_TO",
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  let capturedConfig;
  let capturedMail;
  try {
    process.env.EMAIL_MODE = "live";
    process.env.SMTP_HOST = "smtp.example.com";
    process.env.SMTP_PORT = "587";
    process.env.SMTP_SECURE = "false";
    process.env.SMTP_USER = "smtp-user";
    process.env.SMTP_PASS = "smtp-test-password";
    process.env.EMAIL_FROM = "Fieldnote <updates@example.com>";
    process.env.EMAIL_REPLY_TO = "support@example.com";

    const result = await sendEmailFollowup(" Alex@Example.com ", {
      leadName: "Avery Sample",
      websiteUrl: "https://example.com/path",
    }, (config) => {
      capturedConfig = config;
      return {
        async sendMail(mail) {
          capturedMail = mail;
          return { accepted: [mail.to], rejected: [], messageId: "<smtp-message-id>" };
        },
      };
    });

    assert.deepEqual(capturedConfig, {
      host: "smtp.example.com",
      port: 587,
      secure: false,
      auth: { user: "smtp-user", pass: "smtp-test-password" },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 20000,
    });
    assert.equal(capturedMail.to, "alex@example.com");
    assert.equal(capturedMail.from, "Fieldnote <updates@example.com>");
    assert.equal(capturedMail.replyTo, "support@example.com");
    assert.equal(capturedMail.subject, "Thank you for sharing your website");
    assert.match(capturedMail.text, /Thank you for sharing example\.com/);
    assert.equal(result.state, "accepted");
    assert.equal(result.messageId, "<smtp-message-id>");
    assert.equal(result.mode, "live");
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("Gmail SMTP defaults use the authenticated account as host and sender when omitted", async () => {
  const keys = ["EMAIL_MODE", "SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASS", "EMAIL_FROM"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  let capturedConfig;
  let capturedMail;
  try {
    process.env.EMAIL_MODE = "live";
    process.env.SMTP_USER = "sender@gmail.com";
    process.env.SMTP_PASS = "test app-password";
    for (const key of ["SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "EMAIL_FROM"]) delete process.env[key];

    await sendEmailFollowup("lead@example.com", {
      leadName: "Avery Sample",
      websiteUrl: "https://example.com/",
    }, (config) => {
      capturedConfig = config;
      return {
        async sendMail(mail) {
          capturedMail = mail;
          return { accepted: [mail.to], rejected: [] };
        },
      };
    });

    assert.equal(capturedConfig.host, "smtp.gmail.com");
    assert.equal(capturedConfig.port, 465);
    assert.equal(capturedConfig.secure, true);
    assert.equal(capturedConfig.auth.pass, "testapp-password");
    assert.equal(capturedMail.from, "sender@gmail.com");
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("Gmail authentication failures explain App Password requirements and are retryable", async () => {
  const keys = ["EMAIL_MODE", "SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASS", "EMAIL_FROM"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    process.env.EMAIL_MODE = "live";
    process.env.SMTP_USER = "sender@gmail.com";
    process.env.SMTP_PASS = "test-app-password";
    for (const key of ["SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "EMAIL_FROM"]) delete process.env[key];

    await assert.rejects(
      sendEmailFollowup("lead@example.com", {
        leadName: "Avery Sample",
        websiteUrl: "https://example.com/",
      }, () => ({
        async sendMail() {
          const error = new Error("Invalid login");
          error.code = "EAUTH";
          error.responseCode = 535;
          throw error;
        },
      })),
      (error) => {
        assert.match(error.message, /Google App Password/);
        assert.equal(error.retryable, true);
        return true;
      },
    );
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("live email sends reject invalid addresses before creating an SMTP transport", async () => {
  const keys = ["EMAIL_MODE", "SMTP_HOST", "SMTP_USER", "SMTP_PASS", "EMAIL_FROM"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.EMAIL_MODE = "live";
  process.env.SMTP_HOST = "smtp.example.com";
  process.env.SMTP_USER = "smtp-user";
  process.env.SMTP_PASS = "smtp-test-password";
  process.env.EMAIL_FROM = "Fieldnote <updates@example.com>";
  let called = false;
  try {
    await assert.rejects(
      sendEmailFollowup("invalid-email", { leadName: "Sample", websiteUrl: "https://example.com" }, () => { called = true; }),
      /valid recipient email address/,
    );
    assert.equal(called, false);
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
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
    assert.equal(health.emailMode, process.env.EMAIL_MODE || "mock");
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

test("email sends require saved opt-in and mock sends are recorded", async () => {
  const previousMode = process.env.EMAIL_MODE;
  process.env.EMAIL_MODE = "mock";
  const store = createTestStore();
  const server = createApiServer(store, async () => process.env.EMAIL_MODE === "mock"
    ? { state: "simulated", messageId: "mock-email-id", mode: "mock" }
    : { state: "accepted", messageId: "smtp-email-id", mode: "live" });
  try {
    const audit = await store.insertAudit({
      input_url: "https://example.com/",
      lead_name: "Sample",
      lead_email: "sample@example.com",
      email_opt_in: false,
      audit_state: "complete",
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const endpoint = `http://127.0.0.1:${address.port}/api/audits/${audit._id.toHexString()}/email`;
    const denied = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(denied.status, 403);
    assert.equal(await store.findEmailAttemptByAuditId(audit._id), null);

    audit.email_opt_in = true;
    const sent = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const result = await sent.json();
    assert.equal(sent.status, 200);
    assert.equal(result.state, "simulated");
    assert.equal(result.mode, "mock");
    assert.match(result.note, /no email was sent/i);
    assert.equal((await store.findEmailAttemptsByAuditId(audit._id))[0].state, "simulated");
    assert.equal((await store.findEmailAttemptsByAuditId(audit._id))[0].mode, "mock");

    process.env.EMAIL_MODE = "live";
    const liveSent = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const liveResult = await liveSent.json();
    assert.equal(liveSent.status, 200);
    assert.equal(liveResult.state, "accepted");
    assert.equal(liveResult.mode, "live");
    assert.equal((await store.findEmailAttemptsByAuditId(audit._id)).length, 1);
    assert.equal((await store.findEmailAttemptsByAuditId(audit._id))[0].mode, "live");

    const repeated = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(repeated.status, 409);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previousMode === undefined) delete process.env.EMAIL_MODE;
    else process.env.EMAIL_MODE = previousMode;
  }
});

test("SMTP authentication failures can be retried after credentials are corrected", async () => {
  const previousMode = process.env.EMAIL_MODE;
  process.env.EMAIL_MODE = "live";
  const store = createTestStore();
  let sendCount = 0;
  const server = createApiServer(store, async () => {
    sendCount += 1;
    if (sendCount === 1) {
      throw new AppError("SMTP authentication failed (EAUTH).", 502, { retryable: true });
    }
    return { state: "accepted", messageId: "smtp-email-id", mode: "live" };
  });
  try {
    const audit = await store.insertAudit({
      input_url: "https://example.com/",
      lead_name: "Sample",
      lead_email: "sample@example.com",
      email_opt_in: true,
      audit_state: "complete",
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${server.address().port}/api/audits/${audit._id.toHexString()}/email`;

    const failed = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(failed.status, 502);
    const attempt = await store.findEmailAttemptByAuditId(audit._id);
    assert.equal(attempt.retryable, true);
    delete attempt.retryable;
    assert.match(attempt.error, /EAUTH/);

    const retried = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(retried.status, 200);
    assert.equal((await retried.json()).state, "accepted");
    assert.equal(sendCount, 2);

    const repeated = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(repeated.status, 409);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previousMode === undefined) delete process.env.EMAIL_MODE;
    else process.env.EMAIL_MODE = previousMode;
  }
});

test("SkipCash sandbox creates a signed checkout and verifies returned status server-side", async () => {
  const previous = {
    mode: process.env.SKIPCASH_MODE,
    keyId: process.env.SKIPCASH_KEY_ID,
    secretKey: process.env.SKIPCASH_SECRET_KEY,
    clientId: process.env.SKIPCASH_CLIENT_ID,
    publicAppUrl: process.env.PUBLIC_APP_URL,
  };
  Object.assign(process.env, {
    SKIPCASH_MODE: "sandbox",
    SKIPCASH_KEY_ID: "sandbox-key-id",
    SKIPCASH_SECRET_KEY: "sandbox-secret",
    SKIPCASH_CLIENT_ID: "sandbox-client-id",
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
    assert.equal(checkoutResult.payment.state, "pending");
    assert.equal(checkoutResult.payment.checkout_url, "https://skipcashtest.azurewebsites.net/pay/sandbox-provider-id");
    assert.equal(createdRequest.url, "https://skipcashtest.azurewebsites.net/api/v1/payments");
    assert.equal(createdRequest.body.Amount, "49.00");
    assert.equal(createdRequest.body.Email, "sample@example.com");
    assert.match(createdRequest.body.ReturnUrl, /payment-return=/);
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
    assert.equal(refreshResult.payment.state, "pending");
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
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries({
      SKIPCASH_MODE: previous.mode,
      SKIPCASH_KEY_ID: previous.keyId,
      SKIPCASH_SECRET_KEY: previous.secretKey,
      SKIPCASH_CLIENT_ID: previous.clientId,
      PUBLIC_APP_URL: previous.publicAppUrl,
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
  const payment = await createPayment(store, audit._id);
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
