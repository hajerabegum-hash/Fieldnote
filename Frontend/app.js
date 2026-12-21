const API = document.querySelector('meta[name="api-base"]').content;
const historyList = document.querySelector("#history-list");
const details = document.querySelector("#selected-audit");
const formStatus = document.querySelector("#form-status");
const errorBox = document.querySelector("#audit-error");
let selectedId = null;
let paymentMode = "mock";
let emailMode = "mock";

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
  return state;
}

function stateBadge(state, mode) {
  const palette = state === "complete" || state === "accepted" || state === "paid"
    ? "bg-[#edf1e9] text-olive-600"
    : state === "failed" ? "bg-red-50 text-red-700" : "bg-[#f5efe7] text-clay-500";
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
      <div class="mt-3 flex flex-wrap gap-2 text-[10px]"><span class="rounded-full bg-sand-100 px-2.5 py-1 text-stone-600">Email · ${audit.latestEmailState ? escapeHtml(stateLabel(audit.latestEmailState, audit.latestEmailMode || emailMode)) : "not sent"}</span><span class="rounded-full bg-sand-100 px-2.5 py-1 text-stone-600">Payment · ${audit.latestPaymentState ? escapeHtml(audit.latestPaymentState) : "none"}</span></div>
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
  const isSandbox = paymentMode === "sandbox";
  const checkout = isSandbox && payment.checkout_url
    ? `<a href="${escapeHtml(payment.checkout_url)}" target="_blank" rel="noopener noreferrer" class="mt-3 inline-flex rounded-lg bg-olive-500 px-3 py-2 text-[11px] font-semibold text-white hover:bg-olive-600">Open SkipCash sandbox checkout</a>`
    : "";
  const refresh = isSandbox && payment.state === "pending"
    ? `<button data-refresh-payment="${escapeHtml(payment.id)}" class="mt-3 rounded-lg border border-sand-300 px-3 py-2 text-[11px] font-semibold text-stone-600 hover:bg-white">Refresh payment status</button>`
    : "";
  return `<div class="rounded-xl border border-sand-200 bg-sand-50 p-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div><p class="text-xs font-semibold text-ink-800">Extended audit · ${escapeHtml(payment.currency)} ${amount}</p><p class="mt-1 text-[10px] text-stone-500">Reference: ${escapeHtml(payment.provider_reference)}</p></div>
      ${stateBadge(payment.state)}
    </div>
    <p class="mt-2 text-[10px] text-clay-500">${isSandbox ? "SkipCash sandbox only — no production payment was made." : "SIMULATED CHECKOUT — no payment was collected."}</p>
    ${payment.provider_status ? `<p class="mt-1 text-[10px] text-stone-500">Provider status: ${escapeHtml(payment.provider_status)}</p>` : ""}
    ${payment.state === "pending" && paymentMode === "mock" ? `<div class="mt-3 flex gap-2"><button data-payment-ref="${escapeHtml(payment.provider_reference)}" data-payment-status="paid" class="rounded-lg bg-olive-500 px-3 py-2 text-[11px] font-semibold text-white hover:bg-olive-600">Simulate paid notification</button><button data-payment-ref="${escapeHtml(payment.provider_reference)}" data-payment-status="failed" class="rounded-lg border border-sand-300 px-3 py-2 text-[11px] font-semibold text-stone-600 hover:bg-white">Simulate failure</button></div>` : ""}
    ${checkout}${refresh}
  </div>`;
}

