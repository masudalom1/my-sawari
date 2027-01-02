import asyncHandler from "../utils/asyncHandler.js";
import ApiError from "../utils/ApiError.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { resolveRequestPermissions } from "../services/permissionResolver.js";
import { parseBookingCustomerSearch, searchBookingCustomers, bookingCustomerDetails } from "../services/bookingCustomerLookup.service.js";

async function readCustomer(read) {
  try { return await read(); }
  catch (error) {
    if (error instanceof ApiError) throw error;
    // Driver errors can contain stored identity values or query contents.
    throw new ApiError(503, "Customer lookup is temporarily unavailable. Enter the details manually or retry.");
  }
}

export const searchBookingCustomer = asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const digits = parseBookingCustomerSearch(req.query);
  const access = await resolveRequestPermissions(req);
  const customers = await readCustomer(() => searchBookingCustomers(req.user, digits, {
    includeSharedCustomers: access.effectivePermissions[PERMISSIONS.appUsers.view] === true,
  }));
  res.json({ success: true, customers });
});
export const getBookingCustomer = asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (Object.keys(req.query).length) throw new ApiError(400, "Unsupported customer detail parameter.");
  const access = await resolveRequestPermissions(req);
  const customer = await readCustomer(() => bookingCustomerDetails(req.user, req.params.source, req.params.id, {
    includeIdentity: access.effectivePermissions[PERMISSIONS.bookings.view] === true,
    includeSharedCustomers: access.effectivePermissions[PERMISSIONS.appUsers.view] === true,
  }));
  res.json({ success: true, customer });
});
