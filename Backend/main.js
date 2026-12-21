const http = require("node:http");
const https = require("node:https");
const dns = require("node:dns").promises;
const net = require("node:net");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { MongoClient, ObjectId } = require("mongodb");

const ROOT = path.resolve(__dirname, "..");
const MAX_HTML_BYTES = 1_000_000;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 4;
const EXTENDED_AUDIT_PRICE_CENTS = 4900;
const CURRENCY = "QAR";

function loadEnvFile(filePath = path.join(ROOT, ".env")) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  }
}

class AppError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

function toMongoId(value) {
  if (value instanceof ObjectId) return value;
  if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value)) {
    throw new AppError("Record was not found.", 404);
  }
  return new ObjectId(value);
}

function paymentView(payment) {
  return {
    id: payment._id.toHexString(),
    audit_id: payment.audit_id.toHexString(),
    provider_reference: payment.provider_reference,
    amount_cents: payment.amount_cents,
    currency: payment.currency,
    state: payment.state,
    checkout_url: payment.checkout_url,
    created_at: payment.created_at,
    updated_at: payment.updated_at,
  };
}

function createMongoStore(database) {
  const audits = database.collection("audits");
  const messages = database.collection("message_attempts");
  const payments = database.collection("payments");

  return {
    async initialize() {
      await Promise.all([
        audits.createIndex({ created_at: -1 }),
        messages.createIndex({ audit_id: 1 }, { unique: true }),
        payments.createIndex({ audit_id: 1, created_at: -1 }),
        payments.createIndex({ provider_reference: 1 }, { unique: true }),
        payments.createIndex({ processed_event_ids: 1 }, { unique: true, sparse: true }),
      ]);
    },
    async ping() {
      await database.command({ ping: 1 });
    },
    async findSeedAudit() {
      return audits.findOne({ input_url: "https://example.com/", lead_name: "Avery Sample" });
    },
    async insertAudit(document) {
      const created = { ...document, created_at: new Date().toISOString() };
      const result = await audits.insertOne(created);
      return audits.findOne({ _id: result.insertedId });
    },
    async findAuditById(id) {
      return audits.findOne({ _id: toMongoId(id) });
    },
    async listAudits() {
      const rows = await audits.find().sort({ created_at: -1 }).limit(50).toArray();
      return Promise.all(rows.map(async (row) => {
        const [message, payment] = await Promise.all([
          messages.findOne({ audit_id: row._id }, { sort: { created_at: -1 } }),
          payments.findOne({ audit_id: row._id }, { sort: { created_at: -1 } }),
        ]);
        return {
          ...row,
          latest_message_state: message ? message.state : null,
          latest_payment_state: payment ? payment.state : null,
        };
      }));
    },
    async findMessagesByAuditId(id) {
      return messages.find({ audit_id: toMongoId(id) }).sort({ created_at: -1 }).toArray();
    },
    async findPaymentsByAuditId(id) {
      return payments.find({ audit_id: toMongoId(id) }).sort({ created_at: -1 }).toArray();
    },
    async hasMessageAttempt(auditId) {
      return Boolean(await messages.findOne({ audit_id: toMongoId(auditId) }, { projection: { _id: 1 } }));
    },
    async insertMessageAttempt(auditId) {
      const document = {
        audit_id: toMongoId(auditId),
        state: "pending",
        provider_message_id: null,
        error: null,
        created_at: new Date().toISOString(),
      };
      try {
        const result = await messages.insertOne(document);
        return { ...document, _id: result.insertedId };
      } catch (error) {
        if (error.code === 11000) throw new AppError("Only one WhatsApp test attempt is allowed per audit.", 409);
        throw error;
      }
    },
    async updateMessageAttempt(id, changes) {
      await messages.updateOne({ _id: toMongoId(id) }, { $set: changes });
    },
    async insertPayment(document) {
      const now = new Date().toISOString();
      const payment = { ...document, created_at: now, updated_at: now };
      const result = await payments.insertOne(payment);
      return payments.findOne({ _id: result.insertedId });
    },
    async findPaymentByReference(reference) {
      return payments.findOne({ provider_reference: reference });
    },
    async applyPaymentNotification(event) {
      const payment = await payments.findOne({ provider_reference: event.paymentReference });
      if (!payment) return null;
      const now = new Date().toISOString();
      try {
        const result = await payments.updateOne(
          { _id: payment._id, processed_event_ids: { $ne: event.eventId } },
          [{
            $set: {
              processed_event_ids: {
                $concatArrays: [{ $ifNull: ["$processed_event_ids", []] }, { $literal: [event.eventId] }],
              },
              notifications: {
                $concatArrays: [
                  { $ifNull: ["$notifications", []] },
                  { $literal: [{ event_id: event.eventId, status: event.status, processed_at: now }] },
                ],
              },
              state: { $cond: [{ $eq: ["$state", "pending"] }, { $literal: event.status }, "$state"] },
              updated_at: { $literal: now },
            },
          }],
        );
        return {
          payment: await payments.findOne({ _id: payment._id }),
          duplicate: result.modifiedCount === 0,
        };
      } catch (error) {
        if (error.code !== 11000) throw error;
        const eventOwner = await payments.findOne({ processed_event_ids: event.eventId });
        if (eventOwner && !eventOwner._id.equals(payment._id)) {
          throw new AppError("Payment notification event ID was already used for another payment.", 409);
        }
        return { payment: await payments.findOne({ _id: payment._id }), duplicate: true };
      }
    },
  };
}

