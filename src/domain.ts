import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { db } from './db';

export class ApiError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface Money {
  paise: number;
  rupees: string;
}

const newId = (): string => randomUUID();

const money = (paise: number): Money => ({
  paise,
  rupees: (paise / 100).toFixed(2)
});

function positiveInt(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new ApiError(400, 'INVALID_INPUT', `${field} must be a positive integer`);
  }
  return value as number;
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ApiError(400, 'INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeCouponCode(couponCode: unknown): string | null {
  if (couponCode === undefined || couponCode === null) {
    return null;
  }
  if (typeof couponCode !== 'string') {
    throw new ApiError(400, 'INVALID_INPUT', 'couponCode must be a string');
  }
  const trimmed = couponCode.trim();
  if (trimmed.length === 0) {
    throw new ApiError(400, 'INVALID_INPUT', 'couponCode must not be empty');
  }
  return trimmed.toUpperCase();
}

function assertCartOpen(cartId: string): void {
  const cart = db.prepare('SELECT status FROM carts WHERE id = ?').get(cartId) as
    | { status: string }
    | undefined;
  if (!cart) {
    throw new ApiError(404, 'CART_NOT_FOUND', 'Cart does not exist');
  }
  if (cart.status !== 'OPEN') {
    throw new ApiError(409, 'CART_ALREADY_CHECKED_OUT', 'This cart has already been checked out');
  }
}

export function listProducts() {
  const rows = db
    .prepare('SELECT id, name, price_paise AS pricePaise, inventory FROM products WHERE active = 1 ORDER BY name')
    .all() as Array<{ id: string; name: string; pricePaise: number; inventory: number }>;

  return rows.map((row) => ({
    ...row,
    price: money(row.pricePaise)
  }));
}

export function createCart() {
  const cartId = newId();
  db.prepare('INSERT INTO carts(id) VALUES (?)').run(cartId);
  return getCart(cartId);
}

export function getCart(cartId: string) {
  const cart = db.prepare('SELECT id, status, created_at FROM carts WHERE id = ?').get(cartId) as
    | { id: string; status: string; created_at: string }
    | undefined;

  if (!cart) {
    throw new ApiError(404, 'CART_NOT_FOUND', 'Cart does not exist');
  }

  const items = db
    .prepare(
      `SELECT ci.product_id, p.name, ci.quantity, p.price_paise, p.inventory,
              ci.quantity * p.price_paise AS line_total_paise
       FROM cart_items ci
       JOIN products p ON p.id = ci.product_id
       WHERE ci.cart_id = ?
       ORDER BY p.name`
    )
    .all(cartId) as Array<{
    product_id: string;
    name: string;
    quantity: number;
    price_paise: number;
    inventory: number;
    line_total_paise: number;
  }>;

  const grossPaise = items.reduce((sum, item) => sum + item.line_total_paise, 0);
  const itemCount = items.reduce((sum, item) => sum + item.quantity, 0);

  return {
    id: cart.id,
    status: cart.status,
    items: items.map((item) => ({
      productId: item.product_id,
      name: item.name,
      quantity: item.quantity,
      availableInventory: item.inventory,
      unitPrice: money(item.price_paise),
      lineTotal: money(item.line_total_paise)
    })),
    itemCount,
    subtotal: money(grossPaise)
  };
}

export function addItem(cartId: string, productIdInput: unknown, quantityInput: unknown) {
  const productId = nonEmptyString(productIdInput, 'productId');
  const quantity = positiveInt(quantityInput, 'quantity');

  const tx = db.transaction(() => {
    assertCartOpen(cartId);
    const product = db.prepare('SELECT id FROM products WHERE id = ? AND active = 1').get(productId);
    if (!product) {
      throw new ApiError(404, 'PRODUCT_NOT_FOUND', 'Product does not exist or is inactive');
    }

    db.prepare(
      `INSERT INTO cart_items(cart_id, product_id, quantity)
       VALUES(?, ?, ?)
       ON CONFLICT(cart_id, product_id)
       DO UPDATE SET quantity = cart_items.quantity + excluded.quantity`
    ).run(cartId, productId, quantity);
  });

  tx();
  return getCart(cartId);
}

export function updateItem(cartId: string, productIdInput: unknown, quantityInput: unknown) {
  const productId = nonEmptyString(productIdInput, 'productId');
  const quantity = positiveInt(quantityInput, 'quantity');

  const tx = db.transaction(() => {
    assertCartOpen(cartId);
    const result = db
      .prepare('UPDATE cart_items SET quantity = ? WHERE cart_id = ? AND product_id = ?')
      .run(quantity, cartId, productId);
    if (!result.changes) {
      throw new ApiError(404, 'CART_ITEM_NOT_FOUND', 'Item is not in this cart');
    }
  });

  tx();
  return getCart(cartId);
}

export function removeItem(cartId: string, productIdInput: unknown) {
  const productId = nonEmptyString(productIdInput, 'productId');

  const tx = db.transaction(() => {
    assertCartOpen(cartId);
    const result = db
      .prepare('DELETE FROM cart_items WHERE cart_id = ? AND product_id = ?')
      .run(cartId, productId);
    if (!result.changes) {
      throw new ApiError(404, 'CART_ITEM_NOT_FOUND', 'Item is not in this cart');
    }
  });

  tx();
  return getCart(cartId);
}

