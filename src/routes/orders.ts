import { OpenAPIHono, createRoute } from '@hono/zod-openapi';
import { getDb } from '../db';
import { authMiddleware, adminOnly } from '../middleware/auth';
import { ApiError, uuid, now, generateOrderNumber, type HonoEnv } from '../types';
import { validateDiscount, calculateDiscount, type Discount } from './discounts';
import { dispatchWebhooks, type WebhookEventType } from '../lib/webhooks';
import {
  OrderIdParam,
  OrderResponse,
  OrderListResponse,
  OrderStatsResponse,
  OrderSalesQuery,
  OrderSalesResponse,
  OrderQuery,
  UpdateOrderBody,
  RefundOrderBody,
  RefundResponse,
  CreateTestOrderBody,
  ErrorResponse,
} from '../schemas';

const app = new OpenAPIHono<HonoEnv>();

app.use('*', authMiddleware);

const getOrderStats = createRoute({
  method: 'get',
  path: '/stats',
  tags: ['Orders'],
  summary: 'Get order statistics',
  description: 'Returns aggregate order stats: total orders, revenue, average order value, breakdowns by status and payment method',
  security: [{ bearerAuth: [] }],
  middleware: [adminOnly] as const,
  responses: {
    200: { content: { 'application/json': { schema: OrderStatsResponse } }, description: 'Order statistics' },
  },
});

app.openapi(getOrderStats, async (c) => {
  const db = getDb(c.var.db);

  const totals = await db.query<any>(
    `SELECT COUNT(*) as total_orders FROM orders`
  );
  const totalOrders = Number(totals[0]?.total_orders) || 0;

  const allOrders = await db.query<any>(
    `SELECT * FROM orders`
  );
  let totalRevenue = 0;
  const by_status: Record<string, number> = {};
  const by_payment_method: Record<string, number> = { moneroo: 0, cod: 0 };
  for (const row of allOrders) {
    totalRevenue += Number(row.total_cents) || 0;
    by_status[row.status] = (by_status[row.status] || 0) + 1;
    const pm = row.payment_method || 'moneroo';
    by_payment_method[pm] = (by_payment_method[pm] || 0) + 1;
  }

  return c.json({
    total_orders: totalOrders,
    total_revenue_cents: totalRevenue,
    average_order_cents: totalOrders > 0 ? Math.round(totalRevenue / totalOrders) : 0,
    by_status,
    by_payment_method,
  }, 200);
});

const getSalesData = createRoute({
  method: 'get',
  path: '/sales',
  tags: ['Orders'],
  summary: 'Get daily sales data',
  description: 'Returns daily revenue and order count for a date range',
  security: [{ bearerAuth: [] }],
  middleware: [adminOnly] as const,
  request: { query: OrderSalesQuery },
  responses: {
    200: { content: { 'application/json': { schema: OrderSalesResponse } }, description: 'Daily sales data' },
  },
});

app.openapi(getSalesData, async (c) => {
  const db = getDb(c.var.db);
  const { from, to } = c.req.valid('query');

  const nowDate = new Date();
  const toDate = to ? new Date(to) : nowDate;
  const fromDate = from ? new Date(from) : new Date(nowDate.getTime() - 30 * 24 * 60 * 60 * 1000);

  const toDateStr = toDate.toISOString().slice(0, 10);
  const fromDateStr = fromDate.toISOString().slice(0, 10);

  const allOrders = await db.query<any>(
    `SELECT total_cents, created_at FROM orders WHERE created_at >= ? AND created_at <= ? ORDER BY created_at`,
    [fromDateStr, toDateStr + 'T23:59:59']
  );

  // Aggregate by day
  const byDay: Record<string, { revenue: number; count: number }> = {};

  for (const row of allOrders) {
    const day = row.created_at.slice(0, 10);
    if (!byDay[day]) byDay[day] = { revenue: 0, count: 0 };
    byDay[day].revenue += Number(row.total_cents) || 0;
    byDay[day].count += 1;
  }

  // Fill in missing days with zeros
  const data: Array<{ date: string; revenue_cents: number; order_count: number; avg_order_cents: number }> = [];
  const cursor = new Date(fromDateStr);
  const end = new Date(toDateStr);

  while (cursor <= end) {
    const day = cursor.toISOString().slice(0, 10);
    const entry = byDay[day] || { revenue: 0, count: 0 };
    data.push({
      date: day,
      revenue_cents: entry.revenue,
      order_count: entry.count,
      avg_order_cents: entry.count > 0 ? Math.round(entry.revenue / entry.count) : 0,
    });
    cursor.setDate(cursor.getDate() + 1);
  }

  return c.json({
    from: fromDateStr,
    to: toDateStr,
    data,
  }, 200);
});

