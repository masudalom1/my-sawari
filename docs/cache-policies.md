# Private cache and invalidation contracts

Phase 6, 9 December 2026. No public authenticated API cache or Redis dependency.

`src/realtime/responseCache.js` reuses data only while Mongo change streams are
healthy. A disconnected stream disables reuse and clears versions. The memory
store is bounded to 200 entries / 25 MiB per entry / 64 MiB combined serialized
payloads (not process RSS). Node's serializer measures non-JSON values such as
ledger Maps. Failed responses and oversized values are not retained.

HTTP middleware runs after verified authentication and permission checks. Default
keys include user, company, business, role and original URL. Requests without a
verified user ID bypass caching. All dashboard responses use `private, no-store`;
this does not prevent the server's private process-memory reuse.

| Read | Maximum age | Dependencies |
|---|---:|---|
| Dashboard vehicle import | 15s | vehicles, permissions |
| Maintenance timeline | 30s | maintenances, vehicles, permissions |
| Other time-dependent dashboard reads | existing 30s | conservative global invalidation |
| Historical imports/ranges and booking payment report | existing 5min safety expiry | conservative global invalidation |
| Authoritative availability, wallet and financial mutation endpoints | uncached | original validation/transactions |

`cacheResponse({maxAgeMs, cacheKey?, topics?})` and
`cachedValue(key, compute, {maxAgeMs, topics?})` accept explicit dependencies.
Omitting `topics` preserves conservative any-change invalidation. Topic versions
partition in-flight reads: after invalidation, new readers cannot join an old
snapshot. Old completions cannot store over a new version. Callers must still
verify query/resource and tenant scope; caching never grants authorization.

The existing `markChanged` and Mongo change stream remain the invalidation source.
Successful request-tracked expense writes notify authenticated rooms; external
expense/category/wallet/transaction changes publish a data-free expense topic.
No reliable direct company field exists on these models; do not infer historical
ownership from current User membership or put financial data in socket payloads.

The real-time supervisor is idempotent per process. Shutdown cancels queued events
and retries and waits for stream/account checks before database teardown. No new
workers or fire-and-forget financial writes are part of this cache contract.

For frontend freshness policies, tests and limitations, see the
[Phase 6 report](../../dashboard-my-sawari/docs/performance-optimization/12-phase6-cache-realtime-2026-12-09.md).
