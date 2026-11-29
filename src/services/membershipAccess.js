// Membership/Customer documents are shared and have no tenant ownership field.
// User profiles already use businessName isolation; never take it from query
// parameters or substitute creator IDs for an organization boundary.
export function membershipReadScope(user) {
  return { businessName: typeof user?.businessName === "string" && user.businessName.trim() ? user.businessName : null };
}
