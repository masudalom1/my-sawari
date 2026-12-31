// Fleet enquiries use the existing connection and an explicitly named collection.
export const VERCEL_LEADS_COLLECTION = "vercelLeads";
export const VERCEL_LEAD_INDEXES = [
  { key: { leadId: 1 }, name: "leadId_1", unique: true,
    partialFilterExpression: { leadId: { $type: "string" } } },
  { key: { company: 1, source: 1, externalLeadId: 1 }, name: "unique_external_lead", unique: true,
    partialFilterExpression: { externalLeadId: { $type: "string" } } },
  { key: { company: 1, isDeleted: 1, createdAt: -1, _id: -1 }, name: "lead_management_list" },
  { key: { company: 1, isDeleted: 1, lastIncomingContactAt: -1, createdAt: -1, _id: -1 }, name: "lead_latest_contact" },
  // Holds everything the summary cards, counts and calculated orders look at, so
  // they never open the lead documents, which carry each lead's whole history.
  { key: { company: 1, isDeleted: 1, createdAt: -1, _id: -1, status: 1, nextFollowupDate: 1, missedCall: 1, missedCalls: 1, leadOwner: 1, priority: 1, source: 1, leadDate: 1, leadTime: 1 },
    name: "lead_overview" },
  { key: { company: 1, mobileNumber: 1 }, name: "company_1_mobileNumber_1" },
  { key: { company: 1, source: 1 }, name: "company_1_source_1" },
  { key: { company: 1, status: 1 }, name: "company_1_status_1" },
  { key: { company: 1, leadOwner: 1 }, name: "company_1_leadOwner_1" },
  { key: { company: 1, priority: 1 }, name: "company_1_priority_1" },
  { key: { company: 1, newLeadAt: -1 }, name: "company_1_newLeadAt_-1" },
  { key: { company: 1, nextFollowupDate: 1 }, name: "company_1_nextFollowupDate_1" },
];
