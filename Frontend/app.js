const API = document.querySelector('meta[name="api-base"]').content;
const historyList = document.querySelector("#history-list");
const details = document.querySelector("#selected-audit");
const formStatus = document.querySelector("#form-status");
const errorBox = document.querySelector("#audit-error");
let selectedId = null;
let selectedAudit = null;
let paymentMode = "mock";
let whatsappMode = "mock";

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function valueOrMissing(value) {
  return value ? escapeHtml(value) : '<span class="italic text-stone-400">Not found</span>';
}

async function api(path, options = {}) {
  let response;
  try {
    response = await fetch(`${API}${path}`, {
      ...options,
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    });
  } catch (error) {
    if (error instanceof TypeError) {
      throw new Error(`Cannot reach the backend API. Start it in another terminal with "npm run start:api" and retry.`);
    }
    throw error;
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
  return result;
}

function stateLabel(state, mode) {
  if (state === "simulated" || (state === "accepted" && mode === "mock")) return "Simulation · not sent";
  if (state === "accepted") return "Accepted · delivery not confirmed";
  return ({
    new: "New",
    pending: "Pending",
    paid: "Paid",
    cancelled: "Cancelled",
    failed: "Failed",
    rejected: "Rejected",
    refunded: "Refunded",
    pending_refund: "Pending refund",
    refund_failed: "Refund failed",
    customer_started_payment: "Customer started payment",
  })[state] || state;
}

function stateBadge(state, mode) {
  const palette = state === "complete" || state === "accepted" || state === "paid" || state === "refunded"
    ? "bg-[#edf1e9] text-olive-600"
    : ["failed", "cancelled", "rejected", "refund_failed"].includes(state)
      ? "bg-red-50 text-red-700"
      : "bg-[#f5efe7] text-clay-500";
  return `<span class="rounded-full px-2.5 py-1 text-[10px] font-bold capitalize ${palette}">${escapeHtml(stateLabel(state, mode))}</span>`;
}

function renderHistory(audits) {
  document.querySelector("#audit-count").textContent = audits.length;
  if (!audits.length) {
    historyList.innerHTML = '<p class="col-span-full rounded-2xl border border-dashed border-sand-300 bg-white/50 p-6 text-sm text-stone-500">No audits yet. Run your first public-page snapshot above.</p>';
    return;
  }
  historyList.innerHTML = audits.map((audit) => `
    <button type="button" data-audit-id="${audit.id}" class="group min-w-0 overflow-hidden rounded-2xl border border-sand-200 bg-white p-4 text-left shadow-card transition hover:-translate-y-0.5 hover:border-sand-300">
      <div class="mb-3 flex min-w-0 items-center justify-between gap-2">${stateBadge(audit.auditState)}<span class="min-w-0 max-w-[45%] truncate text-[10px] text-stone-400">#${audit.id}</span></div>
      <p class="min-w-0 truncate text-sm font-semibold text-ink-800">${escapeHtml(audit.title || audit.inputUrl)}</p>
      <p class="mt-1 min-w-0 truncate text-xs text-stone-500">${escapeHtml(audit.finalUrl || audit.inputUrl)}</p>
      <div class="mt-3 flex flex-wrap gap-2 text-[10px]"><span class="rounded-full bg-sand-100 px-2.5 py-1 text-stone-600">WhatsApp · ${audit.latestWhatsAppState ? escapeHtml(stateLabel(audit.latestWhatsAppState, audit.latestWhatsAppMode || whatsappMode)) : "not sent"}</span><span class="rounded-full bg-sand-100 px-2.5 py-1 text-stone-600">Email · ${audit.latestEmailState ? escapeHtml(audit.latestEmailState) : "not sent"}</span><span class="rounded-full bg-sand-100 px-2.5 py-1 text-stone-600">Payment · ${audit.latestPaymentState ? escapeHtml(audit.latestPaymentState) : "none"}</span></div>
      <div class="mt-4 flex min-w-0 items-center justify-between gap-2 border-t border-sand-100 pt-3 text-[10px] text-stone-400">
        <span class="min-w-0 truncate">${escapeHtml(audit.leadName)}</span><span class="shrink-0">${escapeHtml(audit.createdAt)}</span>
      </div>
    </button>`).join("");
}

async function loadHistory() {
  try {
    const { audits } = await api("/audits");
    renderHistory(audits);
    if (selectedId && !audits.some((audit) => String(audit.id) === String(selectedId))) {
      selectedId = null;
      details.classList.add("hidden");
    }
  } catch (error) {
    historyList.innerHTML = `<p class="col-span-full rounded-2xl bg-red-50 p-5 text-sm text-red-800">${escapeHtml(error.message)}</p>`;
  }
}

function renderPayment(payment) {
  const amount = (payment.amount_cents / 100).toFixed(2);
  const isLiveCheckout = paymentMode !== "mock";
  const checkout = isLiveCheckout && payment.checkout_url
    ? `<a href="${escapeHtml(payment.checkout_url)}" target="_blank" rel="noopener noreferrer" class="mt-3 inline-flex rounded-lg bg-olive-500 px-3 py-2 text-[11px] font-semibold text-white hover:bg-olive-600">Open SkipCash checkout</a>`
    : "";
  const refresh = isLiveCheckout && !["refunded", "creation_failed"].includes(payment.state)
    ? `<button data-refresh-payment="${escapeHtml(payment.id)}" class="mt-3 rounded-lg border border-sand-300 px-3 py-2 text-[11px] font-semibold text-stone-600 hover:bg-white">Refresh payment status</button>`
    : "";
  return `<div class="rounded-xl border border-sand-200 bg-sand-50 p-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div><p class="text-xs font-semibold text-ink-800">Extended audit · ${escapeHtml(payment.currency)} ${amount}</p><p class="mt-1 text-[10px] text-stone-500">Provider reference: ${escapeHtml(payment.provider_reference)}</p><p class="mt-1 text-[10px] text-stone-500">Transaction: ${escapeHtml(payment.transaction_id || "Not available")}</p></div>
      ${stateBadge(payment.state)}
    </div>
    <p class="mt-2 text-[10px] text-clay-500">${isLiveCheckout ? `SkipCash ${escapeHtml(paymentMode)} checkout.` : "SIMULATED CHECKOUT — no payment was collected."}</p>
    ${payment.provider_status ? `<p class="mt-1 text-[10px] text-stone-500">Provider status: ${escapeHtml(payment.provider_status)}</p>` : ""}
    ${payment.state === "pending" && paymentMode === "mock" ? `<div class="mt-3 flex gap-2"><button data-payment-ref="${escapeHtml(payment.provider_reference)}" data-payment-status="paid" class="rounded-lg bg-olive-500 px-3 py-2 text-[11px] font-semibold text-white hover:bg-olive-600">Simulate paid notification</button><button data-payment-ref="${escapeHtml(payment.provider_reference)}" data-payment-status="failed" class="rounded-lg border border-sand-300 px-3 py-2 text-[11px] font-semibold text-stone-600 hover:bg-white">Simulate failure</button></div>` : ""}
    ${checkout}${refresh}
  </div>`;
}

function renderDetails(data) {
  const audit = data.audit;
  selectedAudit = audit;
  const previousWhatsAppAttempt = data.whatsappAttempts[0] || null;
  const emailAttempts = data.emailAttempts || [];
  const emailHistory = emailAttempts.map((attempt) => `
    <div class="flex items-start gap-3 rounded-xl border border-sand-200 bg-sand-50 p-3">
      <span class="mt-0.5 text-base" aria-hidden="true">✉</span>
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <p class="truncate text-xs font-semibold text-ink-800">${escapeHtml(attempt.subject)}</p>
          ${stateBadge(attempt.state)}
        </div>
        <p class="mt-1 truncate text-[10px] text-stone-500">To: ${escapeHtml(attempt.recipient)}</p>
        <p class="mt-1 text-[10px] text-stone-400">${escapeHtml(attempt.sentAt || attempt.createdAt)}</p>
        ${attempt.error ? `<p class="mt-1 text-[10px] text-red-700">${escapeHtml(attempt.error)}</p>` : ""}
      </div>
    </div>`).join("");
  const previousAttemptWasMock = previousWhatsAppAttempt
    && previousWhatsAppAttempt.mode === "mock"
    && ["accepted", "simulated"].includes(previousWhatsAppAttempt.state);
  const canSendWhatsApp = audit.whatsappOptIn
    && audit.leadPhone
    && (!previousWhatsAppAttempt || (whatsappMode === "live" && previousAttemptWasMock));
  const whatsappButtonLabel = previousWhatsAppAttempt && !previousAttemptWasMock
    ? "One live attempt recorded"
    : previousAttemptWasMock && whatsappMode === "mock"
      ? "Simulation recorded · switch to live to send"
      : previousAttemptWasMock
        ? "Send live WhatsApp follow-up"
        : whatsappMode === "mock"
          ? "Simulate WhatsApp follow-up"
          : "Send WhatsApp follow-up";
  const nameParts = String(audit.leadName || "").trim().split(/\s+/);
  const firstName = nameParts.shift() || "";
  const lastName = nameParts.join(" ");
  const sandboxBuyerFields = paymentMode !== "mock" ? `
    <div id="payment-buyer-fields" class="mt-3 grid gap-2 sm:grid-cols-2">
        <label class="block text-[11px] font-medium text-stone-600">First name
          <input id="payment-first-name" required maxlength="60" value="${escapeHtml(firstName)}" class="mt-1 w-full rounded-lg border border-sand-200 bg-sand-50 px-3 py-2 text-xs text-ink-800" />
        </label>
        <label class="block text-[11px] font-medium text-stone-600">Last name
          <input id="payment-last-name" required maxlength="60" value="${escapeHtml(lastName)}" class="mt-1 w-full rounded-lg border border-sand-200 bg-sand-50 px-3 py-2 text-xs text-ink-800" />
        </label>
        <label class="block text-[11px] font-medium text-stone-600 sm:col-span-2">International phone
          <input id="payment-phone" type="tel" inputmode="tel" autocomplete="tel" required pattern="\\+[1-9][0-9]{7,14}" placeholder="+97455551234" class="mt-1 w-full rounded-lg border border-sand-200 bg-sand-50 px-3 py-2 text-xs text-ink-800" />
          <span class="mt-1 block text-[10px] text-stone-400">Include the country code, for example +97455551234.</span>
        </label>
    </div>` : `<p class="mt-2 text-[10px] text-stone-500">Mock mode only. No provider request or payment is made.</p>`;
  const metadata = [
    ["Page title", audit.title],
    ["Meta description", audit.metaDescription],
    ["Canonical URL", audit.canonicalUrl],
    ["First H1", audit.firstH1],
    ["Open Graph title", audit.ogTitle],
    ["Open Graph description", audit.ogDescription],
  ];
  details.innerHTML = `
    <div class="flex flex-wrap items-start justify-between gap-4">
      <div><span class="mb-2 inline-flex rounded-full bg-[#eef0e9] px-3 py-1 text-[10px] font-bold uppercase tracking-[.15em] text-olive-600">Audit #${audit.id} · ${stateBadge(audit.auditState)}</span>
        <h2 class="serif mt-2 text-2xl text-ink-900">${escapeHtml(audit.title || "Website snapshot")}</h2>
        <a class="mt-1 block break-all text-xs text-olive-600 underline decoration-sand-300 underline-offset-2" href="${escapeHtml(audit.finalUrl || audit.inputUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(audit.finalUrl || audit.inputUrl)}</a>
        <p class="mt-1 text-[11px] text-stone-500">HTTP status: ${audit.statusCode ? escapeHtml(audit.statusCode) : "Not available"} · Lead: ${escapeHtml(audit.leadName)}</p>
      </div>
      <button id="close-details" type="button" class="rounded-lg px-3 py-2 text-xs text-stone-500 hover:bg-sand-100" aria-label="Close audit details">Close ×</button>
    </div>
    ${audit.auditError ? `<p class="mt-4 rounded-xl bg-red-50 p-3 text-xs text-red-800">${escapeHtml(audit.auditError)}</p>` : ""}
    <div class="mt-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">${metadata.map(([label, value]) => `<div class="min-h-24 rounded-xl border border-sand-200 bg-sand-50 p-4"><p class="text-[10px] font-bold uppercase tracking-[.12em] text-stone-400">${label}</p><p class="mt-2 break-words text-sm leading-5 text-ink-800">${valueOrMissing(value)}</p></div>`).join("")}</div>
    <div class="mt-5 grid gap-4 lg:grid-cols-3">
      <div class="rounded-xl border border-sand-200 p-4">
        <div class="flex items-start justify-between gap-3"><div><p class="text-xs font-semibold text-ink-800">WhatsApp follow-up</p><p class="mt-1 text-[11px] text-stone-500">${audit.whatsappOptIn ? `Opt-in recorded for ${escapeHtml(audit.leadPhone || "this phone number")}.` : "No opt-in recorded."}</p></div>${data.whatsappAttempts.length ? stateBadge(data.whatsappAttempts[0].state, data.whatsappAttempts[0].mode) : ""}</div>
        <button id="send-whatsapp" type="button" ${!canSendWhatsApp ? "disabled" : ""} class="mt-3 rounded-lg bg-ink-800 px-3 py-2 text-xs font-semibold text-white hover:bg-ink-700 disabled:cursor-not-allowed disabled:opacity-40">${whatsappButtonLabel}</button>
        ${data.whatsappAttempts.length ? `<p class="mt-2 text-[10px] text-stone-500">${data.whatsappAttempts[0].messageId ? `Message ID: ${escapeHtml(data.whatsappAttempts[0].messageId)}` : escapeHtml(data.whatsappAttempts[0].error || "No WhatsApp message ID returned.")}</p>` : ""}
      </div>
      <div class="rounded-xl border border-sand-200 p-4">
        <div class="flex items-start justify-between gap-3">
          <div><p class="text-xs font-semibold text-ink-800">Email follow-up</p><p class="mt-1 text-[11px] text-stone-500">${audit.leadEmail ? `Lead: ${escapeHtml(audit.leadEmail)}` : "No email address recorded."}</p></div>
          ${emailAttempts.length ? stateBadge(emailAttempts[0].state) : ""}
        </div>
        <button id="open-email-modal" type="button" ${!audit.leadEmail || emailAttempts.length ? "disabled" : ""} class="mt-3 inline-flex items-center gap-2 rounded-lg border border-sand-300 px-3 py-2 text-xs font-semibold text-ink-800 hover:bg-sand-50 disabled:cursor-not-allowed disabled:opacity-40">
          <span aria-hidden="true">✉</span> ${emailAttempts.length ? "Email follow-up recorded" : "Email follow-up"}
        </button>
      </div>
      <div class="rounded-xl border border-sand-200 p-4">
        <div class="flex items-start justify-between gap-3"><div><p class="text-xs font-semibold text-ink-800">Extended audit · QAR 49</p><p class="mt-1 text-[11px] text-stone-500">Fixed price · ${paymentMode === "mock" ? "SkipCash not configured" : `SkipCash ${escapeHtml(paymentMode)}`}.</p></div><span class="text-xs font-semibold text-ink-700">QAR 49</span></div>
        ${sandboxBuyerFields}
        <button id="create-payment" type="button" class="mt-3 rounded-lg border border-sand-300 px-3 py-2 text-xs font-semibold text-ink-800 hover:bg-sand-50">Continue to SkipCash checkout</button>
      </div>
    </div>
    <div class="mt-4 space-y-3">${data.payments.map(renderPayment).join("")}</div>
    ${emailAttempts.length ? `<div class="mt-5 rounded-xl border border-sand-200 p-4"><div class="mb-3 flex items-center gap-2"><span aria-hidden="true">✉</span><p class="text-xs font-semibold text-ink-800">Email follow-up history</p></div><div class="space-y-2">${emailHistory}</div></div>` : ""}
    <p id="action-status" role="status" class="mt-3 text-xs text-stone-500"></p>`;
  details.classList.remove("hidden");
}

async function selectAudit(id) {
  selectedId = id;
  try {
    const data = await api(`/audits/${encodeURIComponent(id)}`);
    renderDetails(data);
    details.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.classList.remove("hidden");
  }
}

function openEmailModal(audit) {
  const modal = document.createElement("div");
  modal.id = "email-modal";
  modal.className = "fixed inset-0 z-50 grid place-items-center bg-ink-900/40 p-4";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-labelledby", "email-modal-title");
  modal.innerHTML = `
    <form id="email-followup-form" class="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-3xl border border-sand-200 bg-white p-6 shadow-card">
      <div class="flex items-start justify-between gap-4">
        <div><p class="text-[10px] font-bold uppercase tracking-[.18em] text-clay-500">Email follow-up</p><h2 id="email-modal-title" class="serif mt-1 text-2xl text-ink-900">Compose message</h2></div>
        <button type="button" data-cancel-email class="rounded-lg px-2 py-1 text-sm text-stone-500 hover:bg-sand-100" aria-label="Cancel email">×</button>
      </div>
      <div class="mt-5 space-y-4">
        <label class="block text-xs font-semibold text-ink-700">Recipient
          <input id="email-recipient" type="email" maxlength="254" required value="${escapeHtml(audit.leadEmail || "")}" class="mt-1 w-full rounded-xl border border-sand-200 bg-sand-50 px-3 py-2 text-sm" />
        </label>
        <label class="block text-xs font-semibold text-ink-700">Subject
          <input id="email-subject" type="text" maxlength="200" required value="Website Audit Follow-up" class="mt-1 w-full rounded-xl border border-sand-200 bg-sand-50 px-3 py-2 text-sm" />
        </label>
        <label class="block text-xs font-semibold text-ink-700">Message
          <textarea id="email-message" maxlength="5000" required rows="7" class="mt-1 w-full resize-y rounded-xl border border-sand-200 bg-sand-50 px-3 py-2 text-sm">Hello ${escapeHtml(audit.leadName || "")},\n\nWe reviewed your website and would be happy to discuss the audit results.\n\nBest regards,\nFieldnote</textarea>
        </label>
        <p id="email-modal-status" role="status" class="text-xs text-stone-500"></p>
      </div>
      <div class="mt-5 flex justify-end gap-3">
        <button type="button" data-cancel-email class="rounded-lg px-4 py-2 text-xs font-semibold text-stone-600 hover:bg-sand-100">Cancel</button>
        <button id="send-email" type="submit" class="rounded-lg bg-ink-800 px-4 py-2 text-xs font-semibold text-white hover:bg-ink-700 disabled:cursor-wait disabled:opacity-60">Send Email</button>
      </div>
    </form>`;
  document.body.append(modal);
  const form = modal.querySelector("#email-followup-form");
  const status = modal.querySelector("#email-modal-status");
  const sendButton = modal.querySelector("#send-email");
  modal.querySelectorAll("[data-cancel-email]").forEach((button) => {
    button.addEventListener("click", () => modal.remove());
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    status.textContent = "";
    if (!form.reportValidity()) return;
    const recipient = modal.querySelector("#email-recipient").value.trim();
    const subject = modal.querySelector("#email-subject").value.trim();
    const message = modal.querySelector("#email-message").value.trim();
    if (!recipient || !subject || !message) {
      status.textContent = "Complete every field before sending.";
      return;
    }
    sendButton.disabled = true;
    sendButton.textContent = "Sending…";
    status.textContent = "Submitting email through the SMTP provider…";
    try {
      const result = await api(`/audits/${encodeURIComponent(audit.id)}/email-followup`, {
        method: "POST",
        body: JSON.stringify({ to: recipient, subject, message }),
      });
      status.textContent = `${result.note} Recipient: ${recipient}`;
      sendButton.textContent = "Submitted";
      await loadHistory();
      await selectAudit(audit.id);
      setTimeout(() => modal.remove(), 1200);
    } catch (error) {
      status.textContent = error.message;
      sendButton.disabled = false;
      sendButton.textContent = "Send Email";
    }
  });
  modal.querySelector("#email-recipient").focus();
}

document.querySelector("#audit-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  errorBox.classList.add("hidden");
  formStatus.textContent = "Fetching public page…";
  const submitButton = document.querySelector("#submit-audit");
  submitButton.disabled = true;
  const payload = {
    url: document.querySelector("#website-url").value.trim(),
    leadName: document.querySelector("#lead-name").value.trim(),
    leadEmail: document.querySelector("#lead-email").value.trim(),
    leadPhone: document.querySelector("#lead-phone").value.trim(),
    whatsappOptIn: document.querySelector("#whatsapp-opt-in").checked,
  };
  try {
    const { audit } = await api("/audits", { method: "POST", body: JSON.stringify(payload) });
    formStatus.textContent = audit.auditState === "complete" ? "Audit saved." : "Audit saved with a fetch error.";
    await loadHistory();
    await selectAudit(audit.id);
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.classList.remove("hidden");
    formStatus.textContent = "";
  } finally {
    submitButton.disabled = false;
  }
});

