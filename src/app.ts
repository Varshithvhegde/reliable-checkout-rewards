import Fastify from 'fastify';
import {
  ApiError,
  addItem,
  checkout,
  createCart,
  generateCoupon,
  getCart,
  getOrder,
  listProducts,
  removeItem,
  report,
  updateItem
} from './domain';

export interface AppConfig {
  rewardEveryNOrders?: number;
  rewardDiscountPercent?: number;
  logger?: boolean;
}

export function buildApp(config: AppConfig = {}) {
  const app = Fastify({ logger: config.logger ?? false });
  const rewardEveryN = config.rewardEveryNOrders ?? Number(process.env.REWARD_EVERY_N_ORDERS ?? 5);
  const rewardPercent = config.rewardDiscountPercent ?? Number(process.env.REWARD_DISCOUNT_PERCENT ?? 10);

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      return reply.code(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          details: error.details
        }
      });
    }

    request.log.error(error);
    return reply.code(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred'
      }
    });
  });

  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/products', async () => listProducts());
  app.post('/carts', async (_request, reply) => reply.code(201).send(createCart()));
  app.get('/carts/:cartId', async (request) => {
    const { cartId } = request.params as { cartId: string };
    return getCart(cartId);
  });

  app.post('/carts/:cartId/items', async (request) => {
    const { cartId } = request.params as { cartId: string };
    const body = (request.body ?? {}) as { productId?: unknown; quantity?: unknown };
    return addItem(cartId, body.productId, body.quantity);
  });

  app.put('/carts/:cartId/items/:productId', async (request) => {
    const { cartId, productId } = request.params as { cartId: string; productId: string };
    const body = (request.body ?? {}) as { quantity?: unknown };
    return updateItem(cartId, productId, body.quantity);
  });

  app.delete('/carts/:cartId/items/:productId', async (request) => {
    const { cartId, productId } = request.params as { cartId: string; productId: string };
    return removeItem(cartId, productId);
  });

  app.post('/carts/:cartId/checkout', async (request, reply) => {
    const { cartId } = request.params as { cartId: string };
    const body = (request.body ?? {}) as { couponCode?: unknown };
    const idempotencyKey = request.headers['idempotency-key'] as string | undefined;
    return reply.code(201).send(checkout(cartId, body.couponCode, idempotencyKey));
  });

  app.get('/orders/:orderId', async (request) => {
    const { orderId } = request.params as { orderId: string };
    return getOrder(orderId);
  });

  // Administrative endpoints: protect with real authentication/authorization before production exposure.
  app.post('/admin/coupons/generate', async (_request, reply) => {
    return reply.code(201).send(generateCoupon(rewardEveryN, rewardPercent));
  });

  app.get('/admin/report', async () => report());

  return app;
}
