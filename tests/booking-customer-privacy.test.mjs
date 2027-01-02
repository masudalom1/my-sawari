import {test} from "node:test";
import assert from "node:assert/strict";
import {safeRequestLogPath} from "../src/utils/requestLogging.js";

test("customer search logs exclude phone queries and valid or invalid selection identifiers", () => {
  assert.equal(safeRequestLogPath({originalUrl: "/api/v1/bookings/customers/search?mobile=9876543210"}), "/api/v1/bookings/customers/search");
  for (const path of ["/api/v1/bookings/customers/customer/111111111111111111111111", "/api/v1/bookings/customers/booking/123412341234", "/api/v1/bookings/customers/booking/AS01TEST001?token=private-fixture"]) {
    assert.equal(safeRequestLogPath({originalUrl: path}), "/api/v1/bookings/customers/:source/:id");
  }
});
test("customer lookup redaction preserves existing booking and membership logging conventions", () => {
  assert.equal(safeRequestLogPath({originalUrl: "/api/v1/bookings/vehicles"}), "/api/v1/bookings/vehicles");
  assert.equal(safeRequestLogPath({originalUrl: "/api/v1/memberships/check?mobile=9876543210"}), "/api/v1/memberships/check");
});