historyList.addEventListener("click", (event) => {
  const button = event.target.closest("[data-audit-id]");
  if (button) selectAudit(button.dataset.auditId);
});

details.addEventListener("click", async (event) => {
  if (event.target.closest("#close-details")) {
    details.classList.add("hidden");
    selectedId = null;
    return;
  }
  if (event.target.closest("#open-email-modal")) {
    if (selectedAudit) openEmailModal(selectedAudit);
    return;
  }
  const status = details.querySelector("#action-status");
  if (event.target.closest("#send-whatsapp")) {
    status.textContent = "Sending WhatsApp follow-up…";
    try {
      const result = await api(`/audits/${selectedId}/whatsapp`, { method: "POST", body: "{}" });
      status.textContent = `${result.note} Mode: ${result.mode}.`;
      await loadHistory();
      await selectAudit(selectedId);
    } catch (error) {
      status.textContent = error.message;
    }
  }
  if (event.target.closest("#create-payment")) {
    status.textContent = "Creating checkout…";
    try {
      let buyer = {};
      if (paymentMode !== "mock") {
        const fields = {
          firstName: details.querySelector("#payment-first-name"),
          lastName: details.querySelector("#payment-last-name"),
          phone: details.querySelector("#payment-phone"),
        };
        if (!Object.values(fields).every((field) => field.reportValidity())) {
          status.textContent = "";
          return;
        }
        buyer = Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.value.trim()]));
      }
      const customer = paymentMode === "mock"
        ? { name: selectedAudit.leadName, email: selectedAudit.leadEmail, phone: selectedAudit.leadPhone }
        : {
          name: `${buyer.firstName} ${buyer.lastName}`.trim(),
          email: selectedAudit.leadEmail,
          phone: buyer.phone,
        };
      const result = await api("/payments/create", {
        method: "POST",
        body: JSON.stringify({
          auditId: selectedId,
          amount: "49.00",
          currency: "QAR",
          customer,
        }),
      });
      if (!result.paymentUrl || !result.paymentId) throw new Error("SkipCash did not return a valid checkout link.");
      window.location.assign(result.paymentUrl);
    } catch (error) {
      status.textContent = error.message;
    }
  }
  const refreshButton = event.target.closest("[data-refresh-payment]");
  if (refreshButton) {
    status.textContent = "Verifying status with SkipCash…";
    try {
      const result = await api(`/payments/${encodeURIComponent(refreshButton.dataset.refreshPayment)}/refresh`, {
        method: "POST",
        body: "{}",
      });
      await loadHistory();
      await selectAudit(selectedId);
      details.querySelector("#action-status").textContent = `SkipCash payment status: ${result.payment.state}.`;
    } catch (error) {
      status.textContent = error.message;
    }
  }
  const notificationButton = event.target.closest("[data-payment-ref]");
  if (notificationButton) {
    status.textContent = "Applying simulated provider notification…";
    try {
      await api(`/payments/${encodeURIComponent(notificationButton.dataset.paymentRef)}/mock-notify`, {
        method: "POST",
        body: JSON.stringify({ status: notificationButton.dataset.paymentStatus }),
      });
      status.textContent = "Simulated notification processed; payment state is saved.";
      await loadHistory();
      await selectAudit(selectedId);
    } catch (error) {
      status.textContent = error.message;
    }
  }
});