const listOrders = createRoute({
  method: 'get',
  path: '/',
  tags: ['Orders'],
  summary: 'List orders',
  description: 'List orders with pagination and optional filters by status and email',
  security: [{ bearerAuth: [] }],
  middleware: [adminOnly] as const,
  request: { query: OrderQuery },
  responses: {
    200: { content: { 'application/json': { schema: OrderListResponse } }, description: 'List of orders' },
  },
});

app.openapi(listOrders, async (c) => {
  const db = getDb(c.var.db);
  const { limit: limitStr, cursor, status, email } = c.req.valid('query');
  const limit = Math.min(parseInt(limitStr || '20'), 100);

  let query = `SELECT * FROM orders WHERE 1=1`;
  const params: unknown[] = [];

  if (status) {
    query += ` AND status = ?`;
    params.push(status);
  }

  if (email) {
    query += ` AND customer_email = ?`;
    params.push(email);
  }

  if (cursor) {
    query += ` AND created_at < ?`;
    params.push(cursor);
  }

  query += ` ORDER BY created_at DESC LIMIT ?`;
  params.push(limit + 1);

  const orderList = await db.query<any>(query, params);

  const hasMore = orderList.length > limit;
  if (hasMore) orderList.pop();

  const orderIds = orderList.map((o) => o.id);
  const itemsByOrder: Record<string, any[]> = {};

  if (orderIds.length > 0) {
    const placeholders = orderIds.map(() => '?').join(',');
    const allItems = await db.query<any>(
      `SELECT * FROM order_items WHERE order_id IN (${placeholders})`,
      orderIds
    );

    for (const item of allItems) {
      if (!itemsByOrder[item.order_id]) {
        itemsByOrder[item.order_id] = [];
      }
      itemsByOrder[item.order_id].push(item);
    }
  }

  const items = orderList.map((order) => formatOrder(order, itemsByOrder[order.id] || []));
  const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].created_at : null;

  return c.json({ items, pagination: { has_more: hasMore, next_cursor: nextCursor } }, 200);
});

const getOrder = createRoute({
  method: 'get',
  path: '/{orderId}',
  tags: ['Orders'],
  summary: 'Get order by ID',
  security: [{ bearerAuth: [] }],
  middleware: [adminOnly] as const,
  request: { params: OrderIdParam },
  responses: {
    200: { content: { 'application/json': { schema: OrderResponse } }, description: 'Order details' },
    404: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Order not found' },
  },
});

app.openapi(getOrder, async (c) => {
  const { orderId } = c.req.valid('param');
  const db = getDb(c.var.db);

  const [order] = await db.query<any>(`SELECT * FROM orders WHERE id = ?`, [orderId]);
  if (!order) throw ApiError.notFound('Order not found');

  const orderItems = await db.query<any>(`SELECT * FROM order_items WHERE order_id = ?`, [order.id]);

  return c.json(formatOrder(order, orderItems), 200);
});

const updateOrder = createRoute({
  method: 'patch',
  path: '/{orderId}',
  tags: ['Orders'],
  summary: 'Update order status/tracking',
  security: [{ bearerAuth: [] }],
  middleware: [adminOnly] as const,
  request: {
    params: OrderIdParam,
    body: { content: { 'application/json': { schema: UpdateOrderBody } } },
  },
  responses: {
    200: { content: { 'application/json': { schema: OrderResponse } }, description: 'Updated order' },
    400: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Invalid request' },
    404: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Order not found' },
  },
});

