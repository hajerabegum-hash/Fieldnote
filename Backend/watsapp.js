const crypto = require("node:crypto");

function normalizeWhatsAppPhone(phone) {
  return String(phone || "").replace(/[\s()-]/g, "");
}

function isValidWhatsAppPhone(phone) {
  return /^\+[1-9]\d{7,14}$/.test(normalizeWhatsAppPhone(phone));
}

async function sendWhatsAppMessage(toPhone, leadDetails) {
  const phone = normalizeWhatsAppPhone(toPhone);
  if (!isValidWhatsAppPhone(phone)) {
    return { success: false, error: "Enter a valid international phone number in E.164 format." };
  }

  const mode = (process.env.WHATSAPP_MODE || "mock").toLowerCase();
  if (!["mock", "live"].includes(mode)) {
    return { success: false, error: "WHATSAPP_MODE must be either mock or live." };
  }
  if (mode === "mock") {
    return {
      success: true,
      data: {
        state: "simulated",
        messageId: `mock-whatsapp-${crypto.randomUUID()}`,
        mode: "mock",
      },
    };
  }

  const token = process.env.WHATSAPP_TOKEN;
  const phoneId = process.env.PHONE_NUMBER_ID;
  if (!token || !phoneId) {
    return { success: false, error: "Live WhatsApp requires WHATSAPP_TOKEN and PHONE_NUMBER_ID." };
  }
  const apiVersion = process.env.WHATSAPP_API_VERSION || "v27.0";
  if (!/^v\d+\.\d+$/.test(apiVersion)) {
    return { success: false, error: "WHATSAPP_API_VERSION must use the format vNN.0." };
  }

  const leadName = String(leadDetails && leadDetails.leadName || "").trim();
  let websiteHost;
  try {
    websiteHost = new URL(String(leadDetails && leadDetails.websiteUrl || "")).hostname;
  } catch {
    return { success: false, error: "A valid website URL is required for WhatsApp follow-up." };
  }
  if (!leadName) return { success: false, error: "A lead name is required for WhatsApp follow-up." };
  const auditSummary = leadDetails.auditState === "complete"
    ? `We completed a basic website metadata audit for ${websiteHost}.`
    : `We couldn't complete a basic website metadata audit for ${websiteHost}.`;
  const message = `Hi ${leadName}, thanks for sharing your website with us. ${auditSummary} Reply here if you'd like to discuss the results.`;

  try {
    const response = await fetch(`https://graph.facebook.com/${apiVersion}/${phoneId}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: phone.slice(1),
        type: "text",
        text: { body: message },
      }),
    });
    const data = await response.json();
    if (!response.ok) {
      const detail = data && data.error && data.error.message;
      return { success: false, error: detail || `WhatsApp API request failed (${response.status}).` };
    }
    return {
      success: true,
      data: {
        state: "accepted",
        messageId: data.messages && data.messages[0] ? data.messages[0].id : null,
        mode: "live",
      },
    };
  } catch (error) {
    return { success: false, error: error.message || "WhatsApp API request failed." };
  }
}

module.exports = {
  sendWhatsAppMessage,
  normalizeWhatsAppPhone,
  isValidWhatsAppPhone,
};
