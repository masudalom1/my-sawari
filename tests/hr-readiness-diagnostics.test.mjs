import { test } from "node:test";
import assert from "node:assert/strict";
import { hrConstraintReadiness } from "../src/services/hrConstraints.service.js";
import { HR_ALL_INDEXES } from "../src/config/hrIndexes.js";

test("readiness uses definitions rather than index names and diagnostics omit live predicates", async () => {
  const connection = { db: { collection(name) { return { indexes: async () => HR_ALL_INDEXES.filter(row => row.collection === name)
    .map(({ collection, ...row }) => ({ ...row, name: `alternate_${row.name}` })) }; } } };
  assert.deepEqual(await hrConstraintReadiness(connection), { ready: true, missing: [] });
  const report = await hrConstraintReadiness(connection, HR_ALL_INDEXES, { diagnostics: true });
  assert.equal(report.ready, true); assert.equal(report.expected.length, HR_ALL_INDEXES.length);
  assert.equal(report.actual.employees.some(row => row.partial), true);
  assert.equal(report.actual.employees.some(row => Object.hasOwn(row, "partialFilterExpression")), false);
});

test("missing and forbidden index inspection stay closed without logging driver secrets", async () => {
  const missing = await hrConstraintReadiness({ db: { collection() { return { indexes: async () => { throw { code: 26 }; } }; } } }, HR_ALL_INDEXES);
  assert.equal(missing.ready, false); assert.equal(missing.missing.length, HR_ALL_INDEXES.length);
  for (const [code, expected] of [[13, "index_inspection_forbidden"], [50, "index_inspection_timeout"], [8000, "index_inspection_unavailable"]]) {
    const failed = await hrConstraintReadiness({ db: { collection() { return { indexes: async () => { throw { code, message: "private-uri-private-person" }; } }; } } }, HR_ALL_INDEXES, { diagnostics: true });
    assert.equal(failed.ready, false); assert.equal(failed.verificationFailure, expected);
    assert.doesNotMatch(JSON.stringify(failed), /private-uri|private-person/);
  }
});
