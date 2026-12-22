const crypto = require("node:crypto");

const DEFAULT_SANDBOX_URL = "https://skipcashtest.azurewebsites.net";
const DEFAULT_PRODUCTION_URL = "https://api.skipcash.app";
const PAYMENT_SIGNATURE_FIELDS = [
  "Uid", "KeyId", "Amount", "FirstName", "LastName", "Phone", "Email",
  "Street", "City", "State", "Country", "PostalCode", "TransactionId", "Custom1",
];
const WEBHOOK_SIGNATURE_FIELDS = ["PaymentId", "Amount", "StatusId", "TransactionId", "Custom1", "VisaId"];
const STATUS_BY_ID = new Map([
  [0, "new"],
  [1, "pending"],
  [2, "paid"],
  [3, "cancelled"],
  [4, "failed"],
  [5, "rejected"],
  [6, "refunded"],
  [7, "pending_refund"],
  [8, "refund_failed"],
  [12, "customer_started_payment"],
]);

class SkipCashError extends Error {
  constructor(message, statusCode = 502) {
    super(message);
    this.name = "SkipCashError";
    this.statusCode = statusCode;
  }
}

function hasValue(value) {
  return value !== undefined && value !== null && String(value) !== "";
}

function buildSignatureData(data, fields) {
  return fields
    .filter((field) => hasValue(data[field]))
    .map((field) => `${field}=${data[field]}`)
    .join(",");
}

function generateSkipCashSignature(paymentData, secretKey) {
  if (!secretKey) throw new SkipCashError("SkipCash secret key is not configured.", 503);
  const requiredFields = PAYMENT_SIGNATURE_FIELDS.slice(0, 7);
  if (requiredFields.some((field) => !hasValue(paymentData[field]))) {
    throw new SkipCashError("SkipCash payment is missing a required signature field.", 400);
  }
  const combinedData = buildSignatureData(paymentData, PAYMENT_SIGNATURE_FIELDS);
  return crypto.createHmac("sha256", secretKey).update(combinedData).digest("base64");
}

function generateSkipCashWebhookSignature(notification, webhookKey) {
  if (!webhookKey) throw new SkipCashError("SkipCash webhook key is not configured.", 503);
  const requiredFields = ["PaymentId", "Amount", "StatusId", "VisaId"];
  if (requiredFields.some((field) => !hasValue(notification[field]))) {
    throw new SkipCashError("SkipCash webhook is missing a required signature field.", 400);
  }
  return crypto.createHmac("sha256", webhookKey)
    .update(buildSignatureData(notification, WEBHOOK_SIGNATURE_FIELDS))
    .digest("base64");
}

function mapSkipCashStatus(statusId) {
  const normalizedId = Number(statusId);
  if (!Number.isInteger(normalizedId) || !STATUS_BY_ID.has(normalizedId)) {
    throw new SkipCashError("SkipCash returned an unknown payment status.", 502);
  }
  return { statusId: normalizedId, state: STATUS_BY_ID.get(normalizedId) };
}

function getSkipCashEnvironment() {
  const configured = String(process.env.SKIPCASH_ENVIRONMENT || "").trim().toLowerCase();
  const legacyMode = String(process.env.SKIPCASH_MODE || "").trim().toLowerCase();
  const environment = configured || (legacyMode === "production" ? "production" : "sandbox");
  if (!["sandbox", "production"].includes(environment)) {
    throw new SkipCashError("SKIPCASH_ENVIRONMENT must be sandbox or production.", 503);
  }
  return environment;
}