function isPublicIpv4(address) {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 0 && c === 2) || (b === 88 && c === 99))) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a === 240) return false;
  return true;
}

function isPublicIp(address) {
  const family = net.isIP(address);
  if (family === 4) return isPublicIpv4(address);
  if (family !== 6) return false;
  const normalized = address.toLowerCase();
  if (normalized.startsWith("::ffff:")) return false;
  const expanded = normalized.split(":");
  const first = parseInt(expanded[0] || "0", 16);
  return (first & 0xe000) === 0x2000 && !normalized.startsWith("2001:db8:");
}

async function resolvePublicAddresses(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new AppError("Local and private network destinations are not allowed.");
  }
  const family = net.isIP(host);
  let addresses;
  try {
    addresses = family ? [{ address: host, family }] : await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new AppError("The website hostname could not be resolved.", 400);
  }
  if (!addresses.length || addresses.some(({ address }) => !isPublicIp(address))) {
    throw new AppError("The website resolves to a local, private, or reserved network address.");
  }
  addresses.sort((left, right) => Number(right.family === 4) - Number(left.family === 4));
  return addresses;
}

async function validateWebsiteUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new AppError("Enter a valid website URL.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new AppError("Only public HTTP or HTTPS website URLs are allowed.");
  }
  if (!url.hostname) throw new AppError("Enter a valid website URL.");
  const addresses = await resolvePublicAddresses(url.hostname);
  return { url, address: addresses[0] };
}

function requestHtml(url, address) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const options = {
      protocol: url.protocol,
      hostname,
      port: url.port || undefined,
      path: `${url.pathname || "/"}${url.search}`,
      method: "GET",
      headers: { "User-Agent": "WebsiteAuditPrototype/1.0", Accept: "text/html,application/xhtml+xml", "Accept-Encoding": "identity" },
      lookup: (_host, lookupOptions, callback) => {
        if (lookupOptions && lookupOptions.all) callback(null, [{ address: address.address, family: address.family }]);
        else callback(null, address.address, address.family);
      },
      ...(url.protocol === "https:" && net.isIP(hostname) === 0 ? { servername: hostname } : {}),
    };
    const request = transport.request(options, (response) => {
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_HTML_BYTES) {
          request.destroy(new AppError("The website response is larger than the 1 MB audit limit.", 502));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({
        statusCode: response.statusCode || 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
      response.on("error", reject);
    });
    request.setTimeout(REQUEST_TIMEOUT_MS, () => request.destroy(new AppError("The website took too long to respond.", 504)));
    request.on("error", reject);
    request.end();
  });
}

async function fetchPublicHtml(inputUrl) {
  let current = inputUrl;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const { url, address } = await validateWebsiteUrl(current);
    let response;
    try {
      response = await requestHtml(url, address);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("Could not fetch the website. Check the URL and try again.", 502);
    }
    const location = response.headers.location;
    if ([301, 302, 303, 307, 308].includes(response.statusCode) && location) {
      if (redirects === MAX_REDIRECTS) throw new AppError("The website redirected too many times.", 502);
      current = new URL(location, url).toString();
      continue;
    }
    const contentType = String(response.headers["content-type"] || "").toLowerCase();
    if (contentType && !contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
      throw new AppError("The URL did not return an HTML page.", 422);
    }
    return { html: response.body, statusCode: response.statusCode, finalUrl: url.toString() };
  }
  throw new AppError("The website redirected too many times.", 502);
}

