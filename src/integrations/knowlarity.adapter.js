import ApiError from "../utils/ApiError.js";
import { normalizeLeadPhone } from "../../shared/leadValidation.mjs";
import { parseLeadDate } from "../services/leadManagement.service.js";
import { objectPayload, providerEventId, ignoredEvent } from "./payload.js";
import { normalizedEvent } from "./normalized-event.js";

// SuperReceptionist CDR contract: developer.knowlarity.com/how-do-i-get-started
// Both accounts use this adapter only when their configured callback emits CDR.
export function knowlarityLeads(payload, config) {
  const body = objectPayload(payload);
  if (body.type !== "CDR") {
    if (["ORIGINATE", "AGENT_CALL", "AGENT_ANSWER", "CUSTOMER_CALL", "CUSTOMER_ANSWER", "BRIDGE", "HANGUP"].includes(body.event_type)) return ignoredEvent("not_cdr");
    throw new ApiError(400, "The configured Knowlarity callback must supply the documented CDR payload.");
  }
  if (body.Call_Type === "Outgoing") return ignoredEvent("outgoing_call");
  if (body.Call_Type !== "Incoming") throw new ApiError(400, "Invalid call direction.");
  // Only history sync may read every number on the account; callbacks always match one.
  if (!config.anyNumber && normalizeLeadPhone(body.dispnumber) !== config.number) throw new ApiError(403, "Provider account mismatch.");
  const phoneNumber = normalizeLeadPhone(body.caller_id);
  if (!phoneNumber) return ignoredEvent("phone_unavailable");
  let timestamp = typeof body.start_time === "string" ? body.start_time.trim().replace(" ", "T") : "";
  // The documented CDR supplies an offset in start_time and/or timezone_offset.
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/.test(timestamp)) {
    if (typeof body.timezone_offset !== "string" || !/^[+-]\d{2}:?\d{2}$/.test(body.timezone_offset)) throw new ApiError(400, "Provider timezone offset is required.");
    timestamp += body.timezone_offset;
  }
  timestamp = timestamp.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const eventTime = parseLeadDate(timestamp, "provider event time")?.toISOString();
  if (!eventTime) throw new ApiError(400, "Provider event time is required.");
  const duration = typeof body.call_duration === "number" || typeof body.call_duration === "string" && /^\d+(?:\.\d+)?$/.test(body.call_duration)
    ? Number(body.call_duration) : null;
  // An unanswered call can still be typed "Phone" with a ring/IVR duration. Its
  // outcome then replaces the agent's number: "Call Missed", "User Disconnected".
  const agent = typeof body.agent_number === "string" ? body.agent_number.trim() : "";
  const outcome = /[a-z]/i.test(agent) ? agent : null;
  const missedCall = ["Agent Missed", "Missed Call"].includes(body.business_call_type) || /^(?:call missed|missed call)$/i.test(outcome || "") ? true
    : outcome ? null
    : ["Phone", "Conference"].includes(body.business_call_type) && duration > 0 ? false : null;
  return { events: [normalizedEvent(config, { externalEventId: providerEventId(body.uuid), phoneNumber,
    eventType: "incoming_call", eventTimestamp: eventTime, isMissedCall: missedCall,
    callStatus: outcome ? outcome.slice(0, 100) : typeof body.business_call_type === "string" ? body.business_call_type.slice(0, 100) : null,
    callDuration: Number.isFinite(duration) && duration >= 0 ? duration : null,
    contactMade: missedCall === false && duration > 0 })], ignored: {} };
}
