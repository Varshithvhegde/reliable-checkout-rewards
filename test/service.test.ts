import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { db } from '../src/db';
import { seedProducts } from '../src/seed';
import { addItem, checkout, createCart, generateCoupon, getOrder, report } from '../src/domain';

const run = promisify(execFile);
const key = () => randomUUID();

function reset() {
  db.exec(`
    DELETE FROM idempotency_keys;
    DELETE FROM order_items;
    UPDATE coupons SET redeemed_order_id = NULL;
    DELETE FROM orders;
    DELETE FROM coupons;
    DELETE FROM cart_items;
    DELETE FROM carts;
  `);
  seedProducts();
  db.prepare("UPDATE products SET inventory = 1 WHERE id = 'p-lamp'").run();
}

test('checkout is idempotent and snapshots purchased product details', () => {
  reset();
  const cart = createCart();
  addItem(cart.id, 'p-notebook', 2);

  const idemKey = key();
  const first = checkout(cart.id, undefined, idemKey);
  const second = checkout(cart.id, undefined, idemKey);

  assert.equal(first.id, second.id);
  assert.equal(first.gross.paise, 99800);
  assert.equal(getOrder(first.id).items[0].productName, 'Hardcover Notebook');

  // Mutating product name/price after checkout must not alter the historical order.
  db.prepare("UPDATE products SET name = 'Renamed Notebook', price_paise = 99900 WHERE id = 'p-notebook'").run();
  const snapshot = getOrder(first.id);
  assert.equal(snapshot.items[0].productName, 'Hardcover Notebook');
  assert.equal(snapshot.items[0].unitPrice.paise, 49900);

  assert.throws(
    () => checkout(cart.id, undefined, key()),
    (err: { code?: string }) => err.code === 'CART_ALREADY_CHECKED_OUT'
  );
});

test('two carts competing for the final unit cannot oversell', () => {
  reset();
  const a = createCart();
  const b = createCart();
  addItem(a.id, 'p-lamp', 1);
  addItem(b.id, 'p-lamp', 1);

  checkout(a.id, undefined, key());
  assert.throws(
    () => checkout(b.id, undefined, key()),
    (err: { code?: string }) => err.code === 'INSUFFICIENT_INVENTORY'
  );

  const row = db.prepare("SELECT inventory FROM products WHERE id = 'p-lamp'").get() as { inventory: number };
  assert.equal(row.inventory, 0);
});

test('coupon can be generated only at a reached milestone and redeemed once', () => {
  reset();
  assert.throws(
    () => generateCoupon(1, 10),
    (err: { code?: string }) => err.code === 'MILESTONE_NOT_REACHED'
  );

  const seedCart = createCart();
  addItem(seedCart.id, 'p-notebook', 1);
  checkout(seedCart.id, undefined, key());

  const coupon = generateCoupon(1, 10) as { id: string; code: string };
  const c1 = createCart();
  addItem(c1.id, 'p-notebook', 1);
  const discountedOrder = checkout(c1.id, coupon.code, key());
  assert.equal(discountedOrder.discount.paise, 4990);
  assert.equal(discountedOrder.net.paise, 44910);

  const c2 = createCart();
  addItem(c2.id, 'p-notebook', 1);
  assert.throws(
    () => checkout(c2.id, coupon.code, key()),
    (err: { code?: string }) => err.code === 'COUPON_ALREADY_REDEEMED'
  );
});

test('failed checkout does not consume coupon or idempotency key', () => {
  reset();
  const c1 = createCart();
  addItem(c1.id, 'p-notebook', 1);
  checkout(c1.id, undefined, key());

  const coupon = generateCoupon(1, 10) as { id: string; code: string };
  const c2 = createCart();
  addItem(c2.id, 'p-lamp', 2);
  const idemKey = key();

  assert.throws(
    () => checkout(c2.id, coupon.code, idemKey),
    (err: { code?: string }) => err.code === 'INSUFFICIENT_INVENTORY'
  );

  const row = db.prepare('SELECT status FROM coupons WHERE id = ?').get(coupon.id) as { status: string };
  assert.equal(row.status, 'AVAILABLE');

  // Retrying with the same idempotency key after fixing cart quantity should succeed.
  const c3 = createCart();
  addItem(c3.id, 'p-lamp', 1);
  const retryOrder = checkout(c3.id, coupon.code, idemKey);
  assert.equal(retryOrder.net.paise, 249900 - 24990);
});

test('report is read-only and reconciles totals', () => {
  reset();
  const c = createCart();
  addItem(c.id, 'p-notebook', 1);
  checkout(c.id, undefined, key());

  const firstReport = report();
  const secondReport = report();
  assert.deepEqual(firstReport, secondReport);
  assert.equal(firstReport.successfullyPlacedOrders, 1);
  assert.equal(firstReport.grossRevenue.paise, 49900);
  assert.equal(firstReport.totalDiscounts.paise, 0);
  assert.equal(firstReport.netRevenue.paise, 49900);
});

test('same idempotency key with different payload conflicts', () => {
  reset();
  const a = createCart();
  const b = createCart();
  addItem(a.id, 'p-notebook', 1);
  addItem(b.id, 'p-notebook', 1);

  const idemKey = key();
  checkout(a.id, undefined, idemKey);
  assert.throws(
    () => checkout(b.id, undefined, idemKey),
    (err: { code?: string }) => err.code === 'IDEMPOTENCY_KEY_REUSED'
  );
});

test('separate processes racing for one unit produce exactly one order', async () => {
  reset();
  const a = createCart();
  const b = createCart();
  addItem(a.id, 'p-lamp', 1);
  addItem(b.id, 'p-lamp', 1);

  const launch = (cartId: string) =>
    run(process.execPath, ['-r', 'tsx/cjs', 'test/checkout-worker.cjs'], {
      env: { ...process.env, CART_ID: cartId, IDEMPOTENCY_KEY: key() }
    })
      .then((res) => JSON.parse(res.stdout))
      .catch((err: { stdout: string }) => JSON.parse(err.stdout));

  const results = await Promise.all([launch(a.id), launch(b.id)]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.filter((r) => r.code === 'INSUFFICIENT_INVENTORY').length, 1);
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM orders').get() as { c: number }).c, 1);
});

test('separate processes racing for the same coupon redeem it at most once', async () => {
  reset();
  const seedCart = createCart();
  addItem(seedCart.id, 'p-notebook', 1);
  checkout(seedCart.id, undefined, key());
  const coupon = generateCoupon(1, 10) as { code: string };

  const a = createCart();
  const b = createCart();
  addItem(a.id, 'p-notebook', 1);
  addItem(b.id, 'p-notebook', 1);

  const launch = (cartId: string) =>
    run(process.execPath, ['-r', 'tsx/cjs', 'test/checkout-worker.cjs'], {
      env: { ...process.env, CART_ID: cartId, COUPON_CODE: coupon.code, IDEMPOTENCY_KEY: key() }
    })
      .then((res) => JSON.parse(res.stdout))
      .catch((err: { stdout: string }) => JSON.parse(err.stdout));

  const results = await Promise.all([launch(a.id), launch(b.id)]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.filter((r) => r.code === 'COUPON_ALREADY_REDEEMED').length, 1);
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS c FROM coupons WHERE status = 'REDEEMED'").get() as { c: number }).c,
    1
  );
});
