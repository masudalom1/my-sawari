import axios from "axios";
import { claimBookingNotification, finishBookingNotification } from "./bookingNotification.service.js";

const API_URL = process.env.WATI_API_URL?.trim().replace(/\/+$/, "");
const TENANT_ID = process.env.WATI_TENANT_ID;
const API_TOKEN = process.env.WATI_API_TOKEN?.trim().replace(/^(?:Bearer\s+)+/i, "");
// Accept the existing origin + tenant convention and an explicitly account-
// scoped URL without ever appending a tenant twice.
const ACCOUNT_URL = (() => {
  try {
    const url = new URL(API_URL);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !TENANT_ID || !/^[\w-]+$/.test(TENANT_ID)) return null;
    if (url.pathname === "/") return `${url.origin}/${TENANT_ID}`;
    return url.pathname.replace(/\/$/, "") === `/${TENANT_ID}` ? `${url.origin}/${TENANT_ID}` : null;
  } catch { return null; }
})();

// Callers await these before responding, so a slow WATI must not hang the request.
const WATI_TIMEOUT_MS = 15000;
const bookingConfirmationTemplate =
  process.env.WATI_BOOKING_CONFIRMATION_TEMPLATE_NAME?.trim() ||
  "booking_confirmation_message_v1";

const isConfigured = () => Boolean(ACCOUNT_URL && API_TOKEN);

// Logs only the last 4 digits of the customer's number.
const maskPhone = (mobile) => `******${String(mobile).slice(-4)}`;

// WATI answers HTTP 200 with { result: false, info } for e.g. invalid numbers.
const failedResult = (data) => {
  if (data?.result === true) return null;
  if (data?.result === false)
    return data.info || data.message || "WATI rejected the message";
  return "WATI returned an unconfirmed API response";
};

const formatPhone = (phone) => {
  const value = String(phone || "").trim();
  if (!/^\+?[\d\s()-]+$/.test(value)) return "";
  let mobile = value.replace(/\D/g, "");
  if (mobile.startsWith("00")) mobile = mobile.slice(2);
  if (!value.startsWith("+") && mobile.length === 11 && mobile.startsWith("0"))
    mobile = mobile.slice(1);
  // Decide from length as well as prefix: an Indian local number may begin 91.
  if (!value.startsWith("+") && mobile.length === 10) mobile = `91${mobile}`;
  return /^[1-9]\d{7,14}$/.test(mobile) ? mobile : "";
};

