const path = require("node:path");
const fs = require("node:fs");
const ROOT = path.resolve(__dirname, "..");
const { loadBackendEnvironment } = require("./environment");
loadBackendEnvironment(__dirname);

const http = require("node:http");
const https = require("node:https");
const dns = require("node:dns").promises;
const net = require("node:net");
const crypto = require("node:crypto");
const { MongoClient, ObjectId } = require("mongodb");
const {
  createSkipCashPayment,
  generateSkipCashSignature,
  getSkipCashConfig,
  getSkipCashEnvironment,
  mapSkipCashStatus,
  validateSkipCashConfiguration,
  verifySkipCashWebhook,
} = require("./skipcash");
const {
  sendWhatsAppMessage,
  normalizeWhatsAppPhone,
  isValidWhatsAppPhone,
} = require("./watsapp");
const {
  EmailError,
  getMissingSmtpVariables,
  isEmailSendRequestAllowed,
  normalizeEmailAddress,
  sendEmail,
  verifySmtpAdminKey,
  verifySmtpConnection,
} = require("./email");

const MAX_HTML_BYTES = 1_000_000;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 4;
const EXTENDED_AUDIT_PRICE_CENTS = 4900;
const CURRENCY = "QAR";

class AppError extends Error {
  constructor(message, statusCode = 400, options = {}) {
    super(message);
    this.statusCode = statusCode;
    this.retryable = options.retryable === true;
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
    transaction_id: payment.merchant_transaction_id || null,
    amount_cents: payment.amount_cents,
    currency: payment.currency,
    state: payment.state,
    provider_status: payment.provider_status || null,
    status_id: payment.provider_status_id ?? null,
    checkout_url: payment.checkout_url,
    visa_id: payment.visa_id || null,
    finished_date: payment.finished_date || null,
    paid_at: payment.paid_at || null,
    created_at: payment.created_at,
    updated_at: payment.updated_at,
  };
}

