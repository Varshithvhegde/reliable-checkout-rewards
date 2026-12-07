# Reliable Checkout & Rewards

A small transactional ecommerce API built with TypeScript, Fastify and SQLite. Money is stored as integer paise. Checkout uses a single `BEGIN IMMEDIATE` transaction so inventory decrements, order snapshots, coupon redemption, cart closure and idempotency persistence commit or roll back together.

## Run

Requires Node.js 20+.

```bash
npm install
npm run db:reset
npm test
npm run dev
```

Production-style build: `npm run build && npm start`. The database defaults to `./data.sqlite`; set `DB_FILE` to change it. Rewards default to one 10% coupon per five successful orders; configure `REWARD_EVERY_N_ORDERS` and `REWARD_DISCOUNT_PERCENT` before starting. Seeded product prices are in INR.

## API

All JSON errors use `{ "error": { "code": "...", "message": "...", "details": ... } }`.

| Method | Path | Request | Success | Important errors |
|---|---|---|---|---|
| GET | `/health` | — | 200 health | — |
| GET | `/products` | — | 200 product list | — |
| POST | `/carts` | — | 201 cart | — |
| GET | `/carts/:cartId` | — | 200 cart, live prices and subtotal | 404 `CART_NOT_FOUND` |
| POST | `/carts/:cartId/items` | `{ "productId":"p-mug", "quantity":2 }` | 200 updated cart | 400 `INVALID_INPUT`; 404 cart/product |
| PUT | `/carts/:cartId/items/:productId` | `{ "quantity":3 }` | 200 updated cart | 404 `CART_ITEM_NOT_FOUND`; 409 closed cart |
| DELETE | `/carts/:cartId/items/:productId` | — | 200 updated cart | 404 item/cart; 409 closed cart |
| POST | `/carts/:cartId/checkout` | `{ "couponCode":"REWARD-..." }` (coupon optional); required `Idempotency-Key` header | 201 order | 400 missing key; 404 cart/coupon; 409 inventory, coupon, cart, key conflict; 422 empty cart |
| GET | `/orders/:orderId` | — | 200 immutable order snapshot | 404 `ORDER_NOT_FOUND` |
| POST | `/admin/coupons/generate` | — | 201 generated coupon | 409 `MILESTONE_NOT_REACHED` |
| GET | `/admin/report` | — | 200 aggregate report | — |

Example checkout:

```bash
curl -X POST http://localhost:3000/carts/CART_ID/checkout \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: checkout-cart-12345' \
  -d '{"couponCode":"REWARD-AB12CD34"}'
```

Administrative routes are `/admin/*`. Authentication is intentionally omitted for this exercise; do not expose them publicly without authorization. A new idempotency key is required for a new logical checkout. Replaying a key with the same cart/coupon returns the original order; changing the payload with the same key returns 409.

## Semantics

- Cart views use current product price and inventory. Checkout revalidates inventory and uses the then-current price; orders snapshot name, unit price, quantity and line total.
- Cart items can exceed current stock while being assembled; checkout is the authoritative stock gate. Quantities must be positive safe integers.
- Coupon milestones are absolute multiples of configured `n` (5, 10, 15...). Admin generation creates at most one coupon per next milestone, and only after the successful-order count reaches it. A coupon is a one-time, global bearer code.
- Percentage discount is rounded to the nearest paise, half up; discount is capped at gross. No shipping/tax is modeled.
