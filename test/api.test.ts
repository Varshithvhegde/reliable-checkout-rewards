import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app';
import { db } from '../src/db';
import { seedProducts } from '../src/seed';

function resetDb() {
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
}

test('HTTP API supports cart lifecycle, validation, checkout idempotency, and admin reporting', async () => {
  resetDb();
  const app = buildApp({ rewardEveryNOrders: 2, rewardDiscountPercent: 10 });

  const health = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(health.statusCode, 200);

  const products = await app.inject({ method: 'GET', url: '/products' });
  assert.equal(products.statusCode, 200);
  assert.ok(products.json().length >= 5);

  const createdCart = await app.inject({ method: 'POST', url: '/carts' });
  assert.equal(createdCart.statusCode, 201);
  const cartId = createdCart.json().id;

  // Reject invalid quantity
  const badQty = await app.inject({
    method: 'POST',
    url: `/carts/${cartId}/items`,
    payload: { productId: 'p-mug', quantity: 0 }
  });
  assert.equal(badQty.statusCode, 400);
  assert.equal(badQty.json().error.code, 'INVALID_INPUT');

  // Add, update, and remove items
  const added = await app.inject({
    method: 'POST',
    url: `/carts/${cartId}/items`,
    payload: { productId: 'p-mug', quantity: 2 }
  });
  assert.equal(added.statusCode, 200);
  assert.equal(added.json().subtotal.paise, 159800);

  const updated = await app.inject({
    method: 'PUT',
    url: `/carts/${cartId}/items/p-mug`,
    payload: { quantity: 1 }
  });
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.json().subtotal.paise, 79900);

  // Missing Idempotency-Key returns 400
  const missingKey = await app.inject({
    method: 'POST',
    url: `/carts/${cartId}/checkout`,
    payload: {}
  });
  assert.equal(missingKey.statusCode, 400);
  assert.equal(missingKey.json().error.code, 'IDEMPOTENCY_KEY_REQUIRED');

  // Checkout succeeds and replays identically
  const idemKey = randomUUID();
  const order1 = await app.inject({
    method: 'POST',
    url: `/carts/${cartId}/checkout`,
    headers: { 'idempotency-key': idemKey },
    payload: {}
  });
  assert.equal(order1.statusCode, 201);

  const replay = await app.inject({
    method: 'POST',
    url: `/carts/${cartId}/checkout`,
    headers: { 'idempotency-key': idemKey },
    payload: {}
  });
  assert.equal(replay.statusCode, 201);
  assert.equal(replay.json().id, order1.json().id);

  // Milestone not yet reached (1 of 2 orders)
  const earlyCoupon = await app.inject({ method: 'POST', url: '/admin/coupons/generate' });
  assert.equal(earlyCoupon.statusCode, 409);
  assert.equal(earlyCoupon.json().error.code, 'MILESTONE_NOT_REACHED');

  // Second order unlocks milestone
  const cart2 = (await app.inject({ method: 'POST', url: '/carts' })).json().id;
  await app.inject({
    method: 'POST',
    url: `/carts/${cart2}/items`,
    payload: { productId: 'p-cable', quantity: 1 }
  });
  const order2 = await app.inject({
    method: 'POST',
    url: `/carts/${cart2}/checkout`,
    headers: { 'idempotency-key': randomUUID() },
    payload: {}
  });
  assert.equal(order2.statusCode, 201);

  const generated = await app.inject({ method: 'POST', url: '/admin/coupons/generate' });
  assert.equal(generated.statusCode, 201);
  assert.equal(generated.json().milestoneOrder, 2);

  // Report reconciles
  const reportRes = await app.inject({ method: 'GET', url: '/admin/report' });
  assert.equal(reportRes.statusCode, 200);
  const rep = reportRes.json();
  assert.equal(rep.successfullyPlacedOrders, 2);
  assert.equal(rep.coupons.generated, 1);
  assert.equal(rep.coupons.available, 1);
  assert.equal(rep.coupons.redeemed, 0);
  assert.equal(rep.netRevenue.paise, 79900 + 29900);

  await app.close();
});