function createMongoStore(database) {
  const audits = database.collection("audits");
  const whatsappAttempts = database.collection("whatsapp_attempts");
  const emailAttempts = database.collection("email_attempts");
  const payments = database.collection("payments");

  return {
    async initialize() {
      await Promise.all([
        audits.createIndex({ created_at: -1 }),
        whatsappAttempts.createIndex({ audit_id: 1 }, { unique: true }),
        emailAttempts.createIndex({ audit_id: 1, created_at: -1 }),
        payments.createIndex({ audit_id: 1, created_at: -1 }),
        payments.createIndex({ provider_reference: 1 }, { unique: true }),
        payments.createIndex({ merchant_transaction_id: 1 }, { unique: true, sparse: true }),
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
        const [whatsappAttempt, emailAttempt, payment] = await Promise.all([
          whatsappAttempts.findOne({ audit_id: row._id }, { sort: { created_at: -1 } }),
          emailAttempts.findOne({ audit_id: row._id }, { sort: { created_at: -1 } }),
          payments.findOne({ audit_id: row._id }, { sort: { created_at: -1 } }),
        ]);
        return {
          ...row,
          latest_whatsapp_state: whatsappAttempt ? whatsappAttempt.state : null,
          latest_whatsapp_mode: whatsappAttempt ? whatsappAttempt.mode : null,
          latest_email_state: emailAttempt ? emailAttempt.state : null,
          latest_email_recipient: emailAttempt ? emailAttempt.recipient : null,
          latest_email_subject: emailAttempt ? emailAttempt.subject : null,
          latest_email_sent_at: emailAttempt ? emailAttempt.sent_at : null,
          latest_payment_state: payment ? payment.state : null,
        };
      }));
    },
    async findWhatsAppAttemptsByAuditId(id) {
      return whatsappAttempts.find({ audit_id: toMongoId(id) }).sort({ created_at: -1 }).toArray();
    },
    async findEmailAttemptsByAuditId(id) {
      return emailAttempts.find({ audit_id: toMongoId(id) }).sort({ created_at: -1 }).toArray();
    },
    async findPaymentsByAuditId(id) {
      return payments.find({ audit_id: toMongoId(id) }).sort({ created_at: -1 }).toArray();
    },
    async findWhatsAppAttemptByAuditId(auditId) {
      return whatsappAttempts.findOne({ audit_id: toMongoId(auditId) });
    },
    async claimMockWhatsAppAttempt(auditId) {
      const id = toMongoId(auditId);
      const result = await whatsappAttempts.updateOne({
        audit_id: id,
        mode: "mock",
        state: { $in: ["accepted", "simulated"] },
      }, {
        $set: {
          state: "pending",
          mode: "live",
          message_id: null,
          error: null,
          created_at: new Date().toISOString(),
        },
      });
      return result.matchedCount === 1 ? whatsappAttempts.findOne({ audit_id: id }) : null;
    },
    async insertWhatsAppAttempt(auditId, mode) {
      const document = {
        audit_id: toMongoId(auditId),
        state: "pending",
        mode,
        message_id: null,
        error: null,
        created_at: new Date().toISOString(),
      };
      try {
        const result = await whatsappAttempts.insertOne(document);
        return { ...document, _id: result.insertedId };
      } catch (error) {
        if (error.code === 11000) throw new AppError("A WhatsApp send attempt is already recorded for this audit.", 409);
        throw error;
      }
    },
    async updateWhatsAppAttempt(id, changes) {
      await whatsappAttempts.updateOne({ _id: toMongoId(id) }, { $set: changes });
    },
    async findEmailAttemptByAuditId(auditId) {
      return emailAttempts.findOne({ audit_id: toMongoId(auditId) });
    },
    async insertEmailAttempt(auditId, document) {
      const created = {
        audit_id: toMongoId(auditId),
        state: "pending",
        recipient: document.recipient,
        subject: document.subject,
        message: document.message,
        message_id: null,
        error: null,
        created_at: new Date().toISOString(),
        sent_at: null,
        updated_at: new Date().toISOString(),
      };
      try {
        const result = await emailAttempts.insertOne(created);
        return emailAttempts.findOne({ _id: result.insertedId });
      } catch (error) {
        if (error.code === 11000) throw new AppError("An email follow-up is already being submitted.", 409);
        throw error;
      }
    },
    async updateEmailAttempt(id, changes) {
      await emailAttempts.updateOne(
        { _id: toMongoId(id) },
        { $set: { ...changes, updated_at: new Date().toISOString() } },
      );
      return emailAttempts.findOne({ _id: toMongoId(id) });
    },
    async insertPayment(document) {
      const now = new Date().toISOString();
      const payment = { ...document, created_at: now, updated_at: now };
      const result = await payments.insertOne(payment);
      return payments.findOne({ _id: result.insertedId });
    },
    async findPaymentById(id) {
      return payments.findOne({ _id: toMongoId(id) });
    },
    async updatePayment(id, changes) {
      const result = await payments.updateOne(
        { _id: toMongoId(id) },
        { $set: { ...changes, updated_at: new Date().toISOString() } },
      );
      if (result.matchedCount !== 1) throw new AppError("Payment was not found.", 404);
      return payments.findOne({ _id: toMongoId(id) });
    },
    async updatePaymentFromProvider(id, changes) {
      const state = changes.state;
      const now = new Date().toISOString();
      const literalChanges = Object.fromEntries(
        Object.entries(changes)
          .filter(([key, value]) => key !== "state" && key !== "paid_at" && value !== undefined)
          .map(([key, value]) => [key, { $literal: value }]),
      );
      await payments.updateOne({ _id: toMongoId(id) }, [{
        $set: {
          ...literalChanges,
          state: {
            $switch: {
              branches: [
                { case: { $eq: ["$state", "refunded"] }, then: "$state" },
                {
                  case: { $eq: ["$state", "paid"] },
                  then: {
                    $cond: [
                      { $in: [{ $literal: state }, ["pending_refund", "refunded", "refund_failed"]] },
                      { $literal: state },
                      "$state",
                    ],
                  },
                },
                { case: { $eq: [{ $literal: state }, "paid"] }, then: { $literal: "paid" } },
                {
                  case: { $in: ["$state", ["cancelled", "failed", "rejected"]] },
                  then: {
                    $cond: [
                      { $in: [{ $literal: state }, ["new", "pending", "customer_started_payment"]] },
                      "$state",
                      { $literal: state },
                    ],
                  },
                },
              ],
              default: { $literal: state },
            },
          },
          paid_at: {
            $cond: [
              { $ne: [{ $ifNull: ["$paid_at", null] }, null] },
              "$paid_at",
              { $cond: [{ $eq: [{ $literal: state }, "paid"] }, { $literal: changes.paid_at || now }, null] },
            ],
          },
          updated_at: { $literal: now },
        },
      }]);
      return payments.findOne({ _id: toMongoId(id) });
    },
    async findPaymentByReference(reference) {
      return payments.findOne({ provider_reference: reference });
    },
    async findPaymentByTransactionId(transactionId) {
      return payments.findOne({ merchant_transaction_id: transactionId });
    },
    async applySkipCashWebhook(event) {
      const payment = await payments.findOne({
        provider_reference: event.paymentId,
        merchant_transaction_id: event.transactionId,
        custom1: event.custom1,
        amount_cents: event.amountCents,
      });
      if (!payment) return null;
      const now = new Date().toISOString();
      const notification = {
        event_id: event.eventId,
        payment_id: event.paymentId,
        transaction_id: event.transactionId,
        amount_cents: event.amountCents,
        custom1: event.custom1,
        status_id: event.statusId,
        status: event.state,
        visa_id: event.visaId || null,
        received_at: now,
      };
      const nextState = {
        $switch: {
          branches: [
            { case: { $eq: ["$state", "refunded"] }, then: "$state" },
            {
              case: { $eq: ["$state", "paid"] },
              then: {
                $cond: [
                  { $in: [{ $literal: event.state }, ["pending_refund", "refunded", "refund_failed"]] },
                  { $literal: event.state },
                  "$state",
                ],
              },
            },
            { case: { $eq: [{ $literal: event.state }, "paid"] }, then: { $literal: "paid" } },
            {
              case: { $in: ["$state", ["cancelled", "failed", "rejected"]] },
              then: {
                $cond: [
                  { $in: [{ $literal: event.state }, ["new", "pending", "customer_started_payment"]] },
                  "$state",
                  { $literal: event.state },
                ],
              },
            },
          ],
          default: { $literal: event.state },
        },
      };
      const result = await payments.updateOne(
        { _id: payment._id, processed_event_ids: { $ne: event.eventId } },
        [{
          $set: {
            processed_event_ids: {
              $concatArrays: [{ $ifNull: ["$processed_event_ids", []] }, { $literal: [event.eventId] }],
            },
            notifications: {
              $concatArrays: [{ $ifNull: ["$notifications", []] }, { $literal: [notification] }],
            },
            state: nextState,
            provider_status_id: { $literal: event.statusId },
            provider_status: { $literal: event.providerStatus || event.state },
            visa_id: {
              $cond: [
                { $ne: [{ $literal: event.visaId || null }, null] },
                { $literal: event.visaId || null },
                "$visa_id",
              ],
            },
            paid_at: {
              $cond: [
                { $ne: [{ $ifNull: ["$paid_at", null] }, null] },
                "$paid_at",
                { $cond: [{ $eq: [{ $literal: event.state }, "paid"] }, { $literal: now }, null] },
              ],
            },
            finished_date: {
              $cond: [
                { $literal: Boolean(event.finishedDate) },
                { $literal: event.finishedDate || null },
                "$finished_date",
              ],
            },
            updated_at: { $literal: now },
          },
        }],
      );
      return {
        payment: await payments.findOne({ _id: payment._id }),
        duplicate: result.modifiedCount === 0,
      };
    },
    async recordIgnoredSkipCashWebhook(transactionId, event) {
      const payment = await payments.findOne({ merchant_transaction_id: transactionId });
      if (!payment) return null;
      const notification = {
        event_id: event.eventId,
        payment_id: event.paymentId,
        status_id: event.statusId,
        status: event.state,
        transaction_id: transactionId,
        amount_cents: event.amountCents,
        custom1: event.custom1,
        visa_id: event.visaId || null,
        ignored: true,
        received_at: new Date().toISOString(),
      };
      const result = await payments.updateOne(
        { _id: payment._id, processed_event_ids: { $ne: event.eventId } },
        [{
          $set: {
            processed_event_ids: {
              $concatArrays: [{ $ifNull: ["$processed_event_ids", []] }, { $literal: [event.eventId] }],
            },
            notifications: {
              $concatArrays: [{ $ifNull: ["$notifications", []] }, { $literal: [notification] }],
            },
            updated_at: { $literal: new Date().toISOString() },
          },
        }],
      );
      return {
        payment: await payments.findOne({ _id: payment._id }),
        duplicate: result.modifiedCount === 0,
      };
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

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function isValidEmailAddress(email) {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function getWhatsAppMode() {
  const mode = (process.env.WHATSAPP_MODE || "mock").toLowerCase();
  if (!["mock", "live"].includes(mode)) throw new AppError("WHATSAPP_MODE must be either mock or live.", 500);
  return mode;
}

function getPaymentMode() {
  if (process.env.SKIPCASH_ENVIRONMENT) return getSkipCashEnvironment();
  const mode = (process.env.SKIPCASH_MODE || "sandbox").toLowerCase();
  if (!["mock", "sandbox", "production"].includes(mode)) {
    throw new AppError("SKIPCASH_MODE must be mock, sandbox, or production.", 500);
  }
  return mode;
}

function createSkipCashAuthorization(paymentDetails, secretKey) {
  return generateSkipCashSignature(paymentDetails, secretKey);
}

function getSkipCashReturnUrl(paymentId) {
  const appUrl = process.env.PUBLIC_APP_URL || process.env.FRONTEND_ORIGIN || "http://localhost:5173";
  let url;
  try {
    url = new URL("/payment/return", appUrl);
  } catch {
    throw new AppError("PUBLIC_APP_URL must be a valid HTTP or HTTPS URL.", 503);
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new AppError("PUBLIC_APP_URL must be a valid HTTP or HTTPS URL.", 503);
  }
  url.searchParams.set("paymentId", paymentId);
  return url.toString();
}

function getSkipCashWebhookUrl() {
  const appUrl = process.env.PUBLIC_APP_URL || process.env.FRONTEND_ORIGIN || "http://localhost:5173";
  try {
    return new URL("/api/webhooks/skipcash", appUrl).toString();
  } catch {
    throw new AppError("PUBLIC_APP_URL must be a valid HTTP or HTTPS URL.", 503);
  }
}

function parseSkipCashAmount(value) {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value || ""));
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0"));
}

async function createPayment(store, auditId, buyer = {}, providerFetch = fetch) {
  const mode = getPaymentMode();
  if (mode === "mock") {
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

  const firstName = String(buyer.firstName || "").trim();
  const lastName = String(buyer.lastName || "").trim();
  const phone = String(buyer.phone || "").trim();
  const email = normalizeEmail(buyer.email);
  if (!firstName || firstName.length > 60 || !lastName || lastName.length > 60) {
    throw new AppError("First and last name are required for SkipCash sandbox checkout.");
  }
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) {
    throw new AppError("Enter an international phone number in E.164 format, such as +97455551234.");
  }
  if (!isValidEmailAddress(email)) throw new AppError("A valid customer email is required for SkipCash sandbox checkout.");
  const pending = await store.insertPayment({
    audit_id: toMongoId(auditId),
    provider_reference: `creating_${crypto.randomUUID()}`,
    merchant_transaction_id: crypto.randomUUID(),
    custom1: crypto.randomUUID(),
    amount_cents: EXTENDED_AUDIT_PRICE_CENTS,
    currency: CURRENCY,
    state: "creating",
    checkout_url: null,
    provider_status: null,
    provider_status_id: null,
    visa_id: null,
    customer_email: email,
    customer_phone: phone,
  });
  try {
    const returnUrl = getSkipCashReturnUrl(pending._id.toHexString());
    const checkout = await createSkipCashPayment({
      amount: (EXTENDED_AUDIT_PRICE_CENTS / 100).toFixed(2),
      currency: CURRENCY,
      orderId: pending.merchant_transaction_id,
      custom1: pending.custom1,
      customerName: `${firstName} ${lastName}`,
      customerEmail: email,
      customerPhone: phone,
      returnUrl,
      webhookUrl: getSkipCashWebhookUrl(),
      subject: "Extended Website Audit",
      description: `Website audit for ${auditId.toString()}`,
    }, providerFetch);
    console.info("SkipCash payment created", pending._id.toHexString(), checkout.paymentId);
    return paymentView(await store.updatePayment(pending._id, {
      provider_reference: checkout.paymentId,
      checkout_url: checkout.paymentUrl,
      merchant_transaction_id: checkout.transactionId,
      custom1: checkout.custom1,
      amount_cents: checkout.amountCents,
      currency: checkout.currency,
      state: checkout.state,
      provider_status: checkout.status,
      provider_status_id: checkout.statusId,
      visa_id: checkout.visaId,
      finished_date: checkout.finishedDate,
      paid_at: checkout.state === "paid" ? checkout.finishedDate || new Date().toISOString() : null,
    }));
  } catch (error) {
    await store.updatePayment(pending._id, {
      state: "creation_failed",
      provider_error: String(error.message || "Provider request failed.").slice(0, 300),
    });
    if (error instanceof AppError) throw error;
    throw new AppError(error.message || "Could not create the SkipCash checkout.", error.statusCode || 502);
  }
}

async function refreshSandboxPayment(store, paymentId, providerFetch = fetch) {
  const mode = getPaymentMode();
  if (mode === "mock") {
    throw new AppError("Payment status refresh is available only when SkipCash is configured.", 404);
  }
  const credentials = getSkipCashConfig();
  const payment = await store.findPaymentById(paymentId);
  if (!payment) throw new AppError("Payment was not found.", 404);
  if (!payment.provider_reference || payment.provider_reference.startsWith("creating_")) return paymentView(payment);

  let response;
  try {
    response = await providerFetch(
      `${credentials.baseUrl}/api/v1/payments/${encodeURIComponent(payment.provider_reference)}`,
      {
        method: "GET",
        headers: {
          Authorization: credentials.clientId,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(15_000),
      },
    );
  } catch {
    throw new AppError("Could not reach SkipCash to verify the payment status.", 502);
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new AppError("SkipCash returned an invalid payment-status response.", 502);
  }
  const result = payload && payload.resultObj;
  if (!response.ok || payload.hasError || !result) {
    const detail = String(payload.errorMessage || payload.error || "The provider could not verify this payment.").slice(0, 250);
    throw new AppError(`SkipCash status check failed: ${detail}`, 502);
  }
  if (
    (result.id && result.id !== payment.provider_reference)
    || parseSkipCashAmount(result.amount) !== payment.amount_cents
    || result.currency !== payment.currency
    || result.transactionId !== payment.merchant_transaction_id
    || (result.custom1 && result.custom1 !== payment.custom1)
  ) {
    throw new AppError("SkipCash payment details did not match the saved order.", 502);
  }
  const { statusId, state } = mapSkipCashStatus(result.statusId);
  return paymentView(await store.updatePaymentFromProvider(payment._id, {
    state,
    provider_status: String(result.status || state).toLowerCase(),
    provider_status_id: statusId,
    visa_id: result.visaId || null,
    finished_date: result.finishedDate || null,
    paid_at: state === "paid" ? result.finishedDate || new Date().toISOString() : null,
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
  if (request.body !== undefined && request.body !== null) {
    if (typeof request.body === "object" && !Buffer.isBuffer(request.body)) {
      if (Buffer.byteLength(JSON.stringify(request.body)) > 64_000) {
        throw new AppError("Request body is too large.", 413);
      }
      return request.body;
    }
    const body = Buffer.isBuffer(request.body) ? request.body.toString("utf8") : String(request.body);
    if (Buffer.byteLength(body) > 64_000) throw new AppError("Request body is too large.", 413);
    try {
      return JSON.parse(body);
    } catch {
      throw new AppError("Request body must be valid JSON.");
    }
  }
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
    leadEmail: row.lead_email || null,
    leadPhone: row.lead_phone || null,
    whatsappOptIn: Boolean(row.whatsapp_opt_in),
    auditState: row.audit_state,
    auditError: row.audit_error,
    createdAt: row.created_at,
    latestWhatsAppState: row.latest_whatsapp_state || null,
    latestWhatsAppMode: row.latest_whatsapp_mode || null,
    latestEmailState: row.latest_email_state || null,
    latestEmailRecipient: row.latest_email_recipient || null,
    latestEmailSubject: row.latest_email_subject || null,
    latestEmailSentAt: row.latest_email_sent_at || null,
    latestPaymentState: row.latest_payment_state || null,
  };
}

function createApiServer(
  store,
  whatsappSender = sendWhatsAppMessage,
  paymentFetch = fetch,
  emailSender = sendEmail,
  smtpVerifier = verifySmtpConnection,
) {
  const server = http.createServer(async (request, response) => {
    const origin = request.headers.origin;
    const frontendPort = process.env.FRONTEND_PORT || "5173";
    const allowedOrigins = [process.env.FRONTEND_ORIGIN || `http://localhost:${frontendPort}`, "http://127.0.0.1:5173"];
    if (origin && allowedOrigins.includes(origin)) {
      response.setHeader("Access-Control-Allow-Origin", origin);
      response.setHeader("Vary", "Origin");
      response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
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
            audience: "One lead who explicitly opted in to a WhatsApp follow-up.",
            copy: "Hi {{name}}, thanks for sharing your website. We have completed your website audit and would be happy to answer any questions. Reply here if you'd like to discuss the results.",
            callToAction: "Reply here with any questions about your audit.",
            metric: "Opted-in leads who reply to the follow-up.",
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
        const leadEmail = normalizeEmail(input.leadEmail);
        const leadPhone = normalizeWhatsAppPhone(input.leadPhone);
        if (!websiteUrl || !leadName || leadName.length > 100) {
          throw new AppError("Website URL and lead name (up to 100 characters) are required.");
        }
        if (!isValidEmailAddress(leadEmail)) {
          throw new AppError("Enter a valid email address.");
        }
        if (!isValidWhatsAppPhone(leadPhone)) {
          throw new AppError("Enter a valid international phone number in E.164 format.");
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
          lead_email: leadEmail,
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
        const [whatsappAttempts, emailAttempts, payments] = await Promise.all([
          store.findWhatsAppAttemptsByAuditId(audit._id),
          store.findEmailAttemptsByAuditId(audit._id),
          store.findPaymentsByAuditId(audit._id),
        ]);
        return sendJson(response, 200, {
          audit: auditSummary(audit),
          whatsappAttempts: whatsappAttempts.map((attempt) => ({
            state: attempt.state,
            mode: attempt.mode,
            messageId: attempt.message_id,
            error: attempt.error,
            createdAt: attempt.created_at,
          })),
          emailAttempts: emailAttempts.map((attempt) => ({
            id: attempt._id.toHexString(),
            recipient: attempt.recipient,
            subject: attempt.subject,
            state: attempt.state,
            messageId: attempt.message_id,
            error: attempt.error,
            createdAt: attempt.created_at,
            sentAt: attempt.sent_at,
          })),
          payments: payments.map(paymentView),
        });
      }
      if (segments[0] === "api" && segments[1] === "audits" && segments.length === 4 && segments[3] === "whatsapp" && request.method === "POST") {
        const audit = await store.findAuditById(segments[2]);
        if (!audit) throw new AppError("Audit was not found.", 404);
        if (!audit.whatsapp_opt_in) throw new AppError("WhatsApp follow-up requires explicit opt-in.", 403);
        if (!isValidWhatsAppPhone(audit.lead_phone || "")) {
          throw new AppError("A valid international phone number is required for WhatsApp follow-up.");
        }
        const mode = getWhatsAppMode();
        let attempt = mode === "live" ? await store.claimMockWhatsAppAttempt(audit._id) : null;
        if (!attempt) {
          const previousAttempt = await store.findWhatsAppAttemptByAuditId(audit._id);
          if (previousAttempt) throw new AppError("A WhatsApp send attempt is already recorded for this audit.", 409);
          attempt = await store.insertWhatsAppAttempt(audit._id, mode);
        }
        try {
          const result = await whatsappSender(audit.lead_phone, {
            leadName: audit.lead_name,
            websiteUrl: audit.input_url,
            auditState: audit.audit_state,
          });
          if (!result || result.success !== true || !result.data) {
            const detail = result && result.error ? String(result.error) : "WhatsApp sender did not accept the message.";
            throw new AppError(detail, 502);
          }
          const { state, messageId, mode: resultMode } = result.data;
          if (!["simulated", "accepted"].includes(state) || !["mock", "live"].includes(resultMode)) {
            throw new AppError("WhatsApp sender returned an invalid send result.", 502);
          }
          await store.updateWhatsAppAttempt(attempt._id, {
            state,
            mode: resultMode,
            message_id: messageId,
            error: null,
          });
          return sendJson(response, 200, {
            state,
            messageId,
            mode: resultMode,
            note: resultMode === "mock"
              ? "Simulation only; no WhatsApp message was sent."
              : "Accepted by the WhatsApp Cloud API; delivery is not confirmed.",
          });
        } catch (error) {
          await store.updateWhatsAppAttempt(attempt._id, {
            state: "failed",
            mode,
            error: String(error.message || error).slice(0, 300),
          });
          throw error;
        }
      }
      if (
        segments[0] === "api"
        && segments[1] === "admin"
        && segments[2] === "email"
        && segments[3] === "smtp"
        && segments[4] === "verify"
        && segments.length === 5
        && request.method === "POST"
      ) {
        verifySmtpAdminKey(request);
        const result = await smtpVerifier();
        console.info("SMTP connection verified");
        return sendJson(response, 200, {
          success: true,
          verified: result.verified === true,
          message: "SMTP connection verified.",
        });
      }
      if (
        segments[0] === "api"
        && ["audits", "leads"].includes(segments[1])
        && segments.length === 4
        && segments[3] === "email-followup"
        && request.method === "POST"
      ) {
        if (!isEmailSendRequestAllowed(request)) {
          throw new AppError("Email follow-up is restricted to the local machine or configured administrator IPs.", 403);
        }
        const audit = await store.findAuditById(segments[2]);
        if (!audit) throw new AppError("Lead/audit was not found.", 404);
        const input = await readJson(request);
        const recipient = normalizeEmailAddress(input.to);
        const subject = typeof input.subject === "string" ? input.subject.trim() : "";
        const message = typeof input.message === "string" ? input.message.trim() : "";
        if (!isValidEmailAddress(recipient)) throw new AppError("Enter a valid recipient email address.");
        if (!subject || subject.length > 200 || /[\r\n]/.test(subject)) {
          throw new AppError("Subject is required, at most 200 characters, and cannot contain line breaks.");
        }
        if (!message || message.length > 5000) {
          throw new AppError("Message is required and must be at most 5000 characters.");
        }
        if (await store.findEmailAttemptByAuditId(audit._id)) {
          throw new AppError("An email follow-up is already recorded for this audit.", 409);
        }
        let attempt;
        try {
          attempt = await store.insertEmailAttempt(audit._id, {
            recipient,
            subject,
            message,
          });
        } catch (error) {
          if (error instanceof AppError) throw error;
          if (error.code === 11000) {
            throw new AppError("An email follow-up is already recorded for this audit.", 409);
          }
          throw error;
        }
        try {
          const result = await emailSender({
            to: recipient,
            subject,
            message,
            senderName: process.env.SMTP_SENDER_NAME || "Fieldnote",
          });
          const sentAt = new Date().toISOString();
          await store.updateEmailAttempt(attempt._id, {
            state: "submitted",
            message_id: result.messageId || null,
            accepted: result.accepted || [],
            sent_at: sentAt,
            error: null,
          });
          console.info("Email follow-up submitted", audit._id.toHexString(), recipient);
          return sendJson(response, 200, {
            success: true,
            state: "submitted",
            note: "Submitted to the SMTP provider; delivery is not confirmed.",
            recipient,
            subject,
            sentAt,
          });
        } catch (error) {
          const statusCode = error instanceof EmailError || error instanceof AppError
            ? error.statusCode || 502
            : 502;
          const safeMessage = error instanceof EmailError
            ? error.message
            : "The email could not be submitted.";
          await store.updateEmailAttempt(attempt._id, {
            state: "failed",
            sent_at: null,
            error: safeMessage.slice(0, 300),
          });
          console.error("Email follow-up failed", audit._id.toHexString(), statusCode);
          throw new AppError(safeMessage, statusCode);
        }
      }
      if (segments[0] === "api" && segments[1] === "audits" && segments[3] === "payments" && request.method === "POST") {
        const audit = await store.findAuditById(segments[2]);
        if (!audit) throw new AppError("Audit was not found.", 404);
        const input = await readJson(request);
        const payment = await createPayment(store, audit._id, {
          firstName: input.firstName,
          lastName: input.lastName,
          phone: input.phone,
          email: audit.lead_email,
        }, paymentFetch);
        return sendJson(response, 201, {
          payment,
          mode: getPaymentMode(),
          note: getPaymentMode() === "mock"
            ? "SIMULATED CHECKOUT — no payment was collected."
            : `SkipCash ${getPaymentMode()} checkout created.`,
        });
      }
      if (request.method === "POST" && url.pathname === "/api/payments/create") {
        if (getPaymentMode() === "mock") {
          throw new AppError("Set SKIPCASH_ENVIRONMENT=sandbox and configure SkipCash credentials to create a real checkout.", 503);
        }
        const input = await readJson(request);
        const amountCents = parseSkipCashAmount(input.amount);
        const currency = String(input.currency || "").toUpperCase();
        if (amountCents !== EXTENDED_AUDIT_PRICE_CENTS || currency !== CURRENCY) {
          throw new AppError("Extended audit checkout must be QAR 49.00.");
        }
        const audit = await store.findAuditById(input.auditId);
        if (!audit) throw new AppError("Audit was not found.", 404);
        const customer = input.customer && typeof input.customer === "object" ? input.customer : {};
        const name = String(customer.name || `${customer.firstName || ""} ${customer.lastName || ""}`).trim();
        const nameParts = name.split(/\s+/).filter(Boolean);
        const payment = await createPayment(store, audit._id, {
          firstName: nameParts[0] || "",
          lastName: nameParts.slice(1).join(" ") || nameParts[0] || "",
          phone: customer.phone || audit.lead_phone,
          email: customer.email || audit.lead_email,
        }, paymentFetch);
        return sendJson(response, 201, {
          paymentUrl: payment.checkout_url,
          paymentId: payment.id,
          payment,
        });
      }
      if (
        request.method === "POST"
        && ["/api/webhooks/skipcash", "/api/payments/webhook"].includes(url.pathname)
      ) {
        const webhookBody = request.body;
        const verified = webhookBody && typeof webhookBody === "object" && !Buffer.isBuffer(webhookBody)
          ? verifySkipCashWebhook({ headers: request.headers, body: webhookBody })
          : verifySkipCashWebhook({ headers: request.headers, rawBody: await readRawBody(request) });
        const event = verified.event;
        const paymentId = String(event.PaymentId || "");
        console.info("SkipCash webhook verified", paymentId);
        const transactionId = String(event.TransactionId || "");
        const amountCents = parseSkipCashAmount(event.Amount);
        let mappedStatus;
        try {
          mappedStatus = mapSkipCashStatus(event.StatusId);
        } catch {
          throw new AppError("SkipCash webhook contains an unsupported StatusId.", 400);
        }
        let payment = await store.findPaymentByReference(paymentId);
        if (!payment) {
          const transaction = transactionId ? await store.findPaymentByTransactionId(transactionId) : null;
          if (transaction && ["cancelled", "failed", "rejected"].includes(mappedStatus.state)) {
            if (
              amountCents !== transaction.amount_cents
              || !event.Custom1
              || String(event.Custom1) !== transaction.custom1
            ) {
              throw new AppError("SkipCash webhook details did not match the saved payment.", 400);
            }
            const ignored = await store.recordIgnoredSkipCashWebhook(transactionId, {
              eventId: verified.eventId,
              paymentId,
              transactionId,
              amountCents,
              custom1: String(event.Custom1),
              statusId: mappedStatus.statusId,
              state: mappedStatus.state,
              visaId: event.VisaId || null,
            });
            console.info("SkipCash webhook ignored for an unknown failed payment attempt", transaction._id.toHexString(), paymentId);
            return sendJson(response, 200, { ok: true, ignored: true, duplicate: ignored.duplicate });
          }
          throw new AppError("SkipCash payment reference was not found.", 404);
        }
        if (
          !transactionId
          || payment.merchant_transaction_id !== transactionId
          || !event.Custom1
          || payment.custom1 !== String(event.Custom1)
        ) {
          throw new AppError("SkipCash webhook order references did not match the saved payment.", 400);
        }
        if (amountCents === null || amountCents !== payment.amount_cents) {
          throw new AppError("SkipCash webhook amount did not match the saved payment.", 400);
        }
        const result = await store.applySkipCashWebhook({
          paymentId,
          transactionId,
          amountCents,
          custom1: String(event.Custom1),
          statusId: mappedStatus.statusId,
          state: mappedStatus.state,
          providerStatus: mappedStatus.state,
          visaId: event.VisaId || null,
          finishedDate: null,
          eventId: verified.eventId,
        });
        if (!result) throw new AppError("Payment reference was not found.", 404);
        console.info(
          result.duplicate ? "SkipCash webhook already processed" : "SkipCash webhook processed",
          payment._id.toHexString(),
          paymentId,
          mappedStatus.state,
        );
        return sendJson(response, 200, { ok: true, payment: paymentView(result.payment), duplicate: result.duplicate });
      }
      if (segments[0] === "api" && segments[1] === "payments" && segments.length === 3 && request.method === "GET") {
        const payment = getPaymentMode() === "mock"
          ? await store.findPaymentById(segments[2]).then((record) => record && paymentView(record))
          : await refreshSandboxPayment(store, segments[2], paymentFetch);
        if (!payment) throw new AppError("Payment was not found.", 404);
        return sendJson(response, 200, { paymentId: payment.id, status: payment.state, payment });
      }
      if (segments[0] === "api" && segments[1] === "payments" && segments[3] === "refresh" && request.method === "POST") {
        const payment = await refreshSandboxPayment(store, segments[2], paymentFetch);
        return sendJson(response, 200, { payment, mode: getPaymentMode() });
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
        throw new AppError("Use POST /api/webhooks/skipcash for verified SkipCash payment notifications.", 404);
      }
      return sendJson(response, 404, { error: "Route not found." });
    } catch (error) {
      const status = error instanceof AppError
        ? error.statusCode
        : Number.isInteger(error.statusCode) ? error.statusCode : 500;
      if (status === 500) console.error("API request failed:", error.message);
      return sendJson(response, status, { error: error.message || "Unexpected server error." });
    }
  });
  return server;
}

async function start() {
  const missingSmtpVariables = getMissingSmtpVariables();
  if (missingSmtpVariables.length) {
    console.warn(`Email follow-up disabled; missing server variables: ${missingSmtpVariables.join(", ")}`);
  }
  if (!process.env.SMTP_HOST && process.env.SSMTP_HOST) {
    console.warn("Found SSMTP_HOST; rename it to SMTP_HOST in the backend environment file.");
  }
  if (getPaymentMode() !== "mock") validateSkipCashConfiguration();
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
          lead_email: "avery@example.com",
          lead_phone: "+15555550123",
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
  EmailError,
  auditWebsite,
  createMongoStore,
  createPayment,
  getPaymentMode,
  createSkipCashAuthorization,
  createSkipCashPayment,
  generateSkipCashSignature,
  classifyAuditResponse,
  extractMetadata,
  fetchPublicHtml,
  isPublicIp,
  isValidEmailAddress,
  isValidWhatsAppPhone,
  normalizeWhatsAppPhone,
  processPaymentNotification,
  refreshSandboxPayment,
  createApiServer,
  getWhatsAppMode,
  getSkipCashConfig,
  getSkipCashEnvironment,
  mapSkipCashStatus,
  validateSkipCashConfiguration,
  signPaymentEvent,
  verifySkipCashWebhook,
  parseAttributes,
  paymentView,
  validateWebsiteUrl,
};
