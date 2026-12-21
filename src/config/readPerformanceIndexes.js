// Explicit deployment manifest. Never called at startup; autoIndex remains off.
// Entries are measured in database-query-performance and owner backend tests.
export const READ_PERFORMANCE_INDEXES = Object.freeze([
  { collection: "apiactivitylogs", name: "read_activity_created_id", key: { createdAt: -1, _id: -1 } },
  { collection: "customers", name: "read_customer_mobile", key: { mobileNumber: 1 } },
  { collection: "customers", name: "read_customer_created_id", key: { createdAt: -1, _id: -1 } },
  { collection: "users", name: "read_user_business", key: { businessName: 1 } },
  { collection: "rbacauditlogs", name: "read_audit_user_history", key: { targetType: 1, targetUser: 1 } },
  { collection: "expenses", name: "read_owner_expense_record", key: { recordType: 1, "ownerExpense.ownerRecordId": 1, expenseAt: -1, _id: -1 } },
  { collection: "expenses", name: "read_owner_expense_vehicle", key: { recordType: 1, "vehicle.id": 1, expenseAt: -1, _id: -1 } },
]);

// Existing equivalent indexes (including differently named ones) need no build.
// Unique/partial/sparse/collated indexes are not assumed to serve every query.
export function supportsReadIndex(existing, candidate) {
  if (existing.hidden || existing.sparse || existing.partialFilterExpression || existing.collation) return false;
  const entries = Object.entries(existing.key), wanted = Object.entries(candidate.key);
  if (entries.length < wanted.length || !wanted.every(([key], i) => entries[i]?.[0] === key)) return false;
  // A complete reverse traversal supports the same sort; avoid a redundant
  // build when the existing index uses the opposite direction throughout.
  return [1, -1].some(sign => wanted.every(([, direction], i) => entries[i][1] === direction * sign));
}

export function planReadIndexes(inventory) {
  return READ_PERFORMANCE_INDEXES.map(candidate => {
    const current = inventory[candidate.collection] || [];
    const equivalent = current.find(index => supportsReadIndex(index, candidate));
    const conflict = !equivalent && current.some(index => index.name === candidate.name);
    return { ...candidate, action: equivalent ? "covered" : conflict ? "name_conflict" : "create", ...(equivalent ? { coveredBy: equivalent.name } : {}) };
  });
}
