const nodemailer = require("nodemailer");
const crypto = require("node:crypto");
const net = require("node:net");

const REQUIRED_SMTP_VARIABLES = ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS"];

class EmailError extends Error {
  constructor(message, statusCode = 502) {
    super(message);
    this.name = "EmailError";
    this.statusCode = statusCode;
  }
}

function normalizeEmailAddress(value) {
  return String(value || "").trim().toLowerCase();
}

function isValidEmailAddress(value) {
  const email = normalizeEmailAddress(value);
  return email.length <= 254
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    && !email.includes("\r")
    && !email.includes("\n");
}

function getMissingSmtpVariables(environment = process.env) {
  return REQUIRED_SMTP_VARIABLES.filter((name) => !String(environment[name] || "").trim());
}

function getSmtpConfig(environment = process.env) {
  const missing = getMissingSmtpVariables(environment);
  if (missing.length) {
    throw new EmailError(`SMTP is not configured. Missing required variables: ${missing.join(", ")}.`, 503);
  }
  const user = String(environment.SMTP_USER || "").trim();
  const pass = String(environment.SMTP_PASS || "").trim();
  if (!isValidEmailAddress(user)) {
    throw new EmailError("SMTP_USER must be a valid sender email address.", 503);
  }

  const host = String(environment.SMTP_HOST || "").trim();
  const port = Number(environment.SMTP_PORT || 0);
  let secure = String(environment.SMTP_SECURE || "").trim().toLowerCase();

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new EmailError("SMTP_PORT must be a valid TCP port.", 503);
  }
  if (secure === "") secure = port === 465 ? "true" : "false";
  if (!["true", "false", "1", "0"].includes(secure)) {
    throw new EmailError("SMTP_SECURE must be true or false.", 503);
  }

  return {
    host,
    port,
    secure: secure === "true" || secure === "1",
    auth: { user, pass },
  };
}

function isEmailSendRequestAllowed(request, environment = process.env) {
  const remoteAddress = String(request.socket && request.socket.remoteAddress || "")
    .toLowerCase()
    .replace(/^::ffff:/, "");
  const addressType = net.isIP(remoteAddress);
  if (addressType === 4 && remoteAddress.startsWith("127.")) return true;
  if (addressType === 6 && remoteAddress === "::1") return true;

  const allowedAddresses = String(environment.EMAIL_FOLLOWUP_ALLOWED_IPS || "")
    .split(",")
    .map((address) => address.trim().toLowerCase().replace(/^::ffff:/, ""))
    .filter((address) => net.isIP(address));
  return allowedAddresses.includes(remoteAddress);
}

function createEmailTransport(environment = process.env) {
  return nodemailer.createTransport(getSmtpConfig(environment));
}

function classifySmtpError(error) {
  const code = String(error && error.code || "").toUpperCase();
  const responseCode = Number(error && error.responseCode);
  const safeResponseCode = Number.isInteger(responseCode) && responseCode > 0
    ? responseCode
    : null;
  const command = String(error && error.command || "").toUpperCase();
  const details = `${String(error && error.message || "")} ${String(error && error.response || "")}`;

  if (["EAUTH", "535", "534"].includes(code) || [534, 535].includes(safeResponseCode)) {
    return {
      code: code || "EAUTH",
      responseCode: safeResponseCode,
      category: "authentication",
      explanation: "SMTP authentication was rejected; check the provider account and SMTP credentials.",
      publicMessage: "SMTP authentication failed. Check the SMTP account credentials and provider access settings.",
    };
  }
  if (code === "ETIMEDOUT" || /timed?\s*out|timeout/i.test(details)) {
    return {
      code: code || "ETIMEDOUT",
      responseCode: safeResponseCode,
      category: "timeout",
      explanation: "The SMTP connection timed out.",
      publicMessage: "The SMTP connection timed out. Check the provider and network settings.",
    };
  }
  if (
    code === "ETLS"
    || command.includes("STARTTLS")
    || /starttls|tls|ssl|certificate/i.test(details)
  ) {
    return {
      code: code || "ETLS",
      responseCode: safeResponseCode,
      category: "tls",
      explanation: "SMTP TLS negotiation failed.",
      publicMessage: "SMTP TLS negotiation failed. Check the provider's STARTTLS or secure-port settings.",
    };
  }
  if (
    ["EENVELOPE", "EINVALIDRECIPIENT"].includes(code)
    || command.includes("RCPT")
    || /recipient|invalid address/i.test(details)
  ) {
    return {
      code: code || "EINVALIDRECIPIENT",
      responseCode: safeResponseCode,
      category: "recipient",
      explanation: "The SMTP provider rejected the recipient address.",
      publicMessage: "The SMTP provider rejected the recipient email address.",
    };
  }
  if ([
    "ECONNECTION",
    "ESOCKET",
    "ECONNREFUSED",
    "EHOSTUNREACH",
    "ENOTFOUND",
    "ECONNRESET",
    "EPIPE",
  ].includes(code)) {
    return {
      code,
      responseCode: safeResponseCode,
      category: "connection",
      explanation: "The SMTP server connection failed.",
      publicMessage: "Could not connect to the SMTP server. Check the host, port, and network settings.",
    };
  }
  return {
    code: code || "UNKNOWN",
    responseCode: safeResponseCode,
    category: "provider",
    explanation: "The SMTP provider rejected or could not complete the request.",
    publicMessage: "The SMTP provider could not complete the request.",
  };
}

