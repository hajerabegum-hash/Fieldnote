const API = document.querySelector('meta[name="api-base"]').content;
const historyList = document.querySelector("#history-list");
const details = document.querySelector("#selected-audit");
const formStatus = document.querySelector("#form-status");
const errorBox = document.querySelector("#audit-error");
let selectedId = null;
let paymentMode = "mock";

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

function stateBadge(state) {
  const palette = state === "complete" || state === "accepted" || state === "paid"
    ? "bg-[#edf1e9] text-olive-600"
    : state === "failed" ? "bg-red-50 text-red-700" : "bg-[#f5efe7] text-clay-500";
  const label = state === "accepted" ? "Accepted · not delivered" : state;
  return `<span class="rounded-full px-2.5 py-1 text-[10px] font-bold capitalize ${palette}">${escapeHtml(label)}</span>`;
}

function renderHistory(audits) {
  document.querySelector("#audit-count").textContent = audits.length;
  if (!audits.length) {
    historyList.innerHTML = '<p class="col-span-full rounded-2xl border border-dashed border-sand-300 bg-white/50 p-6 text-sm text-stone-500">No audits yet. Run your first public-page snapshot above.</p>';
    return;
  }
  historyList.innerHTML = audits.map((audit) => `
    <button type="button" data-audit-id="${audit.id}" class="group rounded-2xl border border-sand-200 bg-white p-4 text-left shadow-card transition hover:-translate-y-0.5 hover:border-sand-300">
      <div class="mb-3 flex items-center justify-between gap-2">${stateBadge(audit.auditState)}<span class="text-[10px] text-stone-400">#${audit.id}</span></div>
      <p class="truncate text-sm font-semibold text-ink-800">${escapeHtml(audit.title || audit.inputUrl)}</p>
      <p class="mt-1 truncate text-xs text-stone-500">${escapeHtml(audit.finalUrl || audit.inputUrl)}</p>
      <div class="mt-3 flex flex-wrap gap-2 text-[10px]"><span class="rounded-full bg-sand-100 px-2.5 py-1 text-stone-600">Message · ${audit.latestMessageState ? escapeHtml(audit.latestMessageState) : "not sent"}</span><span class="rounded-full bg-sand-100 px-2.5 py-1 text-stone-600">Payment · ${audit.latestPaymentState ? escapeHtml(audit.latestPaymentState) : "none"}</span></div>
      <div class="mt-4 flex items-center justify-between border-t border-sand-100 pt-3 text-[10px] text-stone-400">
        <span>${escapeHtml(audit.leadName)}</span><span>${escapeHtml(audit.createdAt)}</span>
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
  return `<div class="rounded-xl border border-sand-200 bg-sand-50 p-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div><p class="text-xs font-semibold text-ink-800">Extended audit · ${escapeHtml(payment.currency)} ${amount}</p><p class="mt-1 text-[10px] text-stone-500">Reference: ${escapeHtml(payment.provider_reference)}</p></div>
      ${stateBadge(payment.state)}
    </div>
    <p class="mt-2 text-[10px] text-clay-500">SIMULATED CHECKOUT — no payment was collected.</p>
    ${payment.state === "pending" && paymentMode === "mock" ? `<div class="mt-3 flex gap-2"><button data-payment-ref="${escapeHtml(payment.provider_reference)}" data-payment-status="paid" class="rounded-lg bg-olive-500 px-3 py-2 text-[11px] font-semibold text-white hover:bg-olive-600">Simulate paid notification</button><button data-payment-ref="${escapeHtml(payment.provider_reference)}" data-payment-status="failed" class="rounded-lg border border-sand-300 px-3 py-2 text-[11px] font-semibold text-stone-600 hover:bg-white">Simulate failure</button></div>` : ""}
  </div>`;
}

function renderDetails(data) {
  const audit = data.audit;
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
        <div class="flex items-start justify-between gap-3"><div><p class="text-xs font-semibold text-ink-800">WhatsApp follow-up</p><p class="mt-1 text-[11px] text-stone-500">${audit.whatsappOptIn ? "Explicit opt-in recorded." : "No opt-in recorded."}</p></div>${data.messages.length ? stateBadge(data.messages[0].state) : ""}</div>
        <button id="send-whatsapp" type="button" ${!audit.whatsappOptIn || data.messages.length ? "disabled" : ""} class="mt-3 rounded-lg bg-ink-800 px-3 py-2 text-xs font-semibold text-white hover:bg-ink-700 disabled:cursor-not-allowed disabled:opacity-40">${data.messages.length ? "One test attempt recorded" : "Send one test follow-up"}</button>
        ${data.messages.length ? `<p class="mt-2 text-[10px] text-stone-500">${data.messages[0].providerMessageId ? `Provider ID: ${escapeHtml(data.messages[0].providerMessageId)}` : escapeHtml(data.messages[0].error || "No provider message ID returned.")}</p>` : ""}
      </div>
      <div class="rounded-xl border border-sand-200 p-4">
        <div class="flex items-start justify-between gap-3"><div><p class="text-xs font-semibold text-ink-800">Extended audit · QAR 49</p><p class="mt-1 text-[11px] text-stone-500">Fixed price · sandbox adapter only.</p></div><span class="text-xs font-semibold text-ink-700">QAR 49</span></div>
        <button id="create-payment" type="button" class="mt-3 rounded-lg border border-sand-300 px-3 py-2 text-xs font-semibold text-ink-800 hover:bg-sand-50">Create sandbox checkout</button>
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
  const status = details.querySelector("#action-status");
  if (event.target.closest("#send-whatsapp")) {
    status.textContent = "Sending one test message…";
    try {
      const result = await api(`/audits/${selectedId}/messages`, { method: "POST", body: "{}" });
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
      const result = await api(`/audits/${selectedId}/payments`, { method: "POST", body: "{}" });
      status.textContent = result.note;
      await loadHistory();
      await selectAudit(selectedId);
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

  const paymentRef = new URLSearchParams(location.search).get("mock-payment");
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