function decodeHtml(value) {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_match, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&#(\d+);?/g, (_match, code) => String.fromCodePoint(Number(code)))
    .replace(/&nbsp;/gi, "\u00a0")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function parseAttributes(source) {
  const attributes = {};
  const pattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = pattern.exec(source))) {
    attributes[match[1].toLowerCase()] = decodeHtml(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attributes;
}

function textContent(value) {
  return decodeHtml(value.replace(/<[^>]*>/g, " ").replace(/<!--[\s\S]*?-->/g, ""))
    .replace(/\s+/g, " ").trim() || null;
}

function extractMetadata(html) {
  const meta = new Map();
  let canonicalUrl = null;
  for (const match of html.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs = parseAttributes(match[1]);
    const key = (attrs.property || attrs.name || "").toLowerCase();
    if (key && attrs.content !== undefined) meta.set(key, textContent(attrs.content));
  }
  for (const match of html.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = parseAttributes(match[1]);
    if ((attrs.rel || "").toLowerCase().split(/\s+/).includes("canonical")) canonicalUrl = attrs.href || null;
  }
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  const h1Match = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(html);
  return {
    title: titleMatch ? textContent(titleMatch[1]) : null,
    metaDescription: meta.get("description") || null,
    canonicalUrl,
    firstH1: h1Match ? textContent(h1Match[1]) : null,
    ogTitle: meta.get("og:title") || null,
    ogDescription: meta.get("og:description") || null,
  };
}

async function auditWebsite(inputUrl, fetcher = fetchPublicHtml) {
  const fetched = await fetcher(inputUrl);
  const metadata = extractMetadata(fetched.html);
  if (metadata.canonicalUrl && fetched.finalUrl) {
    try {
      metadata.canonicalUrl = new URL(metadata.canonicalUrl, fetched.finalUrl).toString();
    } catch {
      // Preserve the page value if it is not a valid URL.
    }
  }
  return {
    inputUrl,
    finalUrl: fetched.finalUrl,
    statusCode: fetched.statusCode,
    ...metadata,
  };
}

function classifyAuditResponse(result) {
  if (result.statusCode < 400) {
    return { auditState: "complete", auditError: null, result };
  }
  const blocked = result.statusCode === 401 || result.statusCode === 403;
  return {
    auditState: "failed",
    auditError: blocked
      ? `The website returned HTTP ${result.statusCode} (access denied). Its metadata is unavailable to this audit. Use a page that permits automated access.`
      : `The website returned HTTP ${result.statusCode}. Its metadata is unavailable to this audit.`,
    result: {
      inputUrl: result.inputUrl,
      finalUrl: result.finalUrl,
      statusCode: result.statusCode,
    },
  };
}

function normalizePhone(phone) {
  return String(phone || "").replace(/[()\s.-]/g, "");
}

function isValidIndianMobile(phone) {
  return /^\+91[6-9]\d{9}$/.test(phone);
}

function getWhatsAppMode() {
  const mode = (process.env.WHATSAPP_MODE || "mock").toLowerCase();
  if (!["mock", "live"].includes(mode)) throw new AppError("WHATSAPP_MODE must be either mock or live.", 500);
  return mode;
}

async function sendWhatsAppMessage(phone) {
  if (getWhatsAppMode() !== "live") {
    return { state: "accepted", providerMessageId: `mock-${crypto.randomUUID()}`, mode: "mock" };
  }
  const { WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_APPROVED_RECIPIENT } = process.env;
  if (!WHATSAPP_ACCESS_TOKEN || !WHATSAPP_PHONE_NUMBER_ID || !WHATSAPP_APPROVED_RECIPIENT) {
    throw new AppError("WhatsApp live mode is missing server-side credentials or the approved test recipient.", 503);
  }
  const recipient = normalizePhone(WHATSAPP_APPROVED_RECIPIENT);
  if (normalizePhone(phone) !== recipient) {
    throw new AppError("Live sends are restricted to the organizer-approved test recipient.", 403);
  }
  const version = process.env.WHATSAPP_GRAPH_API_VERSION || "v22.0";
  const templateName = process.env.WHATSAPP_TEMPLATE_NAME || "hello_world";
  const languageCode = process.env.WHATSAPP_TEMPLATE_LANGUAGE || "en_US";
  const payload = JSON.stringify({
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: recipient,
    type: "template",
    template: { name: templateName, language: { code: languageCode } },
  });
  const response = await fetch(`https://graph.facebook.com/${version}/${WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}`, "Content-Type": "application/json" },
    body: payload,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = result.error && result.error.message ? result.error.message : "WhatsApp Cloud API rejected the request.";
    throw new AppError(message.slice(0, 300), 502);
  }
  return {
    state: "accepted",
    providerMessageId: result.messages && result.messages[0] ? result.messages[0].id || null : null,
    mode: "live",
  };
}

