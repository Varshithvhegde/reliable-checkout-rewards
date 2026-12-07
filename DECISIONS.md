# Engineering decisions

## Invariants

1. A cart transitions OPEN -> CHECKED_OUT once and never back.
2. An order exists only if all inventory decrements and any coupon redemption succeed.
3. Inventory is never negative; each order line has a positive quantity and immutable price/name snapshot.
4. One idempotency key represents one checkout payload and one stable result.
5. A coupon belongs to one milestone, has one code, and can be redeemed by at most one order.
6. Report totals are derived from committed orders and order lines, not mutable catalog values.
7. `gross - discount = net`, and all monetary values are non-negative integer paise.

## Decision: SQLite and serialized write transactions

**Context:** Checkout coordinates multiple writes that must not partially commit. **Options considered:** process-local mutex/in-memory state, optimistic conditional updates, PostgreSQL row locks, SQLite transactions. **Choice:** SQLite WAL with foreign keys, a busy timeout, and `BEGIN IMMEDIATE` for checkout and coupon generation. **Why:** it obtains the write reservation before reading stock/coupon state, avoiding read-then-write races; synchronous better-sqlite3 keeps the transaction boundary explicit. **Consequences:** writes serialize (appropriate for this assignment), and SQLite is a single-writer database. Multiple app instances can share a correctly configured local durable SQLite file only in constrained deployments; production should move to PostgreSQL and use row-level locks/conditional updates plus unique constraints.

## Decision: Idempotency persisted with the order

**Context:** clients may retry after losing a response. **Options considered:** cart state alone, cache/Redis, persistent idempotency table. **Choice:** require an `Idempotency-Key`, store its request hash and response in the same transaction as order creation. **Why:** a successful response can be replayed exactly after process restart; key reuse with a different cart/coupon is a 409. Failed transactions store no key, allowing a corrected retry. **Consequences:** keys are global in this prototype; a production API should scope them by customer/tenant and define retention.

## Decision: Checkout-time catalog values

**Context:** price and stock can change after cart creation. **Options considered:** reserve price at add-to-cart, reserve stock, silently honor stale values, reprice/revalidate at checkout. **Choice:** cart displays live catalog price and inventory; checkout uses current price and rejects insufficient stock. **Why:** avoids long-lived reservations and stale-price surprises while ensuring the order reflects the actual charge. **Consequences:** the client must review the checkout response; a production UX may include an explicit price-change acknowledgement.

## Decision: Integer paise and rounding

**Context:** binary floating point is unsuitable for currency. **Options considered:** decimal library, integer minor units. **Choice:** store INR as integer paise and calculate percent discount with integer arithmetic, nearest paise, half up: `floor((grossPaise * percent + 50) / 100)`. Discount is capped at gross. **Why:** deterministic, dependency-free and exact for this percentage model. **Consequences:** currency is currently fixed to INR; multi-currency would require currency metadata and currency-specific minor-unit rules.

## Decision: Coupon milestone and redemption semantics

**Context:** prompt does not define what happens if admin generation is delayed or multiple milestones accrue. **Options considered:** generate automatically, generate only current milestone, catch up one-by-one. **Choice:** coupons are generated explicitly by admin, one for the next ungenerated multiple of `n`; generation is rejected until that order count is reached. Repeated admin calls can catch up missed milestones. Coupon is global, bearer-style, and valid indefinitely until redeemed. **Why:** deterministic and auditable; a unique milestone constraint is the final guard against duplicates. **Consequences:** no expiry, customer binding, stacking, or automatic generation; config is supplied by environment and should remain stable across a reward campaign.

## Decision: Coupon use and failed checkout

**Context:** a coupon must not be consumed by a failed order or double-redeemed. **Options considered:** reserve then release, redeem before inventory check, atomic redeem with order. **Choice:** validate and transition coupon to REDEEMED inside the same transaction as inventory and order writes. **Why:** rollback restores AVAILABLE on any failure; serialized writer plus conditional state and unique redeemed order protect one-time use. **Consequences:** long-running external payment calls must not be made inside this transaction; a real payment system needs a reservation/outbox/saga design.

## Decision: Fake payment boundary

**Context:** no real payment integration is required. **Options considered:** external payment provider, fake synchronous success, payment state machine. **Choice:** successful database commit represents payment success; no provider is called. **Why:** avoids pretending an external payment side effect can be rolled back by a database transaction. **Consequences:** real payment integration needs authorization/capture semantics, idempotent provider calls, and compensation for capture failures.

## Decision: Error model and admin boundary

**Context:** clients need stable machine-readable failures. **Options considered:** generic 400/500, domain error codes. **Choice:** `{error:{code,message,details}}` with 4xx for caller/domain conflicts and 503 for SQLite busy. `/admin/*` is explicitly administrative. **Why:** clients can branch on stable codes without parsing messages. **Consequences:** authentication and authorization are deliberately not implemented and must be added before exposure.

## Implemented vs deferred

Implemented: product seed, cart CRUD, live cart totals, checkout, persisted idempotency, inventory gate, immutable order lines, one-use milestone coupons, admin generation, read-only reporting, focused tests.

Deferred: real authentication/authorization, payment provider, customer ownership, taxes/shipping, product admin endpoints, coupon expiry/customer binding, request rate limits, structured audit log, migrations/versioning, observability/metrics, pagination, multi-currency, API schema generation, deployment manifests, and load testing against PostgreSQL.

## Multiple instances and production evolution

Move to PostgreSQL. Use a transaction with `SELECT ... FOR UPDATE` on relevant inventory and coupon rows (or conditional `UPDATE ... WHERE inventory >= quantity` with affected-row checks), lock rows in sorted product-ID order to reduce deadlocks, and keep unique constraints on `orders.cart_id`, `coupons.milestone_order`, `coupons.code`, `coupons.redeemed_order_id`, and idempotency scope/key. Store idempotency response atomically with order. If external payment is added, use a payment-intent state machine and transactional outbox; do not hold database locks over network calls. Add migrations, auth, audit, metrics, and integration tests using independent DB connections/processes.

## AI tooling disclosure

I used AI coding assistance to scaffold the initial service and test plan, then reviewed, refactored, and verified the implementation against the stated invariants. Two concrete corrections were made during review: (1) rejecting a naive "check inventory, then decrement" pattern in favor of a `BEGIN IMMEDIATE` SQLite transaction with a conditional `inventory >= quantity` update as a second guard, and (2) catching a test-isolation bug where parallel test files shared the default SQLite file and SQL double-quoted string literals failed under strict SQLite settings, which was resolved by fixing the SQL literals, adding HTTP API tests, and adding multi-process coupon contention tests.

## If given another two hours

1. Run integration tests with separate worker processes and a shared database to validate lock/busy behavior under real concurrency.
2. Add schema migrations and request/response validation with generated OpenAPI.
3. Add auth middleware and customer scoping for carts/orders/idempotency keys.
4. Add property-based tests for discount arithmetic and report reconciliation.
5. Add PostgreSQL implementation tests and a transactional outbox design for real payments.