app.openapi(updateOrder, async (c) => {
  const { orderId } = c.req.valid('param');
  const { status, tracking_number, tracking_url } = c.req.valid('json');
  const db = getDb(c.var.db);

  const [order] = await db.query<any>(`SELECT * FROM orders WHERE id = ?`, [orderId]);
  if (!order) throw ApiError.notFound('Order not found');

  const updates: string[] = [];
  const params: unknown[] = [];

  if (status !== undefined) {
    updates.push('status = ?');
    params.push(status);

    if (status === 'shipped' && !order.shipped_at) {
      updates.push('shipped_at = ?');
      params.push(now());
    }
  }

  if (tracking_number !== undefined) {
    updates.push('tracking_number = ?');
    params.push(tracking_number || null);
  }

  if (tracking_url !== undefined) {
    updates.push('tracking_url = ?');
    params.push(tracking_url || null);
  }

  if (updates.length === 0) {
    throw ApiError.invalidRequest('No fields to update');
  }

  params.push(orderId);
  await db.run(`UPDATE orders SET ${updates.join(', ')} WHERE id = ?`, params);

  const [updated] = await db.query<any>(`SELECT * FROM orders WHERE id = ?`, [orderId]);
  const orderItems = await db.query<any>(`SELECT * FROM order_items WHERE order_id = ?`, [orderId]);
  const formattedOrder = formatOrder(updated, orderItems);

  if (status !== undefined && status !== order.status) {
    let eventType: WebhookEventType = 'order.updated';
    if (status === 'shipped') eventType = 'order.shipped';

    await dispatchWebhooks(c.var.db, c.executionCtx, eventType, {
      order: formattedOrder,
      previous_status: order.status,
    });
  }

  return c.json(formattedOrder, 200);
});

const refundOrder = createRoute({
  method: 'post',
  path: '/{orderId}/refund',
  tags: ['Orders'],
  summary: 'Refund an order',
  description: 'Full or partial refund via Moneroo',
  security: [{ bearerAuth: [] }],
  middleware: [adminOnly] as const,
  request: {
    params: OrderIdParam,
    body: { content: { 'application/json': { schema: RefundOrderBody } } },
  },
  responses: {
    200: { content: { 'application/json': { schema: RefundResponse } }, description: 'Refund result' },
    400: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Invalid request or Moneroo error' },
    404: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Order not found' },
    409: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Already refunded' },
  },
});

app.openapi(refundOrder, async (c) => {
  const { orderId } = c.req.valid('param');
  const { amount_cents } = c.req.valid('json');

  const monerooSecretKey = c.get('auth').monerooSecretKey;
  if (!monerooSecretKey) throw ApiError.invalidRequest('Moneroo not connected');

  const db = getDb(c.var.db);

  const [order] = await db.query<any>(`SELECT * FROM orders WHERE id = ?`, [orderId]);
  if (!order) throw ApiError.notFound('Order not found');
  if (order.status === 'refunded') throw ApiError.conflict('Order already refunded');
  if (!order.moneroo_payment_id) {
    throw ApiError.invalidRequest('Cannot refund test orders (no Moneroo payment)');
  }

  try {
    const response = await fetch(`https://api.moneroo.io/v1/payments/${order.moneroo_payment_id}/refund`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${monerooSecretKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: amount_cents,
      }),
    });

    if (!response.ok) {
      const errorData = await response.text();
      throw new Error(`Moneroo API error: ${response.status} - ${errorData}`);
    }

    const result = await response.json() as any;
    const refundId = result.data?.id || uuid();
    const refundStatus = result.data?.status || 'succeeded';

    await db.run(
      `INSERT INTO refunds (id, order_id, moneroo_refund_id, amount_cents, status) VALUES (?, ?, ?, ?, ?)`,
      [uuid(), order.id, refundId, amount_cents || order.total_cents, refundStatus]
    );

    if (!amount_cents || amount_cents >= order.total_cents) {
      await db.run(`UPDATE orders SET status = 'refunded' WHERE id = ?`, [orderId]);

      const [refundedOrder] = await db.query<any>(`SELECT * FROM orders WHERE id = ?`, [orderId]);
      const orderItems = await db.query<any>(`SELECT * FROM order_items WHERE order_id = ?`, [orderId]);

      await dispatchWebhooks(c.var.db, c.executionCtx, 'order.refunded', {
        order: formatOrder(refundedOrder, orderItems),
        refund: { moneroo_refund_id: refundId, amount_cents: amount_cents || order.total_cents },
      });
    }

    return c.json({ moneroo_refund_id: refundId, status: refundStatus }, 200);
  } catch (e: any) {
    throw ApiError.monerooError(e.message || 'Refund failed');
  }
});