function getSkipCashConfig() {
  const environment = getSkipCashEnvironment();
  const baseUrl = environment === "sandbox"
    ? process.env.SKIPCASH_SANDBOX_URL || DEFAULT_SANDBOX_URL
    : process.env.SKIPCASH_PRODUCTION_URL || DEFAULT_PRODUCTION_URL;
  const keyId = process.env.SKIPCASH_KEY_ID;
  const secretKey = process.env.SKIPCASH_SECRET_KEY;
  const clientId = process.env.SKIPCASH_CLIENT_ID;
  const webhookKey = process.env.SKIPCASH_WEBHOOK_KEY;
  if (!keyId || !secretKey || !clientId || !webhookKey) {
    throw new SkipCashError(
      "SkipCash requires SKIPCASH_KEY_ID, SKIPCASH_SECRET_KEY, SKIPCASH_CLIENT_ID, and SKIPCASH_WEBHOOK_KEY in the server environment.",
      503,
    );
  }
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new SkipCashError("The configured SkipCash URL is invalid.", 503);
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new SkipCashError("The configured SkipCash URL must be a valid HTTPS URL.", 503);
  }
  return { environment, baseUrl: url.origin, keyId, secretKey, clientId, webhookKey };
}

function validateSkipCashConfiguration() {
  const config = getSkipCashConfig();
  const publicAppUrl = process.env.PUBLIC_APP_URL || process.env.FRONTEND_ORIGIN || "http://localhost:5173";
  let url;
  try {
    url = new URL(publicAppUrl);
  } catch {
    throw new SkipCashError("PUBLIC_APP_URL must be a valid HTTP or HTTPS URL.", 503);
  }
  if (
    (url.protocol !== "https:" && !(config.environment === "sandbox" && url.protocol === "http:" && url.hostname === "localhost"))
  ) {
    throw new SkipCashError("PUBLIC_APP_URL must use HTTPS except for local sandbox development.", 503);
  }
  return config;
}

function splitCustomerName(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) {
    throw new SkipCashError("A first and last name are required for SkipCash checkout.", 400);
  }
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") };
}

function parseAmountCents(value) {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value || ""));
  return match ? Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0")) : null;
}

function validateCallbackUrl(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new SkipCashError(`A valid ${label} URL is required.`, 400);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "localhost")) {
    throw new SkipCashError(`${label} URL must use HTTPS.`, 400);
  }
  return url;
}