function logSmtpFailure(error, operation = "send", logger = console.error) {
  const diagnostic = classifySmtpError(error);
  logger("SMTP operation failed", {
    operation,
    code: diagnostic.code,
    responseCode: diagnostic.responseCode,
    category: diagnostic.category,
    explanation: diagnostic.explanation,
  });
  return diagnostic;
}

function getSafeSmtpError(error, operation = "send") {
  const diagnostic = logSmtpFailure(error, operation);
  return new EmailError(diagnostic.publicMessage, 502);
}

async function sendEmail({ to, subject, message, senderName }, transport, environment = process.env) {
  if (!isValidEmailAddress(to)) throw new EmailError("A valid recipient email address is required.", 400);
  if (typeof subject !== "string" || subject.trim().length < 1 || subject.trim().length > 200) {
    throw new EmailError("Subject is required and must be at most 200 characters.", 400);
  }
  if (typeof message !== "string" || message.trim().length < 1 || message.trim().length > 5000) {
    throw new EmailError("Message is required and must be at most 5000 characters.", 400);
  }
  if (/[\r\n]/.test(subject)) throw new EmailError("Subject cannot contain line breaks.", 400);

  const config = getSmtpConfig(environment);
  const senderEmail = config.auth.user;
  const sender = senderName
    ? `"${String(senderName).replace(/["\\\r\n]/g, "").slice(0, 100)}" <${senderEmail}>`
    : senderEmail;
  let result;
  try {
    result = await (transport || createEmailTransport(environment)).sendMail({
      from: sender,
      to: normalizeEmailAddress(to),
      subject: subject.trim(),
      text: message.trim(),
    });
  } catch (error) {
    throw getSafeSmtpError(error, "send");
  }

  const accepted = Array.isArray(result && result.accepted)
    ? result.accepted.map(normalizeEmailAddress)
    : [];
  if (!accepted.includes(normalizeEmailAddress(to))) {
    const rejection = result && Array.isArray(result.rejectedErrors)
      ? result.rejectedErrors[0]
      : null;
    const diagnostic = logSmtpFailure(
      rejection || { code: "EINVALIDRECIPIENT" },
      "send",
    );
    throw new EmailError(diagnostic.publicMessage, 502);
  }
  return {
    messageId: result && result.messageId ? String(result.messageId) : null,
    accepted,
  };
}

async function verifySmtpConnection(transport, environment = process.env) {
  const smtpTransport = transport || createEmailTransport(environment);
  try {
    await smtpTransport.verify();
    return { verified: true };
  } catch (error) {
    throw getSafeSmtpError(error, "verify");
  }
}

function verifySmtpAdminKey(request, environment = process.env) {
  const expected = String(environment.SMTP_ADMIN_API_KEY || "").trim();
  if (!expected) throw new EmailError("SMTP_ADMIN_API_KEY is not configured on the server.", 503);
  const authorization = String(request.headers && request.headers.authorization || "");
  const match = /^Bearer ([^\r\n]+)$/.exec(authorization);
  if (!match) throw new EmailError("Administrator authorization required.", 401);
  const supplied = Buffer.from(match[1]);
  const expectedBuffer = Buffer.from(expected);
  if (
    supplied.length !== expectedBuffer.length
    || !crypto.timingSafeEqual(supplied, expectedBuffer)
  ) {
    throw new EmailError("Invalid administrator authorization.", 401);
  }
}

module.exports = {
  EmailError,
  createEmailTransport,
  classifySmtpError,
  getMissingSmtpVariables,
  getSmtpConfig,
  getSafeSmtpError,
  isValidEmailAddress,
  isEmailSendRequestAllowed,
  logSmtpFailure,
  normalizeEmailAddress,
  sendEmail,
  verifySmtpAdminKey,
  verifySmtpConnection,
};
