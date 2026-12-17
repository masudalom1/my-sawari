export const ADVANCE_STATUSES = Object.freeze(["requested", "approved", "disbursed", "partially_recovered", "fully_recovered", "rejected", "cancelled"]);
export function advanceStatus(advance, facts) {
  if (["rejected", "cancelled"].includes(advance.approvalStatus)) return advance.approvalStatus;
  if (advance.approvalStatus !== "approved") return "requested";
  if (!facts.disbursedAmountPaise) return "approved";
  if (!facts.remainingAmountPaise) return "fully_recovered";
  return facts.recoveredAmountPaise ? "partially_recovered" : "disbursed";
}
export function applicableAdvanceRecovery(advance, facts, period) {
  if (advance.contractVersion !== 2 || advance.approvalStatus !== "approved" || advance.recoveryType === "direct_only" || !advance.recoveryConsent?.confirmed || !advance.recoveryConsent.reference || !facts.disbursedOn || facts.disbursedOn.slice(0, 7) > period || advance.recoveryStartPeriod > period) return 0;
  const available = Math.max(0, facts.remainingAmountPaise - facts.reservedAmountPaise);
  if (advance.recoveryType === "one_time") return available;
  return Math.min(available, Math.max(0, advance.scheduledRecoveryPaise - (facts.periodRecoveryPaise || 0)));
}
// Pure allocation only: posted payroll recoveries and immutable payments remain
// the authoritative facts. A preview/draft does not reduce the advance balance.
export function planAdvanceRecoveries({ advances, period, availableNetPaise, configuration, maximumRecoveryPaise = Number.MAX_SAFE_INTEGER }) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period || "") || !Number.isSafeInteger(availableNetPaise) || availableNetPaise < 0) throw new Error("Invalid recovery period or available salary");
  const policy = configuration?.advanceRecovery;
  if (configuration?.policyVersion !== 2 || policy?.consentRequired !== true || policy?.insufficientPay !== "carry_forward" || !Number.isInteger(policy.maxNetPayBps) || policy.maxNetPayBps < 0 || policy.maxNetPayBps > 10000 || !["oldest_disbursement", "explicit_approved_priority"].includes(configuration.advanceRecoveryPriority)) return { ready: false, blockers: ["Approve the company's recovery cap, consent, priority and carry-forward policy first."], lines: [], totalRecoveryPaise: 0 };
  let capacity = Number(BigInt(availableNetPaise) * BigInt(policy.maxNetPayBps) / 10000n);
  if (!Number.isSafeInteger(maximumRecoveryPaise) || maximumRecoveryPaise < 0) throw new Error("Invalid combined recovery capacity");
  capacity = Math.min(capacity, maximumRecoveryPaise);
  const capPaise = capacity, lines = [];
  const ordered = [...advances].sort((a, b) => (configuration.advanceRecoveryPriority === "explicit_approved_priority" ? (a.recoveryPriority || 0) - (b.recoveryPriority || 0) : 0) || String(a.facts.disbursedOn || "9999").localeCompare(String(b.facts.disbursedOn || "9999")) || String(a._id).localeCompare(String(b._id)));
  for (const advance of ordered) {
    const due = applicableAdvanceRecovery(advance, advance.facts, period), amountPaise = Math.min(capacity, due);
    if (amountPaise > 0) { lines.push({ advanceId: String(advance._id), amountPaise }); capacity -= amountPaise; }
  }
  return { ready: true, period, availableNetPaise, capPaise, lines, totalRecoveryPaise: capPaise - capacity, blockers: [] };
}
