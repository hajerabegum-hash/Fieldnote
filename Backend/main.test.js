const test = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const {
  auditWebsite,
  classifyAuditResponse,
  createApiServer,
  createPayment,
  extractMetadata,
  isPublicIp,
  isValidIndianMobile,
  processPaymentNotification,
  signPaymentEvent,
  validateWebsiteUrl,
} = require("./main");

function createTestStore() {
  const audits = new Map();
  const messages = [];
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
        latest_message_state: messages.filter((message) => message.audit_id.equals(row._id)).at(-1)?.state || null,
        latest_payment_state: payments.filter((payment) => payment.audit_id.equals(row._id)).at(-1)?.state || null,
      }));
    },
    async findMessagesByAuditId(id) {
      return messages.filter((message) => message.audit_id.equals(id));
    },
    async findPaymentsByAuditId(id) {
      return payments.filter((payment) => payment.audit_id.equals(id));
    },
    async hasMessageAttempt(auditId) {
      return messages.some((message) => message.audit_id.equals(auditId));
    },
    async insertMessageAttempt(auditId) {
      const message = {
        _id: new ObjectId(),
        audit_id: auditId,
        state: "pending",
        provider_message_id: null,
        error: null,
        created_at: new Date().toISOString(),
      };
      messages.push(message);
      return message;
    },
    async updateMessageAttempt(id, changes) {
      const message = messages.find((candidate) => candidate._id.equals(id));
      Object.assign(message, changes);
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

test("accepts Indian mobile numbers in +91 format only", () => {
  assert.equal(isValidIndianMobile("+919876543210"), true);
  assert.equal(isValidIndianMobile("+91987654321"), false);
  assert.equal(isValidIndianMobile("+97400000000"), false);
  assert.equal(isValidIndianMobile("+911234567890"), false);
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
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("WhatsApp sends require saved opt-in and mock sends are recorded", async () => {
  const previousMode = process.env.WHATSAPP_MODE;
  process.env.WHATSAPP_MODE = "mock";
  const store = createTestStore();
  const server = createApiServer(store);
  try {
    const audit = await store.insertAudit({
      input_url: "https://example.com/",
      lead_name: "Sample",
      lead_phone: "+919876543210",
      whatsapp_opt_in: false,
      audit_state: "complete",
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const endpoint = `http://127.0.0.1:${address.port}/api/audits/${audit._id.toHexString()}/messages`;
    const denied = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(denied.status, 403);
    assert.equal(await store.hasMessageAttempt(audit._id), false);

    audit.whatsapp_opt_in = true;
    const sent = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const result = await sent.json();
    assert.equal(sent.status, 200);
    assert.equal(result.state, "accepted");
    assert.equal(result.mode, "mock");
    assert.equal((await store.findMessagesByAuditId(audit._id))[0].state, "accepted");
    const repeated = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(repeated.status, 409);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previousMode === undefined) delete process.env.WHATSAPP_MODE;
    else process.env.WHATSAPP_MODE = previousMode;
  }
});

test("verified payment notifications are idempotent and do not regress a final state", async () => {
  const store = createTestStore();
  const audit = await store.insertAudit({
    input_url: "https://example.com/",
    lead_name: "Sample",
    lead_phone: "+919876543210",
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
