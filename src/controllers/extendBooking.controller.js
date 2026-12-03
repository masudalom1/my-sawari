import axios from "axios";
import asyncHandler from "../utils/asyncHandler.js";
import { extensionRequests, extensionRequest, decideExtensionRequest } from "../services/extensionRequest.service.js";
import { markChanged } from "../realtime/changeFeed.js";

export const getAllExtensionRequests = asyncHandler(async (req, res) => res.json(await extensionRequests(req.user, req.query)));
export const getExtensionRequest = asyncHandler(async (req, res) => res.json({ success: true, data: await extensionRequest(req.user, req.params.id) }));

export const updateExtensionStatus = asyncHandler(async (req, res) => {
  const updated = await decideExtensionRequest(req.user, req.params.id, req.body);
  // Post-commit, topic-only invalidation. The Color Sheet is a unified fleet
  // feed and scoped staff records can have different employee owners. Readers
  // re-fetch through their existing API permissions; no record data is emitted.
  markChanged(updated.status === "approved" ? ["bookings", "handovers", "extensions"] : ["extensions"]);
  // Existing customer notification contract. A delivery failure cannot undo
  // an already committed decision, and retrying a decision never resends it.
  if (process.env.CUSTOMER_BACKEND_URL && updated.customerId) {
    const approved = updated.status === "approved";
    axios.post(`${process.env.CUSTOMER_BACKEND_URL}/api/notifications`, {
      target: "specific", customerId: updated.customerId,
      title: `Extension ${approved ? "Approved" : "Rejected"}`,
      body: approved ? "Your booking extension request was approved." : `Your booking extension request was rejected. Reason: ${updated.rejectReason}`,
      payload: { type: "extension_update", bookingId: String(updated.bookingId) },
    }, { timeout: 5000, headers: { "x-admin-key": process.env.CUSTOMER_ADMIN_API_KEY } }).catch(() => console.error("Extension decision customer notification failed."));
  }
  res.json({ success: true, message: `Extension ${updated.status} successfully.`, data: await extensionRequest(req.user, String(updated._id)) });
});