document.querySelector("#refresh-history").addEventListener("click", loadHistory);

async function initialize() {
  if (location.pathname === "/payment/return") {
    await initializePaymentReturn();
    return;
  }
  try {
    const health = await api("/health");
    paymentMode = health.paymentMode;
    whatsappMode = health.whatsappMode;
    document.querySelector("#mode-label").textContent = `MongoDB: ${health.databaseName} · WhatsApp ${health.whatsappMode} · payments ${health.paymentMode}`;
  } catch {
    document.querySelector("#mode-label").textContent = "API unavailable";
  }
  await loadHistory();
  try {
    const drafts = await api("/outreach");
    const linkedin = drafts.linkedin;
    const whatsapp = drafts.whatsapp;
    document.querySelector("#outreach-content").innerHTML = [
      ["LinkedIn post", linkedin],
      ["WhatsApp follow-up", whatsapp],
    ].map(([title, draft]) => `<article class="rounded-2xl border border-sand-200 bg-white p-5 shadow-card">
      <div class="mb-3 flex items-center justify-between"><h3 class="text-sm font-semibold text-ink-800">${title}</h3><span class="rounded-full bg-sand-100 px-2.5 py-1 text-[9px] font-bold uppercase tracking-wider text-clay-500">Draft only</span></div>
      <p class="text-sm leading-6 text-stone-600">${escapeHtml(draft.copy)}</p>
      <div class="mt-4 grid gap-2 border-t border-sand-100 pt-3 text-[11px] leading-5"><p><b class="text-ink-700">Audience</b> · ${escapeHtml(draft.audience)}</p><p><b class="text-ink-700">Call to action</b> · ${escapeHtml(draft.callToAction)}</p><p><b class="text-ink-700">Metric</b> · ${escapeHtml(draft.metric)}</p></div>
    </article>`).join("");
  } catch (error) {
    document.querySelector("#outreach-content").innerHTML = `<p class="text-xs text-stone-500">${escapeHtml(error.message)}</p>`;
  }

  const query = new URLSearchParams(location.search);
  const paymentRef = query.get("mock-payment");
  if (paymentRef) {
    const { audits } = await api("/audits");
    for (const audit of audits) {
      const record = await api(`/audits/${audit.id}`);
      if (record.payments.some((payment) => payment.provider_reference === paymentRef)) {
        await selectAudit(audit.id);
        break;
      }
    }
  }
}

