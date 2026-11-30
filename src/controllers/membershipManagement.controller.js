import asyncHandler from "../utils/asyncHandler.js";
import { membershipReadScope } from "../services/membershipAccess.js";
import {
  exportMemberships,
  getMembershipDetail,
  getMembershipBookings,
  listMemberships,
  lookupMembershipCustomer,
  membershipSummary,
  parseMembershipFilters,
  parseMembershipDetailQuery,
  parseMembershipBookingsQuery,
  selectMembershipFields,
  validateMembershipQuery,
  revokeMembership,
  sellMembership,
  serializeMembership,
} from "../services/membershipManagement.service.js";

// GET /api/v1/memberships/summary
export const getMembershipSummary = asyncHandler(async (req, res) => {
  // Global means every record authorized by the existing Memberships View
  // policy. Table filters and pagination cannot silently change these totals.
  validateMembershipQuery(req.query);
  res.json({ success: true, data: await membershipSummary(), meta: { scope: "global" } });
});

// GET /api/v1/memberships?q=&status=&plan=&source=&paymentStatus=&paymentMethod=&dateField=&from=&to=&sort=&page=&limit=
export const listMembershipRecords = asyncHandler(async (req, res) => {
  const filters = parseMembershipFilters(req.query);
  const { rows, pagination } = await listMemberships(filters, new Date(), membershipReadScope(req.user));
  res.json({ success: true, data: rows.map((row) => selectMembershipFields(row, filters.fields)), pagination, meta: { scope: "filtered" } });
});

// GET /api/v1/memberships/export (same filters, every matching row)
export const exportMembershipRecords = asyncHandler(async (req, res) => {
  const filters = parseMembershipFilters(req.query, { paginate: false });
  const rows = await exportMemberships(filters, new Date(), membershipReadScope(req.user));
  res.json({ success: true, data: rows.map((row) => selectMembershipFields(row, filters.fields)), total: rows.length, meta: { scope: "filtered" } });
});

// GET /api/v1/memberships/:id
export const getMembershipRecord = asyncHandler(async (req, res) => {
  const fields = parseMembershipDetailQuery(req.query);
  res.json({ success: true, data: selectMembershipFields(await getMembershipDetail(req.params.id, new Date(), membershipReadScope(req.user)), fields), meta: { scope: "record" } });
});

// GET /api/v1/memberships/:id/bookings
export const getMembershipBookingRecords = asyncHandler(async (req, res) => {
  const pagination = parseMembershipBookingsQuery(req.query);
  res.json({ success: true, data: await getMembershipBookings(req.params.id, pagination) });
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