/**
 * Validate cart, decrement inventory, optionally redeem a coupon, create an immutable
 * order snapshot, and persist the idempotency response in a single BEGIN IMMEDIATE transaction.
 */
export function checkout(cartId: string, couponCodeInput: unknown, idempotencyKey: string | undefined) {
  if (!idempotencyKey || idempotencyKey.trim().length < 8 || idempotencyKey.trim().length > 200) {
    throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Supply an Idempotency-Key header (8-200 characters)');
  }
  const normalizedKey = idempotencyKey.trim();
  const normalizedCoupon = normalizeCouponCode(couponCodeInput);

  const requestHash = createHash('sha256')
    .update(JSON.stringify({ cartId, couponCode: normalizedCoupon }))
    .digest('hex');

  const tx = db.transaction(() => {
    const prior = db
      .prepare('SELECT request_hash, response_json FROM idempotency_keys WHERE key = ?')
      .get(normalizedKey) as { request_hash: string; response_json: string } | undefined;

    if (prior) {
      if (prior.request_hash !== requestHash) {
        throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency key was used with a different request');
      }
      return JSON.parse(prior.response_json);
    }

    assertCartOpen(cartId);

    const items = db
      .prepare(
        `SELECT ci.product_id, ci.quantity, p.name, p.price_paise, p.inventory, p.active
         FROM cart_items ci
         JOIN products p ON p.id = ci.product_id
         WHERE ci.cart_id = ?
         ORDER BY ci.product_id`
      )
      .all(cartId) as Array<{
      product_id: string;
      quantity: number;
      name: string;
      price_paise: number;
      inventory: number;
      active: number;
    }>;

    if (items.length === 0) {
      throw new ApiError(422, 'EMPTY_CART', 'Cannot check out an empty cart');
    }

    let grossPaise = 0;
    for (const item of items) {
      if (item.active !== 1) {
        throw new ApiError(409, 'PRODUCT_UNAVAILABLE', `Product ${item.name} is no longer active`, {
          productId: item.product_id
        });
      }
      if (item.inventory < item.quantity) {
        throw new ApiError(409, 'INSUFFICIENT_INVENTORY', `Insufficient inventory for ${item.name}`, {
          productId: item.product_id,
          requested: item.quantity,
          available: item.inventory
        });
      }
      grossPaise += item.price_paise * item.quantity;
    }

    let coupon: { id: string; percent_off: number; status: string } | null = null;
    let discountPaise = 0;

    if (normalizedCoupon) {
      coupon = db
        .prepare('SELECT id, percent_off, status FROM coupons WHERE code = ?')
        .get(normalizedCoupon) as { id: string; percent_off: number; status: string } | undefined ?? null;

      if (!coupon) {
        throw new ApiError(404, 'COUPON_NOT_FOUND', 'Coupon does not exist');
      }
      if (coupon.status !== 'AVAILABLE') {
        throw new ApiError(409, 'COUPON_ALREADY_REDEEMED', 'Coupon is no longer available');
      }

      // Nearest paise, half up, capped at gross total so net is never negative.
      discountPaise = Math.min(grossPaise, Math.floor((grossPaise * coupon.percent_off + 50) / 100));
    }

    const orderId = newId();
    const netPaise = grossPaise - discountPaise;

    db.prepare(
      'INSERT INTO orders(id, cart_id, gross_paise, discount_paise, net_paise, coupon_id) VALUES(?, ?, ?, ?, ?, ?)'
    ).run(orderId, cartId, grossPaise, discountPaise, netPaise, coupon?.id ?? null);

    const insertLine = db.prepare(
      'INSERT INTO order_items(order_id, product_id, product_name, unit_price_paise, quantity, line_total_paise) VALUES(?, ?, ?, ?, ?, ?)'
    );
    const decrementInventory = db.prepare(
      'UPDATE products SET inventory = inventory - ? WHERE id = ? AND inventory >= ?'
    );

    for (const item of items) {
      const lineTotal = item.price_paise * item.quantity;
      insertLine.run(orderId, item.product_id, item.name, item.price_paise, item.quantity, lineTotal);
      const updated = decrementInventory.run(item.quantity, item.product_id, item.quantity);
      if (!updated.changes) {
        throw new ApiError(409, 'INSUFFICIENT_INVENTORY', `Insufficient inventory for ${item.name}`);
      }
    }

    if (coupon) {
      const redeemed = db
        .prepare("UPDATE coupons SET status = 'REDEEMED', redeemed_order_id = ? WHERE id = ? AND status = 'AVAILABLE'")
        .run(orderId, coupon.id);
      if (!redeemed.changes) {
        throw new ApiError(409, 'COUPON_ALREADY_REDEEMED', 'Coupon is no longer available');
      }
    }

    db.prepare("UPDATE carts SET status = 'CHECKED_OUT' WHERE id = ? AND status = 'OPEN'").run(cartId);

    const response = getOrder(orderId);
    db.prepare('INSERT INTO idempotency_keys(key, request_hash, response_json) VALUES(?, ?, ?)').run(
      normalizedKey,
      requestHash,
      JSON.stringify(response)
    );

    return response;
  });

  try {
    return tx.immediate();
  } catch (error: unknown) {
    if (error instanceof ApiError) {
      throw error;
    }
    const code = (error as { code?: string })?.code;
    if (typeof code === 'string' && code.includes('SQLITE_BUSY')) {
      throw new ApiError(
        503,
        'DATABASE_BUSY',
        'Checkout is temporarily busy; retry with the same idempotency key'
      );
    }
    throw error;
  }
}