// Existing mobile driver_task_assigned template; no customer message is sent.
export const sendDriverAssignedMessage = async (task) => {
  if (!isConfigured())
    return { success: false, error: "WATI is not configured" };
  const driver = task?.assignedTo,
    mobile = formatPhone(driver?.mobileNumber);
  if (!mobile)
    return { success: false, error: "Invalid team member mobile number" };
  const clean = (value) =>
    String(value ?? "-")
      .replace(/[\r\n\t]+/g, " ")
      .trim()
      .slice(0, 500) || "-";
  const scheduled = task.scheduledAt && new Date(task.scheduledAt);
  const dateOptions = {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
  };
  const timeOptions = {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  };
  const params = {
    driver_name: driver.fullName || "Team member",
    task_type: task.type === "pickup" ? "Pickup" : "Drop",
    customer_name: task.customerName || "Customer",
    customer_mobile: task.mobileNumber || "Not available",
    vehicle: [task.vehicleName, task.vehicleNumber].filter(Boolean).join(" - "),
    location:
      [task.address, task.landmark && `Near ${task.landmark}`]
        .filter(Boolean)
        .join(", ") || "Not added",
    reach_date:
      scheduled && Number.isFinite(+scheduled)
        ? new Intl.DateTimeFormat("en-IN", dateOptions).format(scheduled)
        : "-",
    reach_time:
      scheduled && Number.isFinite(+scheduled)
        ? new Intl.DateTimeFormat("en-IN", timeOptions).format(scheduled)
        : "-",
    booking_code: task.bookingCode || "-",
    map_link: task.address
      ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(task.address)}`
      : "-",
  };
  try {
    const response = await axios.post(
      `${ACCOUNT_URL}/api/v2/sendTemplateMessage?whatsappNumber=${mobile}`,
      {
        template_name: "driver_task_assigned",
        broadcast_name: `driver_task_${Date.now()}`,
        parameters: Object.entries(params).map(([name, value]) => ({
          name,
          value: clean(value),
        })),
      },
      {
        headers: {
          Authorization: `Bearer ${API_TOKEN}`,
          "Content-Type": "application/json",
        },
        timeout: WATI_TIMEOUT_MS,
      },
    );
    return failedResult(response.data)
      ? { success: false, error: "Assignment notification rejected" }
      : { success: true };
  } catch {
    // Provider errors can contain recipient numbers, URLs and credentials.
    console.warn("WATI task assignment notification failed.");
    return { success: false, error: "Assignment notification failed" };
  }
};

// Booking creation and handover use the same approved, parameter-free template.
// Keep one verified payload path so template metadata, media and sender stay aligned.
export const sendBookingConfirmation = async ({ customer, notificationContext }) =>
  sendBookingCreatedMessage(customer?.mobileNumber, notificationContext);

const templateConfigurationError = (reason) => {
  const error = `WATI template configuration error: ${bookingConfirmationTemplate} ${reason}`;
  console.error(error);
  return { success: false, error };
};

// Use the account's existing template metadata; never substitute another
// template, language, namespace or guessed media-parameter name.
const fetchBookingCreatedTemplate = async () => {
  if (!isConfigured())
    return templateConfigurationError(
      "cannot be verified because WATI is not configured.",
    );
  const startedAt = Date.now();
  try {
    for (let pageNumber = 1; pageNumber <= 10; pageNumber += 1) {
      const remaining = WATI_TIMEOUT_MS - (Date.now() - startedAt);
      if (remaining <= 0)
        return templateConfigurationError(
          "approval lookup timed out; sending skipped.",
        );
      const response = await axios.get(
        `${ACCOUNT_URL}/api/v1/getMessageTemplates`,
        {
          headers: {
            Authorization: `Bearer ${API_TOKEN}`,
            Accept: "application/json",
          },
          params: { pageSize: 100, pageNumber },
          timeout: remaining,
        },
      );
      const data = response.data;
      // The connected account returns result:"success" for this GET API;
      // template-send responses use result:true instead.
      if (
        !["success", true].includes(data?.result) ||
        !Array.isArray(data?.messageTemplates)
      ) {
        return templateConfigurationError(
          "lookup did not return confirmed template metadata; sending skipped.",
        );
      }
      const template = data.messageTemplates.find(
        (item) => item?.elementName === bookingConfirmationTemplate,
      );
      if (template) {
        if (template.status !== "APPROVED")
          return templateConfigurationError(
            "is not APPROVED; sending skipped.",
          );
        if (!Array.isArray(template.customParams))
          return templateConfigurationError(
            "has unverifiable parameter metadata; sending skipped.",
          );
        const content = JSON.stringify({
          body: template.body,
          header: template.header,
          footer: template.footer,
          buttons: template.buttons,
        });
        if (template.customParams.length || /\{\{[^}]+\}\}/.test(content)) {
          return templateConfigurationError(
            "requires parameters that the empty booking parameter list does not supply; sending skipped.",
          );
        }
        const header = template.header;
        if (
          header?.headerParamMapping &&
          Object.keys(header.headerParamMapping).length
        ) {
          return templateConfigurationError(
            "requires mapped header parameters that the booking payload does not supply; sending skipped.",
          );
        }
        const headerType = String(
          header?.typeString || header?.headerTypeString || "",
        ).toLowerCase();
        // WATI stores headers uploaded from a PC in mediaFromPC, with empty
        // link/mediaHeaderId. They are still configured static media.
        const hasStaticMedia = [header?.mediaHeaderId, header?.link, header?.mediaFromPC].some(
          (value) => typeof value === "string" && value.trim(),
        );
        if (
          ["image", "video", "document"].includes(headerType) &&
          !hasStaticMedia
        ) {
          return templateConfigurationError(
            "has a media header without a configured WATI asset; sending skipped.",
          );
        }
        const channelTimeout = WATI_TIMEOUT_MS - (Date.now() - startedAt);
        if (channelTimeout <= 0)
          return templateConfigurationError(
            "sender lookup timed out; sending skipped.",
          );
        const channelResponse = await axios.get(
          `${ACCOUNT_URL}/api/v2/whatsapp/phoneNumbers`,
          {
            headers: {
              Authorization: `Bearer ${API_TOKEN}`,
              Accept: "application/json",
            },
            timeout: channelTimeout,
          },
        );
        if (!Array.isArray(channelResponse.data))
          return templateConfigurationError(
            "sender lookup returned unconfirmed metadata; sending skipped.",
          );
        const contexts = Array.isArray(template.wabaContextIds)
          ? template.wabaContextIds.map(String)
          : [];
        const channels = channelResponse.data.filter((channel) => {
          if (channel?.enabled !== true) return false;
          const sameWaba =
            template.wabaId &&
            channel.wabaId &&
            String(channel.wabaId) === String(template.wabaId);
          // The account's default sender has no wabaContextId; its WABA ID
          // still binds it to the approved template without guessing a number.
          if (contexts.length)
            return channel.wabaContextId
              ? contexts.includes(String(channel.wabaContextId))
              : sameWaba;
          return !template.wabaId || sameWaba;
        });
        const channelNumber =
          channels.length === 1 ? formatPhone(channels[0].phoneNumber) : "";
        if (!channelNumber)
          return templateConfigurationError(
            "does not have one unambiguous enabled sender channel; sending skipped.",
          );
        return {
          success: true,
          template: {
            name: bookingConfirmationTemplate,
            status: template.status,
            language:
              typeof template.language === "string"
                ? template.language
                : template.language?.value,
            parameterNames: [],
            headerType,
            hasStaticMedia,
          },
          channelNumber,
        };
      }
      if (data.messageTemplates.length < 100) break;
    }
    return templateConfigurationError(
      "was not found in the connected account; sending skipped.",
    );
  } catch {
    // Do not log Axios URLs, authorization headers or raw provider responses.
    return templateConfigurationError(
      "approval/parameter lookup failed; sending skipped.",
    );
  }
};

let metadataFlight = null, metadataCache = null;
export const invalidateBookingMetadata = () => { metadataCache = null; };
// Explicit verification always rechecks the account. Concurrent reads share one
// request; only successful transactional metadata is cached, for 30 seconds.
export const verifyBookingCreatedTemplate = () => {
  if (!metadataFlight) metadataFlight = fetchBookingCreatedTemplate().finally(() => { metadataFlight = null; });
  return metadataFlight;
};
const bookingMetadata = async context => {
  if (context && metadataCache?.expires > Date.now()) return metadataCache.value;
  const value = await verifyBookingCreatedTemplate();
  if (context && value.success) metadataCache = { value, expires: Date.now() + 30000 };
  return value;
};
export const sendBookingCreatedMessage = async (mobileNumber, notificationContext = null) => {
  let claim;
  try {
    if (!isConfigured()) {
      console.warn("WATI is not configured; booking created message not sent.");
      return { success: false, error: "WATI is not configured" };
    }

    const mobile = formatPhone(mobileNumber);
    if (!mobile)
      return { success: false, error: "Invalid customer mobile number" };

    const verification = await bookingMetadata(notificationContext);
    if (!verification.success) return verification;
    claim = await claimBookingNotification(notificationContext, mobile, verification);
    if (claim?.replayed) return claim.result;

    const payload = {
      template_name: bookingConfirmationTemplate,
      broadcast_name: `booking_created_${Date.now()}`,
      channel_number: verification.channelNumber,
      parameters: [], // Verified against the account; static header stays in WATI.
    };

    const response = await axios.post(
      `${ACCOUNT_URL}/api/v2/sendTemplateMessage?whatsappNumber=${mobile}`,
      payload,
      {
        headers: {
          Authorization: `Bearer ${API_TOKEN}`,
          "Content-Type": "application/json",
        },
        timeout: WATI_TIMEOUT_MS,
      },
    );

    const receivers = response.data?.receivers;
    const recipientRejected = Array.isArray(receivers) && (
      receivers.length !== 1 || receivers.some((receiver) =>
        receiver.isValidWhatsAppNumber === false || receiver.errors?.length,
      )
    );
    const rejection = failedResult(response.data) ||
      (response.data?.error ? "WATI rejected the message" : null) ||
      (recipientRejected ? "WATI rejected the recipient" : null);
    if (rejection) {
      invalidateBookingMetadata();
      console.warn("WATI booking confirmation rejected.", {
        template: bookingConfirmationTemplate,
        recipient: maskPhone(mobile),
        stage: "provider_response",
      });
      const result = { success: false, error: rejection };
      await finishBookingNotification(claim, result, { unconfirmed: response.data?.result !== false && !recipientRejected && !response.data?.error });
      return result;
    }

    const localMessageId = receivers?.[0]?.localMessageId || null;
    // Acceptance is not delivery. Keep the provider ID for history/webhook
    // correlation without logging raw responses, credentials or phone numbers.
    console.log("WATI booking confirmation accepted.", {
      template: bookingConfirmationTemplate,
      recipient: maskPhone(mobile),
      localMessageId,
      broadcastName: payload.broadcast_name,
      deliveryStatus: "accepted",
    });

    const result = {
      success: true,
      data: response.data,
      localMessageId,
      deliveryStatus: "accepted",
    };
    await finishBookingNotification(claim, result);
    return result;
  } catch (error) {
    invalidateBookingMetadata();
    // Keep an attempted send pending/unconfirmed on storage failures or unknown
    // network outcomes. No worker blindly resends a transactional notification.
    await finishBookingNotification(claim, { success: false }, { unconfirmed: !error.response || error.response.status >= 500 || error.response.status === 408 }).catch(() => {});
    // Provider responses and Axios messages may contain the full recipient URL.
    console.warn("WATI booking confirmation failed.", {
      status: error?.response?.status,
      code: error?.code,
    });

    return {
      success: false,
      error: "Booking confirmation request failed; check WATI status before retrying.",
    };
  }
};
