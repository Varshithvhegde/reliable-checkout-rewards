const { checkout } = require('../src/domain');

try {
  const result = checkout(
    process.env.CART_ID,
    process.env.COUPON_CODE || undefined,
    process.env.IDEMPOTENCY_KEY
  );
  process.stdout.write(JSON.stringify({ ok: true, orderId: result.id }));
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, code: error.code || 'UNKNOWN' }));
  process.exitCode = 2;
}