async function createSkipCashPayment({
  amount,
  currency,
  orderId,
  custom1 = crypto.randomUUID(),
  customerName,
  customerEmail,
  customerPhone,
  returnUrl,
  webhookUrl,
  subject,
  description,
}, fetchImpl = fetch) {
  const config = getSkipCashConfig();
  const amountString = typeof amount === "number" ? amount.toFixed(2) : String(amount || "");
  if (!/^\d+(?:\.\d{1,2})?$/.test(amountString) || Number(amountString) <= 0) {
    throw new SkipCashError("SkipCash amount must be a positive number with up to two decimals.", 400);
  }
  if (String(currency || "").toUpperCase() !== "QAR") {
    throw new SkipCashError("SkipCash checkout currently supports QAR only.", 400);
  }
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(String(orderId || ""))) {
    throw new SkipCashError("A valid merchant transaction ID is required.", 400);
  }
  if (typeof custom1 !== "string" || custom1.length > 300) {
    throw new SkipCashError("Custom1 must be a string of at most 300 characters.", 400);
  }
  const { firstName, lastName } = splitCustomerName(customerName);
  const phone = String(customerPhone || "").trim();
  const email = String(customerEmail || "").trim();
  if (
    firstName.length > 60 || lastName.length > 60
    || !/^[A-Za-zÀ-ÖØ-öø-ÿ .'-]+$/.test(firstName)
    || !/^[A-Za-zÀ-ÖØ-öø-ÿ .'-]+$/.test(lastName)
    || !/^\+[1-9]\d{7,14}$/.test(phone)
    || email.length > 255
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    throw new SkipCashError("SkipCash requires valid names, email, and international phone number.", 400);
  }
  const safeReturnUrl = validateCallbackUrl(returnUrl, "Return");
  const safeWebhookUrl = webhookUrl ? validateCallbackUrl(webhookUrl, "Webhook") : null;
  const paymentDetails = {
    Uid: crypto.randomUUID(),
    KeyId: config.keyId,
    Amount: Number(amountString).toFixed(2),
    FirstName: firstName,
    LastName: lastName,
    Phone: phone,
    Email: email,
    TransactionId: String(orderId),
    Custom1: custom1,
    Subject: String(subject || "Extended Website Audit"),
    Description: String(description || "Website audit report"),
    ReturnUrl: safeReturnUrl.toString(),
    ...(safeWebhookUrl ? { WebhookUrl: safeWebhookUrl.toString() } : {}),
  };
  const authorization = generateSkipCashSignature(paymentDetails, config.secretKey);
  const paymentUrl = `${config.baseUrl}/api/v1/payments`;
  let response;
  try {
    response = await fetchImpl(paymentUrl, {
      method: "POST",
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(paymentDetails),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new SkipCashError(`Could not reach SkipCash ${config.environment}.`);
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new SkipCashError("SkipCash returned an invalid checkout response.");
  }
  const result = payload && payload.resultObj;
  if (!response.ok || payload.hasError || !result) {
    const detail = String(payload.errorMessage || payload.error || "The provider rejected the checkout request.").slice(0, 250);
    throw new SkipCashError(`SkipCash checkout failed: ${detail}`);
  }
  let checkoutUrl;
  try {
    checkoutUrl = new URL(result.payUrl);
  } catch {
    throw new SkipCashError("SkipCash did not return a valid checkout URL.");
  }
  if (
    checkoutUrl.protocol !== "https:"
    || checkoutUrl.hostname !== new URL(config.baseUrl).hostname
    || typeof result.id !== "string"
    || !result.id
    || parseAmountCents(result.amount) !== parseAmountCents(paymentDetails.Amount)
    || result.currency !== "QAR"
    || result.transactionId !== paymentDetails.TransactionId
    || (result.custom1 && result.custom1 !== paymentDetails.Custom1)
  ) {
    throw new SkipCashError("SkipCash returned payment details that do not match the order.");
  }
  const { state, statusId } = mapSkipCashStatus(result.statusId);
  return {
    paymentId: result.id,
    paymentUrl: checkoutUrl.toString(),
    amountCents: parseAmountCents(result.amount),
    currency: result.currency,
    transactionId: result.transactionId || paymentDetails.TransactionId,
    custom1: result.custom1 || paymentDetails.Custom1,
    status: String(result.status || state).toLowerCase(),
    state,
    statusId,
    finishedDate: result.finishedDate || null,
    visaId: result.visaId || null,
  };
}

function verifySkipCashWebhook(request) {
  const webhookKey = process.env.SKIPCASH_WEBHOOK_KEY;
  if (!webhookKey) throw new SkipCashError("SKIPCASH_WEBHOOK_KEY is not configured.", 503);
  const supplied = request.headers && request.headers.authorization;
  if (typeof supplied !== "string" || !supplied) {
    throw new SkipCashError("SkipCash webhook Authorization header is missing.", 401);
  }
  let event = request.body;
  if (!event || typeof event !== "object" || Buffer.isBuffer(event)) {
    const rawBody = request.rawBody;
    if (!Buffer.isBuffer(rawBody) && typeof rawBody !== "string") {
      throw new SkipCashError("SkipCash webhook payload is required.", 400);
    }
    try {
      event = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody);
    } catch {
      throw new SkipCashError("SkipCash webhook payload is invalid.", 400);
    }
  }
  const expected = Buffer.from(generateSkipCashWebhookSignature(event, webhookKey), "utf8");
  const actual = Buffer.from(supplied, "utf8");
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new SkipCashError("SkipCash webhook signature is invalid.", 401);
  }
  const eventId = crypto.createHash("sha256")
    .update(buildSignatureData(event, WEBHOOK_SIGNATURE_FIELDS))
    .digest("hex");
  return { event, eventId };
}

module.exports = {
  SkipCashError,
  createSkipCashPayment,
  generateSkipCashSignature,
  generateSkipCashWebhookSignature,
  getSkipCashConfig,
  getSkipCashEnvironment,
  mapSkipCashStatus,
  validateSkipCashConfiguration,
  verifySkipCashWebhook,
};
