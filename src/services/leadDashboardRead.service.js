// Keep query predicates (rather than expression comparisons) so legacy null,
// missing and array values have exactly the same semantics as countDocuments.
export function leadDashboardPipeline(now = new Date()) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  const dayAfterTomorrow = new Date(today);
  dayAfterTomorrow.setDate(today.getDate() + 2);
  const filters = {
    totalLeads: {},
    newLeads: { status: "Enquiry" },
    todayFollowups: { nextFollowupDate: { $gte: today, $lt: tomorrow } },
    tomorrowFollowups: { nextFollowupDate: { $gte: tomorrow, $lt: dayAfterTomorrow } },
    missedFollowups: { nextFollowupDate: { $lt: today }, status: { $nin: ["Booking confirmed", "Deal lost"] } },
    quotationSent: { quotationSent: true },
    bookingConfirmed: { status: "Booking confirmed" },
    dealLost: { status: "Deal lost" },
    highPriority: { priority: "high" },
    whatsappSent: { whatsappSent: true },
  };
  return [
    // Preserve the existing authorized endpoint's fleet-wide scope and server
    // timezone. Never add a company predicate merely to fit an index.
    { $match: { isDeleted: false } },
    { $facet: Object.fromEntries(Object.entries(filters).map(([name, filter]) => [name,
      [...(Object.keys(filter).length ? [{ $match: filter }] : []), { $count: "count" }],
    ])) },
  ];
}

export async function readLeadDashboardStats(Lead, { now, signal } = {}) {
  signal?.throwIfAborted();
  const pipeline = leadDashboardPipeline(now);
  const [counts] = await Lead.aggregate(pipeline).option({ maxTimeMS: 30000, ...(signal && { signal }) });
  return Object.fromEntries(Object.keys(pipeline[1].$facet).map(name => [name, counts?.[name]?.[0]?.count ?? 0]));
}
