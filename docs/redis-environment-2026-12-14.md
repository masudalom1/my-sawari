# Phase 2: Redis environment initialization

Verified December 14, 2026 with local Node 24.22.1, dotenv 17.4.2, nodemon 3.1.14,
and redis 6.4.0. No credentials or private connection URLs are included here.
This phase changed no environment file, timeout, deployment setting or dependency.

## Finding

**The standalone `--env-file=.env` launch and the application's dotenv preload
resolve the same current local Redis configuration.** Their different loading
mechanisms did not cause the confirmed connection-timeout fallback from Phase 1.

`src/server.js` already has `import "dotenv/config"` as its first import. Its
dependency executes before the application and other service dependencies.
`src/config/redis.js` reads `process.env` when `redisConfig()` is called, not at
module import. `redisReadCache.js` creates its singleton only when requested;
`redis.service.js` receives configuration explicitly. Registering response-cache
invalidation listeners does not itself read a premature Redis configuration.

There was a separate direct-import issue in `src/app.js`: its body called
`dotenv.config()` after statically imported services had already executed. A
fixture reproduced missing import-time Cloudinary configuration while Redis's
lazy configuration correctly resolved later. This does not explain the original
`npm run dev` warning because `server.js` already preloaded dotenv correctly.

`app.js` now also begins with `import "dotenv/config"`; its later `dotenv.config()`
call and default dotenv import were removed. The preload is shared and evaluated
once under the normal server entry point. Direct app imports now initialize
service configuration first, and a selected `DOTENV_CONFIG_PATH` no longer risks
being followed by an unintended second load of the default `.env` file.

## Actual local checks

Two isolated Node children compared native `--env-file=.env` with the same dotenv
preload used by the server. They instantiated the installed Redis client to
inspect TLS options without calling `connect()` or loading the Express server.
Only safe flags, numeric settings and equality results were printed.

| Check | Result for both loaders |
| --- | --- |
| `REDIS_ENABLED` | Enabled |
| `REDIS_URL` | Present, valid, and identical to the privately parsed file value |
| TLS / port | TLS enabled / 6379 |
| Certificate validation | Not disabled in client configuration or Node environment |
| `REDIS_CONNECT_TIMEOUT_MS` | 1500ms |
| `REDIS_COMMAND_TIMEOUT_MS` | 200ms |
| Reconnect bounds | 5000–60000ms |
| Source concurrency / queue / queue deadline | 8 / 64 / 2000ms |
| `NODE_ENV` | Development |
| Duplicate Redis declarations | None |
| Inherited Redis or loader overrides | None in the inspected shell |
| Custom dotenv path / override mode | Not configured locally |
| Separate Redis TLS flag | Not configured or required; the URL selects TLS |
| Git handling | Backend `.env` is ignored |

The resolved nodemon configuration, including its normal global/local resolution,
was inspected through its configuration API without starting the server. It uses
Node, `src/server.js`, and the backend working directory, with no Redis or dotenv
environment overrides and no mandatory `--env-file` flag. Its narrow watch list
does not watch `.env`; restarting is necessary after environment-file changes.

## Launch and production differences

| Concern | Standalone `node --env-file=.env …` | `npm run dev` / `npm start` |
| --- | --- | --- |
| Loader | Node reads the file before application modules | `server.js` first-import dotenv preload |
| Working directory | File path is relative to the command's current directory | npm package script runs from the backend; resolved nodemon configuration confirms that directory |
| Precedence | Existing process variables win over file values | Existing process variables win with the current non-overriding dotenv configuration |
| Missing `.env` | A mandatory `--env-file=.env` fails | Dotenv permits host-injected configuration without a file; startup validation still enforces MongoDB/JWT requirements |
| Runtime options | Node can apply options such as `NODE_OPTIONS` while reading the file at process startup | Dotenv loads application variables after Node starts; it cannot retroactively apply Node startup options |
| File changes | A new process must read the updated file | A new process must read the updated file; `.env` is outside the nodemon watch list |

Node documents the native flag's current-directory resolution, environment
precedence, missing-file behavior and startup-option handling in its
[Node 24 CLI guide](https://nodejs.org/download/release/v24.15.0/docs/api/cli.html#--env-filefile).
The [dotenv ESM guidance](https://github.com/motdotla/dotenv#how-do-i-use-dotenv-with-import)
explains why initialization must precede imported modules. Behavior was checked
against the installed packages and fixture processes rather than inferred from
the documentation alone.

Keep `dev: nodemon src/server.js` and `start: node src/server.js`. Adding a mandatory
env-file flag to production startup would unnecessarily require a file on hosts
that inject secrets directly. No script or nodemon change was needed.

For a separately authorized production rollout, configure the backend host with
its existing private Redis URL, `REDIS_ENABLED=true` when enabling Redis,
`REDIS_CONNECT_TIMEOUT_MS=1500`, and `REDIS_COMMAND_TIMEOUT_MS=200`. Keep verified
TLS, `NODE_ENV=production`, and the established namespace/version. Production's
effective namespace includes its environment and database digest, so local and
production settings must retain their intended scope. `DASHBOARD_CACHE=off`
still disables reuse. Do not override production variables from a committed
development file. The existing `.env.example` intentionally defaults Redis off.

Actual Render environment values and the Node version of a running deployment
were not accessed or changed. A host-level old 300ms value overrides the fixed
source default and must be corrected by an operator. Production parity is tested
with injected fixtures, not claimed as a read of the hosting account.

## Validation and reversal

From the backend directory:

```powershell
node --test --test-isolation=none --test-concurrency=1 tests/redis-environment.test.mjs tests/startup.test.mjs tests/redis-service.test.mjs
```

**26 passed, zero failed, zero skipped.** The seven new environment tests cover
native/dotenv parity, host precedence, production without a file, lazy Redis
configuration, direct imports, cache-disable enforcement and custom-file
selection without a second default-file load. The direct-import test failed
before the source fix and passed afterward. Existing startup and transport tests
verify fail-closed missing configuration, database readiness and bounded fallback.

These tests use temporary fixture files and child environments without inherited
secrets. The existing readiness test uses an intentionally unavailable loopback
database address; no application database or external Redis endpoint is accessed.
Temporary-directory deletion is constrained to each test's own created directory.
There was no need to repeat Phase 1's real Upstash writes for this loader change.

Only `src/app.js` and the new environment tests change runtime/test behavior in
this phase. To reverse the source change, restore the previous dotenv import/body
call in `app.js`; `server.js` must retain its first-import preload. This reversal
would restore the demonstrated direct-import ordering issue. No credential,
cache namespace, database or infrastructure rollback is needed.

See [Phase 1 connection root cause and live evidence](upstash-connection-fix-2026-12-14.md).