function getPaymentMode() {
  const mode = (process.env.SKIPCASH_MODE || "mock").toLowerCase();
  if (!["mock", "live"].includes(mode)) throw new AppError("SKIPCASH_MODE must be either mock or live.", 500);
  return mode;
}

async function createPayment(store, auditId) {
  if (getPaymentMode() !== "mock") {
    throw new AppError("SkipCash live checkout is not enabled. The organizer's sandbox credentials and current checkout/webhook verification details are required.", 503);
  }
  const reference = `mock_${crypto.randomUUID()}`;
  const checkoutUrl = `http://localhost:5173/?mock-payment=${encodeURIComponent(reference)}`;
  return paymentView(await store.insertPayment({
    audit_id: toMongoId(auditId),
    provider_reference: reference,
    amount_cents: EXTENDED_AUDIT_PRICE_CENTS,
    currency: CURRENCY,
    state: "pending",
    checkout_url: checkoutUrl,
  }));
}

function signPaymentEvent(rawBody, secret) {
  return crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
}

async function processPaymentNotification(store, rawBody, signature, secret) {
  if (!secret) throw new AppError("Payment notification verification is not configured.", 503);
  const expected = Buffer.from(signPaymentEvent(rawBody, secret));
  const actual = Buffer.from(String(signature || ""));
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new AppError("Payment notification signature is invalid.", 401);
  }
  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    throw new AppError("Payment notification payload is invalid.");
  }
  if (!event.eventId || !event.paymentReference || !["paid", "failed"].includes(event.status)) {
    throw new AppError("Payment notification is missing valid event details.");
  }
  const result = await store.applyPaymentNotification(event);
  if (!result) throw new AppError("Payment reference was not found.", 404);
  return { payment: paymentView(result.payment), duplicate: result.duplicate };
}

function sendJson(response, statusCode, data) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(data));
}

