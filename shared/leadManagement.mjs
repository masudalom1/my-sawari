// Shared lead choices. Keep the API and dashboard catalogs in sync.
export const LEAD_SALES_ROLE = "SALES_EXECUTIVE";
export const LEAD_MANAGER_ROLES = Object.freeze(["SUPER_ADMIN", "ADMIN", "BRANCH_MANAGER", "SALES_MANAGER", "FLEET_MANAGER"]);
export const LEAD_QUICK_VIEWS = Object.freeze([
  ["all", "All Leads"], ["new", "New Leads"], ["today", "Today's Leads"], ["mine", "My Leads"], ["unassigned", "Unassigned Leads"],
  ["due", "Follow-ups Today"], ["overdue", "Overdue Follow-ups"], ["missed", "Missed Calls"],
  ["booked", "Booking Confirmed"], ["lost", "Deal Lost"],
]);
export const LEAD_VIEWS = Object.freeze([...LEAD_QUICK_VIEWS, ["pending", "Pending Follow-ups"], ["call_again", "Call Again"]]);
export const LEAD_SOURCE_OPTIONS = Object.freeze([
  ["knowlarity", "Knowlarity"], ["whatsapp_business", "WhatsApp Business"],
  ["wati", "Wati"], ["knowlarity_new", "Knowlarity (New)"], ["manual", "Manual"],
]);
export const LEAD_SOURCES = Object.freeze(LEAD_SOURCE_OPTIONS.map(([value]) => value));
export const LEGACY_LEAD_SOURCES = Object.freeze([
  "website", "whatsapp", "call", "facebook", "instagram", "google", "reference", "customer_app", "other",
]);
export const LEAD_SOURCE_LABELS = Object.freeze(Object.fromEntries([
  ...LEGACY_LEAD_SOURCES.map(value => [value, value.replaceAll("_", " ")]), ...LEAD_SOURCE_OPTIONS,
]));
// Stored status IDs stay stable; customer-facing labels match the Sheet.
export const LEAD_STATUS_OPTIONS = Object.freeze([
  ["Booked from other agency", "Booked from other Agency"],
  ["Booking confirmed", "Booking Confirmed"], ["Date not fixed yet", "Date not fixed yet"],
  ["Deal lost", "Deal Lost"], ["Decision pending with customer", "Decision Pending with Customer"],
  ["DNP", "DNP"], ["Enquiry", "Enquiry"], ["Incomplete information", "Incomplete Information"],
  ["Information completed", "Information Complete"], ["Need B2B arrangement", "Need B2B arrangement"],
  ["Negotiation", "Negotiation"], ["Not interested", "Not Interested"], ["Plan changed", "Plan Changed"],
  ["Quotation sent", "Quotation Sent"], ["Disqualified", "Disqualified"],
  ["Vehicle not available", "Vehicle Not Available"], ["Customer did not respond", "Customer did not respond"],
]);
export const LEAD_STATUSES = Object.freeze(LEAD_STATUS_OPTIONS.map(([value]) => value));
export const LEAD_STATUS_LABELS = Object.freeze(Object.fromEntries(LEAD_STATUS_OPTIONS));
export const CLOSED_LEAD_STATUSES = Object.freeze([
  "Booking confirmed", "Not interested", "Disqualified", "Deal lost", "Booked from other agency", "Plan changed",
]);
export const LEAD_PRIORITY_OPTIONS = Object.freeze([["high", "High"], ["medium", "Medium"], ["low", "Low"]]);
export const LEAD_PRIORITIES = Object.freeze(LEAD_PRIORITY_OPTIONS.map(([value]) => value));
export const LEAD_RESIDENT_OPTIONS = Object.freeze(["Local", "Outsider"]);
export const LEAD_WHATSAPP_OPTIONS = Object.freeze(["No", "Wati", "Yes"]);
export const LEAD_NEXT_ACTIONS = Object.freeze([
  "Aggressive follow-up", "Booked - Operations handover", "Lead Lost - Remarketing later",
  "Monitor for reply", "Negotiation - Close strategically", "Send Quotation", "Waiting - Scheduled follow-up",
]);
export const LEAD_OBJECTIONS = Object.freeze([
  "Family discussion", "Flexible", "Price", "Trust", "Unsure Trip", "Vehicle mismatch",
]);
export const LEAD_NOT_CLOSING_REASONS = Object.freeze([
  "Price too high", "Vehicle not available", "Customer Chose another rental agency",
  "Customer cancel the trip", "Customer stopped responding", "Vehicle type/model not suitable",
  "Customer found better offer elsewhere", "Booking date/time changed", "Customer postponed the booking",
]);
export const LEAD_LOSS_REASONS = Object.freeze([
  "Car not available", "Doubtful customer", "No response from customer", "Plan changed",
  "Price high", "Time flexibility", "We didn't follow up",
]);
export const LEAD_FIELD_ALIASES = Object.freeze({
  date: "leadDate", time: "leadTime", name: "customerName", phoneNumber: "mobileNumber",
  vehicleRequired: "vehicleName", days: "totalDays", needToCallAgain: "needsCallAgain",
  closingStrategy: "strategyForClosing", objection: "objections", nextFollowUpDate: "nextFollowupDate",
  reasonForNotClosing: "reasonNotClosedToday", effortsMadeToday: "effortsToday",
  whatsappMessageToBeSent: "whatsappMessage",
});