export function getOrder(orderId: string) {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as
    | {
        id: string;
        cart_id: string;
        gross_paise: number;
        discount_paise: number;
        net_paise: number;
        coupon_id: string | null;
        created_at: string;
      }
    | undefined;

  if (!order) {
    throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order does not exist');
  }

  const items = db
    .prepare(
      'SELECT product_id, product_name, unit_price_paise, quantity, line_total_paise FROM order_items WHERE order_id = ? ORDER BY product_id'
    )
    .all(orderId) as Array<{
    product_id: string;
    product_name: string;
    unit_price_paise: number;
    quantity: number;
    line_total_paise: number;
  }>;

  return {
    id: order.id,
    cartId: order.cart_id,
    createdAt: order.created_at,
    items: items.map((item) => ({
      productId: item.product_id,
      productName: item.product_name,
      quantity: item.quantity,
      unitPrice: money(item.unit_price_paise),
      lineTotal: money(item.line_total_paise)
    })),
    gross: money(order.gross_paise),
    discount: money(order.discount_paise),
    net: money(order.net_paise),
    couponId: order.coupon_id
  };
}

/**
 * Generate a coupon for the next unrewarded order milestone (multiple of n).
 */
export function generateCoupon(n: number, x: number) {
  positiveInt(n, 'n');
  if (!Number.isSafeInteger(x) || x < 1 || x > 100) {
    throw new ApiError(400, 'INVALID_CONFIGURATION', 'x must be an integer from 1 to 100');
  }

  const tx = db.transaction(() => {
    const orderCount = (db.prepare('SELECT COUNT(*) AS c FROM orders').get() as { c: number }).c;
    const generatedCount = (db.prepare('SELECT COUNT(*) AS c FROM coupons').get() as { c: number }).c;
    const nextMilestone = (generatedCount + 1) * n;

    if (orderCount < nextMilestone) {
      throw new ApiError(
        409,
        'MILESTONE_NOT_REACHED',
        `Next coupon unlocks after order ${nextMilestone}`,
        { successfulOrders: orderCount, nextMilestone }
      );
    }

    const code = `REWARD-${randomBytes(4).toString('hex').toUpperCase()}`;
    const couponId = newId();
    db.prepare('INSERT INTO coupons(id, code, milestone_order, percent_off) VALUES(?, ?, ?, ?)').run(
      couponId,
      code,
      nextMilestone,
      x
    );

    return db
      .prepare(
        'SELECT id, code, milestone_order AS milestoneOrder, percent_off AS percentOff, status, created_at AS createdAt FROM coupons WHERE id = ?'
      )
      .get(couponId);
  });

  return tx.immediate();
}

export function report() {
  const products = db
    .prepare(
      `SELECT oi.product_id AS productId, oi.product_name AS productName,
              SUM(oi.quantity) AS quantity, SUM(oi.line_total_paise) AS grossPaise
       FROM order_items oi
       GROUP BY oi.product_id, oi.product_name
       ORDER BY oi.product_name`
    )
    .all() as Array<{
    productId: string;
    productName: string;
    quantity: number;
    grossPaise: number;
  }>;

  const totals = db
    .prepare(
      `SELECT COUNT(*) AS orders,
              COALESCE(SUM(gross_paise), 0) AS gross,
              COALESCE(SUM(discount_paise), 0) AS discounts,
              COALESCE(SUM(net_paise), 0) AS net
       FROM orders`
    )
    .get() as { orders: number; gross: number; discounts: number; net: number };

  const coupons = db
    .prepare(
      `SELECT COUNT(*) AS generated,
              SUM(CASE WHEN status = 'AVAILABLE' THEN 1 ELSE 0 END) AS available,
              SUM(CASE WHEN status = 'REDEEMED' THEN 1 ELSE 0 END) AS redeemed
       FROM coupons`
    )
    .get() as { generated: number; available: number | null; redeemed: number | null };

  return {
    successfullyPlacedOrders: totals.orders,
    products: products.map((product) => ({
      productId: product.productId,
      productName: product.productName,
      quantity: product.quantity,
      grossRevenue: money(product.grossPaise)
    })),
    grossRevenue: money(totals.gross),
    totalDiscounts: money(totals.discounts),
    netRevenue: money(totals.net),
    coupons: {
      generated: coupons.generated,
      available: coupons.available ?? 0,
      redeemed: coupons.redeemed ?? 0
    }
  };
}