async function readRawBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 64_000) throw new AppError("Request body is too large.", 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(request) {
  const rawBody = await readRawBody(request);
  try {
    return JSON.parse(rawBody);
  } catch {
    throw new AppError("Request body must be valid JSON.");
  }
}

function auditSummary(row) {
  return {
    id: row._id.toHexString(),
    inputUrl: row.input_url,
    finalUrl: row.final_url,
    statusCode: row.status_code,
    title: row.title,
    metaDescription: row.meta_description,
    canonicalUrl: row.canonical_url,
    firstH1: row.first_h1,
    ogTitle: row.og_title,
    ogDescription: row.og_description,
    leadName: row.lead_name,
    whatsappOptIn: Boolean(row.whatsapp_opt_in),
    auditState: row.audit_state,
    auditError: row.audit_error,
    createdAt: row.created_at,
    latestMessageState: row.latest_message_state || null,
    latestPaymentState: row.latest_payment_state || null,
  };
}

function createApiServer(store) {
  const server = http.createServer(async (request, response) => {
    const origin = request.headers.origin;
    const frontendPort = process.env.FRONTEND_PORT || "5173";
    const allowedOrigins = [process.env.FRONTEND_ORIGIN || `http://localhost:${frontendPort}`, "http://127.0.0.1:5173"];
    if (origin && allowedOrigins.includes(origin)) {
      response.setHeader("Access-Control-Allow-Origin", origin);
      response.setHeader("Vary", "Origin");
      response.setHeader("Access-Control-Allow-Headers", "Content-Type");
      response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    }
    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }

    try {
      const url = new URL(request.url, "http://localhost");
      const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (request.method === "GET" && url.pathname === "/api/health") {
        await store.ping();
        return sendJson(response, 200, {
          ok: true,
          database: "mongodb",
          databaseName: process.env.MONGODB_DB || "fieldnote",
          whatsappMode: getWhatsAppMode(),
          paymentMode: getPaymentMode(),
        });
      }
      if (request.method === "GET" && url.pathname === "/api/outreach") {
        return sendJson(response, 200, {
          linkedin: {
            audience: "Small-business owners who want a clearer first look at their website metadata.",
            copy: "A website's first impression starts before a visitor reads the page. I built a simple Website Audit prototype that checks the title, description, canonical URL, first heading, and social preview tags. Want to see what your public page shares?",
            callToAction: "Try a test audit of your public website.",
            metric: "Number of completed audits that identify at least one missing metadata field.",
          },
          whatsapp: {
            audience: "One fictional lead who explicitly opted in to a follow-up.",
            copy: "Hi {{name}} — your website metadata snapshot is ready. Would you like the short summary and details of the optional extended audit?",
            callToAction: "Reply if you would like the audit summary.",
            metric: "Opted-in test recipients who ask to see the summary.",
          },
        });
      }
      if (request.method === "GET" && url.pathname === "/api/audits") {
        const rows = await store.listAudits();
        return sendJson(response, 200, { audits: rows.map(auditSummary) });
      }
      if (request.method === "POST" && url.pathname === "/api/audits") {
        const input = await readJson(request);
        const websiteUrl = String(input.url || "").trim();
        const leadName = String(input.leadName || "").trim();
        const leadPhone = normalizePhone(input.leadPhone);
        if (!websiteUrl || !leadName || leadName.length > 100) {
          throw new AppError("Website URL and a fictional lead name (up to 100 characters) are required.");
        }
        if (!isValidIndianMobile(leadPhone)) {
          throw new AppError("Enter a 10-digit Indian mobile number in international format, for example +919876543210.");
        }
        const { url: safeUrl } = await validateWebsiteUrl(websiteUrl);
        let result;
        let auditState = "complete";
        let auditError = null;
        try {
          result = await auditWebsite(safeUrl.toString());
        } catch (error) {
          if (error instanceof AppError && error.statusCode < 500) throw error;
          auditState = "failed";
          auditError = error.message || "Could not fetch the website.";
          result = { inputUrl: safeUrl.toString() };
        }
        if (result.statusCode >= 400) {
          const outcome = classifyAuditResponse(result);
          auditState = outcome.auditState;
          auditError = outcome.auditError;
          result = outcome.result;
        }
        const row = await store.insertAudit({
          input_url: safeUrl.toString(),
          final_url: result.finalUrl || null,
          status_code: result.statusCode || null,
          title: result.title || null,
          meta_description: result.metaDescription || null,
          canonical_url: result.canonicalUrl || null,
          first_h1: result.firstH1 || null,
          og_title: result.ogTitle || null,
          og_description: result.ogDescription || null,
          lead_name: leadName,
          lead_phone: leadPhone,
          whatsapp_opt_in: input.whatsappOptIn === true,
          audit_state: auditState,
          audit_error: auditError,
        });
        return sendJson(response, 201, { audit: auditSummary(row) });
      }
      if (segments[0] === "api" && segments[1] === "audits" && segments.length === 3 && request.method === "GET") {
        const audit = await store.findAuditById(segments[2]);
        if (!audit) throw new AppError("Audit was not found.", 404);
        const [messages, payments] = await Promise.all([
          store.findMessagesByAuditId(audit._id),
          store.findPaymentsByAuditId(audit._id),
        ]);
        return sendJson(response, 200, {
          audit: auditSummary(audit),
          messages: messages.map((message) => ({
            state: message.state, providerMessageId: message.provider_message_id, error: message.error, createdAt: message.created_at,
          })),
          payments: payments.map(paymentView),
        });
      }
      if (segments[0] === "api" && segments[1] === "audits" && segments[3] === "messages" && request.method === "POST") {
        const audit = await store.findAuditById(segments[2]);
        if (!audit) throw new AppError("Audit was not found.", 404);
        if (!audit.whatsapp_opt_in) throw new AppError("WhatsApp follow-up requires explicit opt-in.", 403);
        const previousAttempt = await store.hasMessageAttempt(audit._id);
        if (previousAttempt) throw new AppError("Only one WhatsApp test attempt is allowed per audit.", 409);
        const attempt = await store.insertMessageAttempt(audit._id);
        try {
          const result = await sendWhatsAppMessage(audit.lead_phone);
          await store.updateMessageAttempt(attempt._id, {
            state: result.state,
            provider_message_id: result.providerMessageId,
          });
          return sendJson(response, 200, {
            state: result.state,
            providerMessageId: result.providerMessageId,
            mode: result.mode,
            note: "Accepted by the provider; this does not confirm delivery.",
          });
        } catch (error) {
          await store.updateMessageAttempt(attempt._id, {
            state: "failed",
            error: error.message.slice(0, 300),
          });
          throw error;
        }
      }
      if (segments[0] === "api" && segments[1] === "audits" && segments[3] === "payments" && request.method === "POST") {
        const audit = await store.findAuditById(segments[2]);
        if (!audit) throw new AppError("Audit was not found.", 404);
        return sendJson(response, 201, {
          payment: await createPayment(store, audit._id),
          mode: getPaymentMode(),
          note: "SIMULATED CHECKOUT — no payment was collected.",
        });
      }
      if (segments[0] === "api" && segments[1] === "payments" && segments[3] === "mock-notify" && request.method === "POST") {
        if (getPaymentMode() !== "mock") throw new AppError("Mock notifications are disabled outside mock mode.", 404);
        const status = (await readJson(request)).status;
        if (!["paid", "failed"].includes(status)) throw new AppError("Use a simulated paid or failed status.");
        const event = JSON.stringify({
          eventId: crypto.randomUUID(),
          paymentReference: segments[2],
          status,
        });
        const result = await processPaymentNotification(store, event, signPaymentEvent(event, "mock-only-local-key"), "mock-only-local-key");
        return sendJson(response, 200, { payment: result.payment, duplicate: result.duplicate, mode: "mock" });
      }
      if (request.method === "POST" && url.pathname === "/api/payments/notifications") {
        throw new AppError("Live SkipCash notifications are not configured; use local mock checkout only.", 503);
      }
      return sendJson(response, 404, { error: "Route not found." });
    } catch (error) {
      const status = error instanceof AppError ? error.statusCode : 500;
      if (status === 500) console.error("API request failed:", error.message);
      return sendJson(response, status, { error: error.message || "Unexpected server error." });
    }
  });
  return server;
}