const createTestOrder = createRoute({
  method: 'post',
  path: '/test',
  tags: ['Orders'],
  summary: 'Create test order',
  description: 'Creates an order without Moneroo payment (for testing)',
  security: [{ bearerAuth: [] }],
  middleware: [adminOnly] as const,
  request: {
    body: { content: { 'application/json': { schema: CreateTestOrderBody } } },
  },
  responses: {
    200: { content: { 'application/json': { schema: OrderResponse } }, description: 'Created order' },
    400: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Invalid request' },
    404: { content: { 'application/json': { schema: ErrorResponse } }, description: 'SKU or discount not found' },
  },
});

app.openapi(createTestOrder, async (c) => {
  const { customer_email, items, discount_code, payment_method } = c.req.valid('json');
  const db = getDb(c.var.db);

  let subtotal = 0;
  const orderItems = [];

  for (const { sku, qty } of items) {
    const [variant] = await db.query<any>(`SELECT * FROM variants WHERE sku = ?`, [sku]);
    if (!variant) throw ApiError.notFound(`SKU not found: ${sku}`);

    const [inv] = await db.query<any>(`SELECT * FROM inventory WHERE sku = ?`, [sku]);
    const available = (inv?.on_hand ?? 0) - (inv?.reserved ?? 0);
    if (available < qty) throw ApiError.insufficientInventory(sku);

    subtotal += variant.price_cents * qty;
    orderItems.push({
      sku,
      title: variant.title,
      qty,
      unit_price_cents: variant.price_cents,
    });
  }

  let discountId = null;
  let discountCode = null;
  let discountAmountCents = 0;
  let discount: Discount | null = null;

  if (discount_code) {
    const normalizedCode = discount_code.toUpperCase().trim();
    const [discountRow] = await db.query<any>(`SELECT * FROM discounts WHERE code = ?`, [normalizedCode]);

    if (discountRow) {
      await validateDiscount(db, discountRow as Discount, subtotal, customer_email);
      discountAmountCents = calculateDiscount(discountRow as Discount, subtotal);
      discountId = discountRow.id;
      discountCode = discountRow.code;
      discount = discountRow as Discount;
    } else {
      throw ApiError.notFound('Discount code not found');
    }
  }

  const totalCents = subtotal - discountAmountCents;
  const timestamp = now();
  let customerId: string | null = null;

  const [existingCustomer] = await db.query<any>(
    `SELECT id, order_count, total_spent_cents FROM customers WHERE email = ?`,
    [customer_email]
  );

  if (existingCustomer) {
    customerId = existingCustomer.id;
    await db.run(
      `UPDATE customers SET 
        order_count = order_count + 1,
        total_spent_cents = total_spent_cents + ?,
        last_order_at = ?,
        updated_at = ?
      WHERE id = ?`,
      [totalCents, timestamp, timestamp, customerId]
    );
  } else {
    customerId = uuid();
    await db.run(
      `INSERT INTO customers (id, email, order_count, total_spent_cents, last_order_at)
       VALUES (?, ?, 1, ?, ?)`,
      [customerId, customer_email, totalCents, timestamp]
    );
  }

  if (discount && discountAmountCents > 0) {
    const currentTime = now();

    if (discount.usage_limit_per_customer !== null) {
      const [usage] = await db.query<any>(
        `SELECT COUNT(*) as count FROM discount_usage WHERE discount_id = ? AND customer_email = ?`,
        [discount.id, customer_email.toLowerCase()]
      );
      if (usage && usage.count >= discount.usage_limit_per_customer) {
        throw ApiError.invalidRequest('You have already used this discount');
      }
    }

    if (discount.usage_limit !== null) {
      const result = await db.run(
        `UPDATE discounts 
         SET usage_count = usage_count + 1, updated_at = ? 
         WHERE id = ? 
           AND status = 'active'
           AND (starts_at IS NULL OR starts_at <= ?)
           AND (expires_at IS NULL OR expires_at >= ?)
           AND usage_count < usage_limit`,
        [currentTime, discountId, currentTime, currentTime]
      );

      if (result.changes === 0) {
        throw ApiError.invalidRequest('Discount usage limit reached');
      }
    } else {
      const result = await db.run(
        `UPDATE discounts 
         SET updated_at = ? 
         WHERE id = ? 
           AND status = 'active'
           AND (starts_at IS NULL OR starts_at <= ?)
           AND (expires_at IS NULL OR expires_at >= ?)`,
        [currentTime, discountId, currentTime, currentTime]
      );

      if (result.changes === 0) {
        throw ApiError.invalidRequest('Discount is no longer valid');
      }
    }
  }

  const orderNumber = generateOrderNumber();
  const orderId = uuid();

  await db.run(
    `INSERT INTO orders (id, customer_id, number, status, customer_email, subtotal_cents, tax_cents, shipping_cents, total_cents, discount_code, discount_id, discount_amount_cents, payment_method, created_at)
     VALUES (?, ?, ?, 'paid', ?, ?, 0, 0, ?, ?, ?, ?, ?, ?)`,
    [orderId, customerId, orderNumber, customer_email, subtotal, totalCents, discountCode, discountId, discountAmountCents, payment_method || 'moneroo', timestamp]
  );

  for (const item of orderItems) {
    await db.run(
      `INSERT INTO order_items (id, order_id, sku, title, qty, unit_price_cents) VALUES (?, ?, ?, ?, ?, ?)`,
      [uuid(), orderId, item.sku, item.title, item.qty, item.unit_price_cents]
    );

    await db.run(`UPDATE inventory SET on_hand = on_hand - ?, updated_at = ? WHERE sku = ?`, [
      item.qty,
      timestamp,
      item.sku,
    ]);
  }

  if (discount && discountAmountCents > 0) {
    const [existingUsage] = await db.query<any>(
      `SELECT id FROM discount_usage WHERE order_id = ? AND discount_id = ?`,
      [orderId, discountId]
    );

    if (!existingUsage) {
      await db.run(
        `INSERT INTO discount_usage (id, discount_id, order_id, customer_email, discount_amount_cents)
         VALUES (?, ?, ?, ?, ?)`,
        [uuid(), discountId, orderId, customer_email.toLowerCase(), discountAmountCents]
      );
    }
  }

  const [order] = await db.query<any>(`SELECT * FROM orders WHERE id = ?`, [orderId]);
  return c.json(formatOrder(order, orderItems), 200);
});

function formatOrder(order: any, items: any[]) {
  return {
    id: order.id,
    number: order.number,
    status: order.status,
    customer_email: order.customer_email,
    customer_id: order.customer_id || null,
    shipping: {
      name: order.shipping_name || null,
      phone: order.shipping_phone || null,
      address: order.ship_to ? JSON.parse(order.ship_to) : null,
    },
    amounts: {
      subtotal_cents: order.subtotal_cents,
      discount_cents: order.discount_amount_cents || 0,
      tax_cents: order.tax_cents,
      shipping_cents: order.shipping_cents,
      total_cents: order.total_cents,
      currency: order.currency,
    },
    discount: order.discount_code
      ? { code: order.discount_code, amount_cents: order.discount_amount_cents || 0 }
      : null,
    tracking: {
      number: order.tracking_number,
      url: order.tracking_url,
      shipped_at: order.shipped_at,
    },
    moneroo: {
      payment_id: order.moneroo_payment_id,
    },
    payment_method: order.payment_method || 'moneroo',
    items: items.map((i) => ({
      sku: i.sku,
      title: i.title,
      qty: i.qty,
      unit_price_cents: i.unit_price_cents,
    })),
    created_at: order.created_at,
  };
}

export { app as orders };
