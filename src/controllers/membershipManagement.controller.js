import asyncHandler from "../utils/asyncHandler.js";
import {
  exportMemberships,
  getMembershipDetail,
  listMemberships,
  lookupMembershipCustomer,
  membershipSummary,
  parseMembershipFilters,
  revokeMembership,
  sellMembership,
  serializeMembership,
} from "../services/membershipManagement.service.js";

// GET /api/v1/memberships/summary
export const getMembershipSummary = asyncHandler(async (_req, res) => {
  res.json({ success: true, data: await membershipSummary() });
});

// GET /api/v1/memberships?q=&status=&plan=&source=&dateField=&from=&to=&sort=&page=&limit=
export const listMembershipRecords = asyncHandler(async (req, res) => {
  const filters = parseMembershipFilters(req.query);
  const { rows, pagination } = await listMemberships(filters);
  res.json({ success: true, data: rows, pagination });
});

// GET /api/v1/memberships/export (same filters, every matching row)
export const exportMembershipRecords = asyncHandler(async (req, res) => {
  const filters = parseMembershipFilters(req.query, { paginate: false });
  const rows = await exportMemberships(filters);
  res.json({ success: true, data: rows, total: rows.length });
});

// GET /api/v1/memberships/:id
export const getMembershipRecord = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await getMembershipDetail(req.params.id) });
});

// POST /api/v1/memberships/customer-lookup  { mobileNumber }
// POST keeps the mobile number out of URL logs, like /check.
export const lookupMembershipSaleCustomer = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await lookupMembershipCustomer(req.body?.mobileNumber) });
});

// POST /api/v1/memberships  { mobileNumber, plan, amount, paymentMethod, upiLastFour?, transactionId? }
export const createMembershipSale = asyncHandler(async (req, res) => {
  const { membership, renewed } = await sellMembership(req.body, req.user);
  res.status(renewed ? 200 : 201).json({
    success: true,
    renewed,
    message: renewed ? "Membership renewed." : "Membership created.",
    data: serializeMembership(membership),
  });
});

// POST /api/v1/memberships/:id/revoke  { reason }
export const revokeMembershipRecord = asyncHandler(async (req, res) => {
  const membership = await revokeMembership(req.params.id, req.body, req.user);
  res.json({ success: true, message: "Membership revoked.", data: serializeMembership(membership) });
});