async function start() {
  loadEnvFile();
  const uri = process.env.MONGODB_URI;
  if (!uri || uri.includes("<username>") || uri.includes("<password>") || uri.includes("<cluster-host>")) {
    throw new Error("Set a valid MongoDB connection string in the root .env file.");
  }
  const client = new MongoClient(uri, {
    appName: "fieldnote-website-audit",
    serverSelectionTimeoutMS: 10_000,
  });
  await client.connect();
  const store = createMongoStore(client.db(process.env.MONGODB_DB || "fieldnote"));
  await store.initialize();
  const port = Number(process.env.API_PORT || 3001);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    await client.close();
    throw new Error("API_PORT must be a valid TCP port.");
  }
  if (process.argv.includes("--seed")) {
    try {
      if (!await store.findSeedAudit()) {
        await store.insertAudit({
          input_url: "https://example.com/",
          final_url: "https://example.com/",
          status_code: 200,
          title: "Example Domain",
          meta_description: "Example Domain is for use in illustrative examples.",
          canonical_url: "https://example.com/",
          first_h1: "Example Domain",
          og_title: "Example Domain",
          og_description: null,
          lead_name: "Avery Sample",
          lead_phone: "+919876543210",
          whatsapp_opt_in: false,
          audit_state: "complete",
          audit_error: null,
        });
      console.log("Created one fictional seed audit (Avery Sample, example.com).");
      } else {
        console.log("Seed skipped; the fictional seed audit already exists.");
      }
    } finally {
      await client.close();
    }
    return;
  }
  const server = createApiServer(store);
  server.listen(port, () => console.log(`Audit API listening on http://localhost:${port}`));
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => server.close(() => {
      client.close().then(() => process.exit(0));
    }));
  }
}

if (require.main === module) {
  start().catch((error) => {
    console.error("API startup failed. Check the MongoDB connection string and Atlas network access.");
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  AppError,
  auditWebsite,
  createMongoStore,
  createPayment,
  classifyAuditResponse,
  extractMetadata,
  fetchPublicHtml,
  isPublicIp,
  isValidIndianMobile,
  processPaymentNotification,
  createApiServer,
  signPaymentEvent,
  parseAttributes,
  paymentView,
  validateWebsiteUrl,
};