function renderDetails(data) {
  const audit = data.audit;
  const previousEmailAttempt = data.emailAttempts[0] || null;
  const previousAttemptWasMock = previousEmailAttempt
    && (previousEmailAttempt.mode === "mock" || (!previousEmailAttempt.mode && previousEmailAttempt.state === "accepted"))
    && ["accepted", "simulated"].includes(previousEmailAttempt.state);
  const canRetryFailedEmail = emailMode === "live"
    && previousEmailAttempt
    && previousEmailAttempt.state === "failed"
    && previousEmailAttempt.retryable === true;
  const canSendEmail = audit.emailOptIn
    && (!previousEmailAttempt || canRetryFailedEmail || (emailMode === "live" && previousAttemptWasMock));
  const emailButtonLabel = canRetryFailedEmail
    ? "Retry email after fixing SMTP settings"
    : previousEmailAttempt && !previousAttemptWasMock
      ? "One live attempt recorded"
      : previousAttemptWasMock && emailMode === "mock"
        ? "Simulation recorded · switch to live to send"
        : previousAttemptWasMock
          ? "Send live thank-you email"
          : emailMode === "mock"
            ? "Simulate thank-you email"
            : "Send thank-you email";
  const nameParts = String(audit.leadName || "").trim().split(/\s+/);
  const firstName = nameParts.shift() || "";
  const lastName = nameParts.join(" ");
  const sandboxBuyerFields = paymentMode === "sandbox" ? `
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
    <div class="mt-5 grid gap-4 lg:grid-cols-2">
      <div class="rounded-xl border border-sand-200 p-4">
        <div class="flex items-start justify-between gap-3"><div><p class="text-xs font-semibold text-ink-800">Email follow-up</p><p class="mt-1 text-[11px] text-stone-500">${audit.emailOptIn ? `Opt-in recorded for ${escapeHtml(audit.leadEmail || "this email address")}.` : "No opt-in recorded."}</p></div>${data.emailAttempts.length ? stateBadge(data.emailAttempts[0].state, data.emailAttempts[0].mode || emailMode) : ""}</div>
        <button id="send-email" type="button" ${!canSendEmail ? "disabled" : ""} class="mt-3 rounded-lg bg-ink-800 px-3 py-2 text-xs font-semibold text-white hover:bg-ink-700 disabled:cursor-not-allowed disabled:opacity-40">${emailButtonLabel}</button>
        ${data.emailAttempts.length ? `<p class="mt-2 text-[10px] text-stone-500">${data.emailAttempts[0].messageId ? `Message ID: ${escapeHtml(data.emailAttempts[0].messageId)}` : escapeHtml(data.emailAttempts[0].error || "No SMTP message ID returned.")}</p>` : ""}
      </div>
      <div class="rounded-xl border border-sand-200 p-4">
        <div class="flex items-start justify-between gap-3"><div><p class="text-xs font-semibold text-ink-800">Extended audit · QAR 49</p><p class="mt-1 text-[11px] text-stone-500">Fixed price · ${paymentMode === "sandbox" ? "SkipCash sandbox" : "local simulation"}.</p></div><span class="text-xs font-semibold text-ink-700">QAR 49</span></div>
        ${sandboxBuyerFields}
        <button id="create-payment" type="button" class="mt-3 rounded-lg border border-sand-300 px-3 py-2 text-xs font-semibold text-ink-800 hover:bg-sand-50">${paymentMode === "sandbox" ? "Create sandbox checkout" : "Create mock checkout"}</button>
      </div>
    </div>
    <div class="mt-4 space-y-3">${data.payments.map(renderPayment).join("")}</div>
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
    emailOptIn: document.querySelector("#email-opt-in").checked,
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
  const status = details.querySelector("#action-status");
  if (event.target.closest("#send-email")) {
    status.textContent = "Sending email follow-up…";
    try {
      const result = await api(`/audits/${selectedId}/email`, { method: "POST", body: "{}" });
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
      if (paymentMode === "sandbox") {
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
      const result = await api(`/audits/${selectedId}/payments`, {
        method: "POST",
        body: JSON.stringify(buyer),
      });
      await loadHistory();
      await selectAudit(selectedId);
      details.querySelector("#action-status").textContent = result.note;
    } catch (error) {
      status.textContent = error.message;
    }
  }
  const refreshButton = event.target.closest("[data-refresh-payment]");
  if (refreshButton) {
    status.textContent = "Verifying status with SkipCash sandbox…";
    try {
      const result = await api(`/payments/${encodeURIComponent(refreshButton.dataset.refreshPayment)}/refresh`, {
        method: "POST",
        body: "{}",
      });
      await loadHistory();
      await selectAudit(selectedId);
      details.querySelector("#action-status").textContent = `SkipCash sandbox status: ${result.payment.state}.`;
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
  try {
    const health = await api("/health");
    paymentMode = health.paymentMode;
    emailMode = health.emailMode;
    document.querySelector("#mode-label").textContent = `MongoDB: ${health.databaseName} · Email ${health.emailMode} · payments ${health.paymentMode}`;
  } catch {
    document.querySelector("#mode-label").textContent = "API unavailable";
  }
  await loadHistory();
  try {
    const drafts = await api("/outreach");
    const linkedin = drafts.linkedin;
    const email = drafts.email;
    document.querySelector("#outreach-content").innerHTML = [
      ["LinkedIn post", linkedin],
      ["Email follow-up", email],
    ].map(([title, draft]) => `<article class="rounded-2xl border border-sand-200 bg-white p-5 shadow-card">
      <div class="mb-3 flex items-center justify-between"><h3 class="text-sm font-semibold text-ink-800">${title}</h3><span class="rounded-full bg-sand-100 px-2.5 py-1 text-[9px] font-bold uppercase tracking-wider text-clay-500">Draft only</span></div>
      <p class="text-sm leading-6 text-stone-600">${escapeHtml(draft.copy)}</p>
      <div class="mt-4 grid gap-2 border-t border-sand-100 pt-3 text-[11px] leading-5"><p><b class="text-ink-700">Audience</b> · ${escapeHtml(draft.audience)}</p><p><b class="text-ink-700">Call to action</b> · ${escapeHtml(draft.callToAction)}</p><p><b class="text-ink-700">Metric</b> · ${escapeHtml(draft.metric)}</p></div>
    </article>`).join("");
  } catch (error) {
    document.querySelector("#outreach-content").innerHTML = `<p class="text-xs text-stone-500">${escapeHtml(error.message)}</p>`;
  }

  const query = new URLSearchParams(location.search);
  const returnedPaymentId = query.get("payment-return");
  if (returnedPaymentId) {
    try {
      const result = await api(`/payments/${encodeURIComponent(returnedPaymentId)}/refresh`, {
        method: "POST",
        body: "{}",
      });
      await selectAudit(result.payment.audit_id);
      details.querySelector("#action-status").textContent = `SkipCash sandbox status: ${result.payment.state}.`;
      await loadHistory();
    } catch (error) {
      document.querySelector("#mode-label").textContent = `Payment status could not be verified: ${error.message}`;
    } finally {
      history.replaceState(null, "", location.pathname);
    }
  }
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

initialize();