async function initializePaymentReturn() {
  const paymentId = new URLSearchParams(location.search).get("paymentId");
  document.body.innerHTML = `
    <main class="mx-auto max-w-xl px-5 py-16">
      <section class="rounded-3xl border border-sand-200 bg-white p-8 shadow-card">
        <p class="text-[10px] font-bold uppercase tracking-[.18em] text-clay-500">SkipCash · payment return</p>
        <h1 class="serif mt-2 text-3xl text-ink-900">Payment status</h1>
        <p id="return-message" role="status" aria-live="polite" class="mt-4 text-sm text-stone-600">Checking the verified payment status…</p>
        <dl id="return-details" class="mt-5 hidden space-y-2 rounded-xl bg-sand-50 p-4 text-xs text-stone-600">
          <div class="flex justify-between gap-4"><dt>Status</dt><dd id="return-status" class="font-semibold"></dd></div>
          <div class="flex justify-between gap-4"><dt>Amount</dt><dd id="return-amount"></dd></div>
          <div class="flex justify-between gap-4"><dt>Transaction reference</dt><dd id="return-transaction" class="break-all text-right"></dd></div>
        </dl>
        <button id="return-refresh" type="button" class="mt-5 rounded-lg bg-olive-500 px-4 py-2 text-xs font-semibold text-white hover:bg-olive-600">Refresh status</button>
        <a href="/" class="ml-3 text-xs font-semibold text-olive-600 underline">Return to audit studio</a>
      </section>
    </main>`;
  const message = document.querySelector("#return-message");
  const refreshButton = document.querySelector("#return-refresh");
  const detailsPanel = document.querySelector("#return-details");
  const statusElement = document.querySelector("#return-status");
  const amountElement = document.querySelector("#return-amount");
  const transactionElement = document.querySelector("#return-transaction");
  if (!paymentId) {
    message.textContent = "The return link is missing its payment reference. Open the audit studio to check payment history.";
    refreshButton.disabled = true;
    return;
  }
  const refresh = async () => {
    message.textContent = "Checking the verified payment status…";
    refreshButton.disabled = true;
    try {
      const { payment } = await api(`/payments/${encodeURIComponent(paymentId)}`);
      statusElement.textContent = stateLabel(payment.state);
      amountElement.textContent = `${payment.currency} ${(payment.amount_cents / 100).toFixed(2)}`;
      transactionElement.textContent = payment.transaction_id || payment.provider_reference;
      detailsPanel.classList.remove("hidden");
      message.textContent = payment.state === "paid"
        ? "Payment confirmed by SkipCash."
        : payment.state === "failed" || payment.state === "cancelled" || payment.state === "rejected"
          ? "SkipCash did not complete this payment."
          : `SkipCash reports ${stateLabel(payment.state).toLowerCase()}. Refresh again if the provider is still processing.`;
    } catch (error) {
      message.textContent = `Could not verify the payment: ${error.message}`;
    } finally {
      refreshButton.disabled = false;
    }
  };
  refreshButton.addEventListener("click", refresh);
  await refresh();
}

initialize();
