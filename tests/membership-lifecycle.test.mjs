import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestApp } from "./helpers/harness.mjs";
import {
  membershipEligibilityStatus,
  membershipExpiringSoonDays,
  membershipLifecycle,
  membershipLifecycleStatus,
  membershipStatusExpression,
} from "../src/services/membershipLifecycle.js";

const NOW = new Date("2030-01-10T06:00:00.000Z");
const DAY = 86_400_000;
const at = (offset) => new Date(NOW.getTime() + offset);
const paid = { payment: { status: "completed" }, activatedAt: at(-DAY), expiresAt: at(31 * DAY) };
let ctx, Membership, service;
const originalWindow = process.env.MEMBERSHIP_EXPIRING_SOON_DAYS;

before(async () => {
  ctx = await startTestApp();
  ({ default: Membership } = await import("../src/models/membership.model.js"));
  service = await import("../src/services/membershipManagement.service.js");
  delete process.env.MEMBERSHIP_EXPIRING_SOON_DAYS;
});
after(async () => {
  if (originalWindow === undefined) delete process.env.MEMBERSHIP_EXPIRING_SOON_DAYS;
  else process.env.MEMBERSHIP_EXPIRING_SOON_DAYS = originalWindow;
  await ctx?.stop();
});

test("central lifecycle preserves payment, date, boundary and existing revocation rules", () => {
  assert.equal(membershipLifecycleStatus(null, NOW), "none");
  assert.equal(membershipEligibilityStatus(null, NOW), "none");
  assert.equal(membershipLifecycleStatus(paid, NOW), "active");
  assert.equal(membershipLifecycleStatus({ ...paid, activatedAt: NOW }, NOW), "active");
  assert.equal(membershipLifecycleStatus({ ...paid, expiresAt: NOW }, NOW), "expired");
  assert.equal(membershipLifecycleStatus({ ...paid, activatedAt: at(1) }, NOW), "scheduled");
  assert.equal(membershipEligibilityStatus({ ...paid, activatedAt: at(1) }, NOW), "inactive");
  for (const status of [undefined, null, "pending", "failed", "Completed"]) {
    const record = { ...paid, payment: { status } };
    assert.equal(membershipLifecycleStatus(record, NOW), "inactive");
    assert.equal(membershipEligibilityStatus(record, NOW), "inactive");
    assert.equal(membershipLifecycle(record, NOW).expiringSoon, false);
  }
  for (const field of ["activatedAt", "expiresAt"]) {
    for (const value of [undefined, null, "2030-01-11", new Date("invalid")]) {
      assert.equal(membershipLifecycleStatus({ ...paid, [field]: value }, NOW), "inactive");
    }
  }
  const revoked = { ...paid, expiresAt: at(-1), revokedAt: at(-1) };
  assert.equal(membershipLifecycleStatus(revoked, NOW), "revoked");
  assert.equal(membershipEligibilityStatus(revoked, NOW), "expired");
  assert.equal(membershipLifecycleStatus({ ...paid, revokedAt: at(-DAY) }, NOW), "active");
  assert.equal(membershipLifecycleStatus({ ...paid, status: "revoked", revoked: true }, NOW), "active");
  // The legacy booking endpoint still fails closed for unpaid ended records.
  assert.equal(membershipEligibilityStatus({ ...paid, expiresAt: at(-1), payment: { status: "pending" } }, NOW), "inactive");
});

test("MongoDB and object evaluation agree for combinations of dates, payments and audit metadata", async () => {
  const documents = [];
  for (const status of ["completed", "pending", "failed", null]) {
    for (const activatedAt of [at(-DAY), NOW, at(1), null, "2030-01-09"]) {
      for (const expiresAt of [at(-1), NOW, at(1), at(30 * DAY), null, "2030-02-01"]) {
        for (const revokedAt of [null, at(-1)]) {
          documents.push({ payment: { status }, activatedAt, expiresAt, revokedAt });
        }
      }
    }
  }
  await Membership.collection.insertMany(documents);
  const stored = await Membership.aggregate([{ $addFields: { _status: membershipStatusExpression(NOW) } }]);
  assert.equal(stored.length, documents.length);
  for (const doc of stored) {
    assert.equal(doc._status, membershipLifecycleStatus(doc, NOW), String(doc._id));
    assert.equal(service.serializeMembership(doc, NOW).status, doc._status);
    assert.equal(doc._status === "active", membershipEligibilityStatus(doc, NOW) === "active");
  }
  await Membership.deleteMany({});
});

test("expiring soon is an inclusive configurable subset of active across list, detail and summary", async () => {
  const documents = [
    { ...paid, membershipId: "WITHIN", expiresAt: at(7 * DAY) },
    { ...paid, membershipId: "BOUNDARY", expiresAt: at(30 * DAY) },
    { ...paid, membershipId: "OUTSIDE", expiresAt: at(30 * DAY + 1) },
    { ...paid, membershipId: "UPCOMING", activatedAt: at(DAY), expiresAt: at(7 * DAY) },
    { ...paid, membershipId: "PENDING", expiresAt: at(7 * DAY), payment: { status: "pending" } },
    { ...paid, membershipId: "FAILED", expiresAt: at(7 * DAY), payment: { status: "failed" } },
    { ...paid, membershipId: "EXPIRED", expiresAt: NOW },
    { ...paid, membershipId: "REVOKED", expiresAt: at(-1), revokedAt: at(-1) },
  ];
  const inserted = await Membership.collection.insertMany(documents);
  try {
    for (const [window, expected] of [[30, ["BOUNDARY", "WITHIN"]], [7, ["WITHIN"]], [0, []]]) {
      process.env.MEMBERSHIP_EXPIRING_SOON_DAYS = String(window);
      const summary = await service.membershipSummary(NOW);
      const filtered = await service.listMemberships(service.parseMembershipFilters({ status: "expiring" }), NOW);
      assert.equal(summary.expiringSoonDays, window);
      assert.deepEqual(filtered.rows.map(({ membershipId }) => membershipId).sort(), expected);
      assert.equal(summary.totals.expiringSoon, expected.length);
      assert.equal(summary.totals.active, 3);
      assert.equal(summary.totals.all, documents.length);
      const { expiringSoon, all, ...buckets } = summary.totals;
      assert.equal(Object.values(buckets).reduce((sum, count) => sum + count, 0), all);
      assert.ok(expiringSoon <= buckets.active);
      for (const [index, doc] of documents.entries()) {
        const record = service.serializeMembership({ ...doc, _id: inserted.insertedIds[index], _status: "forged" }, NOW);
        assert.equal(record.expiringSoon, expected.includes(doc.membershipId));
        const detail = await service.getMembershipDetail(String(inserted.insertedIds[index]), NOW);
        assert.equal(detail.status, record.status);
        assert.equal(detail.expiringSoon, record.expiringSoon);
        assert.equal(detail.daysLeft, record.daysLeft);
        assert.equal(detail.revocable, record.revocable);
      }
    }
  } finally {
    await Membership.deleteMany({});
    delete process.env.MEMBERSHIP_EXPIRING_SOON_DAYS;
  }
});

test("invalid expiring-soon configuration uses the established default", () => {
  try {
    for (const value of ["", "-1", "7.5", "NaN", "3651", "999999999"]) {
      process.env.MEMBERSHIP_EXPIRING_SOON_DAYS = value;
      assert.equal(membershipExpiringSoonDays(), 30);
    }
  } finally {
    delete process.env.MEMBERSHIP_EXPIRING_SOON_DAYS;
  }
});
