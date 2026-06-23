import { OpenAPIHono, createRoute } from '@hono/zod-openapi';
import { z } from '@hono/zod-openapi';
import { getDb } from '../db';
import { authMiddleware } from '../middleware/auth';
import { ApiError, uuid, now, isValidEmail, generateOrderNumber, type HonoEnv } from '../types';
import { validateDiscount, calculateDiscount, type Discount } from './discounts';
import {
  CartIdParam,
  CartResponse,
  CreateCartBody,
  AddCartItemsBody,
  CheckoutBody,
  CheckoutResponse,
  CheckoutCODBody,
  CheckoutCODResponse,
  ApplyDiscountBody,
  ApplyDiscountResponse,
  ErrorResponse,
  CartTotals,
} from '../schemas';

const RemoveDiscountResponse = z.object({
  discount: z.null(),
  totals: CartTotals,
}).openapi('RemoveDiscountResponse');

const app = new OpenAPIHono<HonoEnv>();

app.use('*', authMiddleware);

const getCart = createRoute({
  method: 'get',
  path: '/{cartId}',
  tags: ['Checkout'],
  summary: 'Get cart by ID',
  request: { params: CartIdParam },
  responses: {
    200: { content: { 'application/json': { schema: CartResponse } }, description: 'Cart details' },
    404: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Cart not found' },
  },
});

app.openapi(getCart, async (c) => {
  const { cartId } = c.req.valid('param');
  const db = getDb(c.var.db);

  const [cart] = await db.query<any>(`SELECT * FROM carts WHERE id = ?`, [cartId]);
  if (!cart) throw ApiError.notFound('Cart not found');

  const items = await db.query<any>(`SELECT * FROM cart_items WHERE cart_id = ?`, [cartId]);

  return c.json({
    id: cart.id,
    status: cart.status,
    currency: cart.currency,
    customer_email: cart.customer_email,
    items: items.map((i) => ({
      sku: i.sku,
      title: i.title,
      qty: i.qty,
      unit_price_cents: i.unit_price_cents,
    })),
    expires_at: cart.expires_at,
    moneroo_payment_id: cart.moneroo_payment_id,
  }, 200);
});

const createCart = createRoute({
  method: 'post',
  path: '/',
  tags: ['Checkout'],
  summary: 'Create a new cart',
  request: { body: { content: { 'application/json': { schema: CreateCartBody } } } },
  responses: {
    200: { content: { 'application/json': { schema: CartResponse } }, description: 'Created cart' },
    400: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Invalid email' },
  },
});

app.openapi(createCart, async (c) => {
  const { customer_email, currency } = c.req.valid('json');

  if (!isValidEmail(customer_email)) {
    throw ApiError.invalidRequest('A valid customer_email is required');
  }

  const db = getDb(c.var.db);
  const id = uuid();
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const currencyCode = (currency || 'XOF').toUpperCase();

  await db.run(`INSERT INTO carts (id, customer_email, currency, expires_at) VALUES (?, ?, ?, ?)`, [
    id,
    customer_email,
    currencyCode,
    expiresAt,
  ]);

  return c.json({
    id,
    status: 'open' as const,
    currency: currencyCode,
    customer_email,
    items: [],
    discount: null,
    totals: {
      subtotal_cents: 0,
      discount_cents: 0,
      shipping_cents: 0,
      tax_cents: 0,
      total_cents: 0,
    },
    expires_at: expiresAt,
  }, 200);
});

const addCartItems = createRoute({
  method: 'post',
  path: '/{cartId}/items',
  tags: ['Checkout'],
  summary: 'Add items to cart',
  description: 'Replaces existing cart items with the provided items',
  request: {
    params: CartIdParam,
    body: { content: { 'application/json': { schema: AddCartItemsBody } } },
  },
  responses: {
    200: { content: { 'application/json': { schema: CartResponse } }, description: 'Updated cart' },
    400: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Invalid request' },
    404: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Cart or SKU not found' },
    409: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Cart is not open' },
  },
});

app.openapi(addCartItems, async (c) => {
  const { cartId } = c.req.valid('param');
  const { items } = c.req.valid('json');
  const db = getDb(c.var.db);

  const [cart] = await db.query<any>(`SELECT * FROM carts WHERE id = ?`, [cartId]);
  if (!cart) throw ApiError.notFound('Cart not found');
  if (cart.status !== 'open') throw ApiError.conflict('Cart is not open');

  const validatedItems = [];
  for (const { sku, qty } of items) {
    const [variant] = await db.query<any>(`SELECT * FROM variants WHERE sku = ?`, [sku]);
    if (!variant) throw ApiError.notFound(`SKU not found: ${sku}`);
    if (variant.status !== 'active') throw ApiError.invalidRequest(`SKU not active: ${sku}`);

    const [inv] = await db.query<any>(`SELECT * FROM inventory WHERE sku = ?`, [sku]);
    const available = (inv?.on_hand ?? 0) - (inv?.reserved ?? 0);
    if (available < qty) throw ApiError.insufficientInventory(sku);

    validatedItems.push({
      sku,
      title: variant.title,
      qty,
      unit_price_cents: variant.price_cents,
    });
  }

  await db.run(`DELETE FROM cart_items WHERE cart_id = ?`, [cartId]);

  for (const item of validatedItems) {
    await db.run(
      `INSERT INTO cart_items (id, cart_id, sku, title, qty, unit_price_cents) VALUES (?, ?, ?, ?, ?, ?)`,
      [uuid(), cartId, item.sku, item.title, item.qty, item.unit_price_cents]
    );
  }

  const allCartItems = await db.query<any>(`SELECT * FROM cart_items WHERE cart_id = ?`, [cartId]);
  const subtotalCents = allCartItems.reduce(
    (sum, item) => sum + item.unit_price_cents * item.qty,
    0
  );

  let discountInfo = null;
  let discountAmountCents = 0;
  if (cart.discount_id) {
    const [discount] = await db.query<any>(`SELECT * FROM discounts WHERE id = ?`, [
      cart.discount_id,
    ]);
    if (discount) {
      try {
        await validateDiscount(db, discount as Discount, subtotalCents, cart.customer_email);
        discountAmountCents = calculateDiscount(discount as Discount, subtotalCents);
        await db.run(`UPDATE carts SET discount_amount_cents = ? WHERE id = ?`, [
          discountAmountCents,
          cartId,
        ]);
        discountInfo = {
          code: discount.code,
          type: discount.type as 'percentage' | 'fixed_amount',
          amount_cents: discountAmountCents,
        };
      } catch {
        await db.run(
          `UPDATE carts SET discount_code = NULL, discount_id = NULL, discount_amount_cents = 0 WHERE id = ?`,
          [cartId]
        );
      }
    } else {
      await db.run(
        `UPDATE carts SET discount_code = NULL, discount_id = NULL, discount_amount_cents = 0 WHERE id = ?`,
        [cartId]
      );
    }
  }

  return c.json({
    id: cart.id,
    status: cart.status,
    currency: cart.currency,
    customer_email: cart.customer_email,
    items: allCartItems.map((item) => ({
      sku: item.sku,
      title: item.title,
      qty: item.qty,
      unit_price_cents: item.unit_price_cents,
    })),
    discount: discountInfo,
    totals: {
      subtotal_cents: subtotalCents,
      discount_cents: discountAmountCents,
      shipping_cents: 0,
      tax_cents: 0,
      total_cents: subtotalCents - discountAmountCents,
    },
    expires_at: cart.expires_at,
  }, 200);
});

const checkoutCart = createRoute({
  method: 'post',
  path: '/{cartId}/checkout',
  tags: ['Checkout'],
  summary: 'Initiate Moneroo checkout',
  description: 'Creates a Moneroo payment and returns the checkout URL',
  request: {
    params: CartIdParam,
    body: { content: { 'application/json': { schema: CheckoutBody } } },
  },
  responses: {
    200: { content: { 'application/json': { schema: CheckoutResponse } }, description: 'Checkout URL' },
    400: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Invalid request or insufficient inventory' },
    404: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Cart not found' },
    409: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Cart is not open' },
  },
});

app.openapi(checkoutCart, async (c) => {
  const { cartId } = c.req.valid('param');
  const { success_url, cancel_url, collect_shipping, shipping_countries, shipping_options, customer_first_name, customer_last_name, customer_phone } = c.req.valid('json');

  const monerooSecretKey = c.get('auth').monerooSecretKey;
  if (!monerooSecretKey) {
    throw ApiError.invalidRequest('Moneroo not connected. POST /v1/setup/moneroo first.');
  }

  const db = getDb(c.var.db);

  const statusUpdateResult = await db.run(
    `UPDATE carts SET status = 'checked_out', updated_at = ? WHERE id = ? AND status = 'open'`,
    [now(), cartId]
  );

  if (statusUpdateResult.changes === 0) {
    const [cart] = await db.query<any>(`SELECT * FROM carts WHERE id = ?`, [cartId]);
    if (!cart) throw ApiError.notFound('Cart not found');
    if (cart.status !== 'open') throw ApiError.conflict('Cart is not open');
    throw ApiError.invalidRequest('Failed to initiate checkout. Please try again.');
  }

  const [cart] = await db.query<any>(`SELECT * FROM carts WHERE id = ?`, [cartId]);
  if (!cart) throw ApiError.notFound('Cart not found');

  const items = await db.query<any>(`SELECT * FROM cart_items WHERE cart_id = ?`, [cartId]);
  if (items.length === 0) {
    await db.run(`UPDATE carts SET status = 'open', updated_at = ? WHERE id = ?`, [now(), cartId]);
    throw ApiError.invalidRequest('Cart is empty');
  }

  const subtotalCents = items.reduce((sum, item) => sum + item.unit_price_cents * item.qty, 0);

  const revertCartStatus = async () => {
    await db.run(`UPDATE carts SET status = 'open', updated_at = ? WHERE id = ?`, [now(), cartId]);
  };

  let discountAmountCents = 0;
  let discount: Discount | null = null;
  let discountReserved = false;

  if (cart.discount_id) {
    const [discountRow] = await db.query<any>(`SELECT * FROM discounts WHERE id = ?`, [
      cart.discount_id,
    ]);
    if (discountRow) {
      discount = discountRow as Discount;

      try {
        await validateDiscount(db, discount, subtotalCents, cart.customer_email);
      } catch (err) {
        await db.run(
          `UPDATE carts SET discount_code = NULL, discount_id = NULL, discount_amount_cents = 0 WHERE id = ?`,
          [cartId]
        );
        await revertCartStatus();
        if (err instanceof ApiError) throw err;
        throw ApiError.invalidRequest('Discount is no longer valid');
      }

      const currentTime = now();

      if (discount.usage_limit_per_customer !== null) {
        const [usage] = await db.query<any>(
          `SELECT COUNT(*) as count FROM discount_usage WHERE discount_id = ? AND customer_email = ?`,
          [discount.id, cart.customer_email.toLowerCase()]
        );
        if (usage && usage.count >= discount.usage_limit_per_customer) {
          await db.run(
            `UPDATE carts SET discount_code = NULL, discount_id = NULL, discount_amount_cents = 0 WHERE id = ?`,
            [cartId]
          );
          await revertCartStatus();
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
          [currentTime, discount.id, currentTime, currentTime]
        );

        if (result.changes === 0) {
          await db.run(
            `UPDATE carts SET discount_code = NULL, discount_id = NULL, discount_amount_cents = 0 WHERE id = ?`,
            [cartId]
          );
          await revertCartStatus();
          throw ApiError.invalidRequest('Discount usage limit reached');
        }
        discountReserved = true;
      } else {
        const result = await db.run(
          `UPDATE discounts 
           SET updated_at = ? 
           WHERE id = ? 
             AND status = 'active'
             AND (starts_at IS NULL OR starts_at <= ?)
             AND (expires_at IS NULL OR expires_at >= ?)`,
          [currentTime, discount.id, currentTime, currentTime]
        );

        if (result.changes === 0) {
          await db.run(
            `UPDATE carts SET discount_code = NULL, discount_id = NULL, discount_amount_cents = 0 WHERE id = ?`,
            [cartId]
          );
          await revertCartStatus();
          throw ApiError.invalidRequest('Discount is no longer valid');
        }
      }

      discountAmountCents = calculateDiscount(discount, subtotalCents);
    } else {
      await db.run(
        `UPDATE carts SET discount_code = NULL, discount_id = NULL, discount_amount_cents = 0 WHERE id = ?`,
        [cartId]
      );
    }
  }

  const releaseReservedDiscount = async () => {
    if (discountReserved && discount) {
      await db.run(
        `UPDATE discounts SET usage_count = MAX(usage_count - 1, 0), updated_at = ? WHERE id = ?`,
        [now(), discount.id]
      );
    }
  };

  const reservedItems: { sku: string; qty: number }[] = [];

  const releaseReservedInventory = async () => {
    for (const item of reservedItems) {
      await db.run(
        `UPDATE inventory SET reserved = MAX(reserved - ?, 0), updated_at = ? WHERE sku = ?`,
        [item.qty, now(), item.sku]
      );
    }
    reservedItems.length = 0;
  };

  try {
    for (const item of items) {
      const result = await db.run(
        `UPDATE inventory SET reserved = reserved + ?, updated_at = ? 
         WHERE sku = ? AND on_hand - reserved >= ?`,
        [item.qty, now(), item.sku, item.qty]
      );

      if (result.changes === 0) {
        await releaseReservedInventory();
        throw ApiError.insufficientInventory(item.sku);
      }

      reservedItems.push({ sku: item.sku, qty: item.qty });
    }
  } catch (err) {
    await releaseReservedDiscount();
    await releaseReservedInventory();
    await revertCartStatus();
    throw err;
  }

  // Calculate total amount in cents (including discount)
  const totalAmountCents = subtotalCents - discountAmountCents;

  // Prepare customer info
  const [customer] = await db.query<any>(
    `SELECT email, name FROM customers WHERE email = ?`,
    [cart.customer_email]
  );

  // Create Moneroo payment
  let monerooPaymentId: string;
  let checkoutUrl: string;

  try {
    const cur = (cart.currency || 'XOF').toUpperCase();
    // XOF/XAF have no sub-units — Moneroo expects amount in base currency, not cents
    const noSubUnitCurrencies = ['XOF', 'XAF'];
    const monerooAmount = noSubUnitCurrencies.includes(cur)
      ? Math.round(totalAmountCents / 100)
      : totalAmountCents;

    const paymentBody: Record<string, unknown> = {
      amount: monerooAmount,
      currency: cur,
      description: `Order for cart ${cartId}`,
      return_url: success_url,
      cancel_url: cancel_url,
      customer: {
        email: cart.customer_email,
        first_name: customer_first_name || customer?.name?.split(' ')[0] || 'Customer',
        last_name: customer_last_name || customer?.name?.split(' ').slice(1).join(' ') || cart.customer_email.split('@')[0],
        phone_number: customer_phone || undefined,
      },
      metadata: [
        `cart_id:${cartId}`,
        `customer_email:${cart.customer_email}`,
      ],
    };

    const response = await fetch('https://api.moneroo.io/v1/payments/initialize', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${monerooSecretKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(paymentBody),
    });

    if (!response.ok) {
      const errorData = await response.text();
      console.error(`Moneroo API error ${response.status}:`, errorData);
      throw new Error(`Moneroo API error: ${response.status} - ${errorData}`);
    }

    const result = await response.json() as any;

    if (!result.data?.checkout_url) {
      console.error('Moneroo payment creation failed:', JSON.stringify(result));
      throw new Error(result.message || `Moneroo payment creation failed: ${JSON.stringify(result)}`);
    }

    monerooPaymentId = result.data.id || result.data.checkout_url.split('/').pop() || uuid();
    checkoutUrl = result.data.checkout_url;
  } catch (err) {
    await releaseReservedDiscount();
    await releaseReservedInventory();
    await revertCartStatus();
    console.error('Checkout error:', err);
    const msg = err instanceof Error ? err.message : 'Payment processing error. Please try again.';
    throw ApiError.invalidRequest(msg);
  }

  await db.run(
    `UPDATE carts SET moneroo_payment_id = ?, discount_amount_cents = ?, updated_at = ? WHERE id = ?`,
    [monerooPaymentId, discountAmountCents, now(), cartId]
  );

  return c.json({
    checkout_url: checkoutUrl,
    moneroo_payment_id: monerooPaymentId,
  }, 200);
});

const checkoutCOD = createRoute({
  method: 'post',
  path: '/{cartId}/checkout-cod',
  tags: ['Checkout'],
  summary: 'Checkout with Cash on Delivery',
  description: 'Creates an order with payment_method=cod. Payment collected on delivery.',
  request: {
    params: CartIdParam,
    body: { content: { 'application/json': { schema: CheckoutCODBody } } },
  },
  responses: {
    200: { content: { 'application/json': { schema: CheckoutCODResponse } }, description: 'Order created' },
    400: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Invalid request' },
    404: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Cart not found' },
    409: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Cart is not open' },
  },
});

app.openapi(checkoutCOD, async (c) => {
  const { cartId } = c.req.valid('param');
  const { customer_email, customer_first_name, customer_last_name, customer_phone } = c.req.valid('json');
  const db = getDb(c.var.db);

  if (!isValidEmail(customer_email)) {
    throw ApiError.invalidRequest('A valid customer_email is required');
  }

  const [cart] = await db.query<any>(`SELECT * FROM carts WHERE id = ?`, [cartId]);
  if (!cart) throw ApiError.notFound('Cart not found');
  if (cart.status !== 'open') throw ApiError.conflict('Cart is not open');

  const items = await db.query<any>(`SELECT * FROM cart_items WHERE cart_id = ?`, [cartId]);
  if (items.length === 0) throw ApiError.invalidRequest('Cart is empty');

  const subtotalCents = items.reduce((sum: number, item: any) => sum + item.unit_price_cents * item.qty, 0);

  let discountAmountCents = 0;
  if (cart.discount_id) {
    const [discountRow] = await db.query<any>(`SELECT * FROM discounts WHERE id = ?`, [cart.discount_id]);
    if (discountRow) {
      try {
        await validateDiscount(db, discountRow as Discount, subtotalCents, customer_email);
        discountAmountCents = calculateDiscount(discountRow as Discount, subtotalCents);
      } catch {
        // Discount invalid, proceed without
      }
    }
  }

  const totalCents = subtotalCents - discountAmountCents;
  const orderNumber = generateOrderNumber();
  const orderId = uuid();
  const timestamp = now();

  // Reserve inventory
  const reservedItems: { sku: string; qty: number }[] = [];
  try {
    for (const item of items) {
      const result = await db.run(
        `UPDATE inventory SET reserved = reserved + ?, updated_at = ? WHERE sku = ? AND on_hand - reserved >= ?`,
        [item.qty, timestamp, item.sku, item.qty]
      );
      if (result.changes === 0) {
        // Release previously reserved
        for (const ri of reservedItems) {
          await db.run(`UPDATE inventory SET reserved = MAX(reserved - ?, 0), updated_at = ? WHERE sku = ?`, [ri.qty, timestamp, ri.sku]);
        }
        throw ApiError.insufficientInventory(item.sku);
      }
      reservedItems.push({ sku: item.sku, qty: item.qty });
    }
  } catch (err) {
    throw err;
  }

  // Upsert customer
  const customerName = [customer_first_name, customer_last_name].filter(Boolean).join(' ') || null;
  if (customerName) {
    await db.run(
      `INSERT INTO customers (id, email, name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET name = COALESCE(?, name), updated_at = ?`,
      [uuid(), customer_email, customerName, timestamp, timestamp, customerName, timestamp]
    );
  }

  // Create order
  await db.run(
    `INSERT INTO orders (id, customer_id, number, status, customer_email, subtotal_cents, tax_cents, shipping_cents, total_cents, discount_code, discount_id, discount_amount_cents, payment_method, created_at)
     VALUES (?, NULL, ?, 'pending', ?, ?, 0, 0, ?, ?, ?, ?, 'cod', ?)`,
    [orderId, orderNumber, customer_email, subtotalCents, totalCents, cart.discount_code, cart.discount_id, discountAmountCents, timestamp]
  );

  for (const item of items) {
    await db.run(
      `INSERT INTO order_items (id, order_id, sku, title, qty, unit_price_cents) VALUES (?, ?, ?, ?, ?, ?)`,
      [uuid(), orderId, item.sku, item.title, item.qty, item.unit_price_cents]
    );
    // Move from reserved to on_hand deduction
    await db.run(
      `UPDATE inventory SET on_hand = on_hand - ?, reserved = MAX(reserved - ?, 0), updated_at = ? WHERE sku = ?`,
      [item.qty, item.qty, timestamp, item.sku]
    );
  }

  // Mark cart as checked out
  await db.run(`UPDATE carts SET status = 'checked_out', updated_at = ? WHERE id = ?`, [timestamp, cartId]);

  // Update customer stats
  const [existingCustomer] = await db.query<any>(
    `SELECT id FROM customers WHERE email = ?`, [customer_email]
  );
  if (existingCustomer) {
    await db.run(
      `UPDATE customers SET order_count = order_count + 1, total_spent_cents = total_spent_cents + ?, last_order_at = ?, updated_at = ? WHERE id = ?`,
      [totalCents, timestamp, timestamp, existingCustomer.id]
    );
  } else {
    await db.run(
      `INSERT INTO customers (id, email, order_count, total_spent_cents, last_order_at) VALUES (?, ?, 1, ?, ?)`,
      [uuid(), customer_email, totalCents, timestamp]
    );
  }

  return c.json({
    order_id: orderId,
    order_number: orderNumber,
    status: 'pending',
  }, 200);
});

const applyDiscount = createRoute({
  method: 'post',
  path: '/{cartId}/apply-discount',
  tags: ['Checkout'],
  summary: 'Apply discount code to cart',
  request: {
    params: CartIdParam,
    body: { content: { 'application/json': { schema: ApplyDiscountBody } } },
  },
  responses: {
    200: { content: { 'application/json': { schema: ApplyDiscountResponse } }, description: 'Discount applied' },
    400: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Invalid discount' },
    404: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Cart or discount not found' },
    409: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Cart is not open' },
  },
});

app.openapi(applyDiscount, async (c) => {
  const { cartId } = c.req.valid('param');
  const { code } = c.req.valid('json');
  const db = getDb(c.var.db);

  const [cart] = await db.query<any>(`SELECT * FROM carts WHERE id = ?`, [cartId]);
  if (!cart) throw ApiError.notFound('Cart not found');
  if (cart.status !== 'open') throw ApiError.conflict('Cart is not open');

  const normalizedCode = code.toUpperCase().trim();

  const [discount] = await db.query<any>(`SELECT * FROM discounts WHERE code = ?`, [normalizedCode]);
  if (!discount) throw ApiError.notFound('Discount code not found');

  const items = await db.query<any>(`SELECT * FROM cart_items WHERE cart_id = ?`, [cartId]);
  if (items.length === 0) throw ApiError.invalidRequest('Cart is empty');

  const subtotalCents = items.reduce((sum: number, item: any) => {
    return sum + item.unit_price_cents * item.qty;
  }, 0);

  await validateDiscount(db, discount as Discount, subtotalCents, cart.customer_email);
  const discountAmountCents = calculateDiscount(discount as Discount, subtotalCents);

  await db.run(
    `UPDATE carts SET discount_code = ?, discount_id = ?, discount_amount_cents = ? WHERE id = ?`,
    [discount.code, discount.id, discountAmountCents, cartId]
  );

  return c.json({
    discount: {
      code: discount.code,
      type: discount.type as 'percentage' | 'fixed_amount',
      amount_cents: discountAmountCents,
    },
    totals: {
      subtotal_cents: subtotalCents,
      discount_cents: discountAmountCents,
      shipping_cents: 0,
      tax_cents: 0,
      total_cents: subtotalCents - discountAmountCents,
    },
  }, 200);
});

const removeDiscount = createRoute({
  method: 'delete',
  path: '/{cartId}/discount',
  tags: ['Checkout'],
  summary: 'Remove discount from cart',
  request: { params: CartIdParam },
  responses: {
    200: { content: { 'application/json': { schema: RemoveDiscountResponse } }, description: 'Discount removed' },
    404: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Cart not found' },
    409: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Cart is not open' },
  },
});

app.openapi(removeDiscount, async (c) => {
  const { cartId } = c.req.valid('param');
  const db = getDb(c.var.db);

  const [cart] = await db.query<any>(`SELECT * FROM carts WHERE id = ?`, [cartId]);
  if (!cart) throw ApiError.notFound('Cart not found');
  if (cart.status !== 'open') throw ApiError.conflict('Cart is not open');

  await db.run(
    `UPDATE carts SET discount_code = NULL, discount_id = NULL, discount_amount_cents = 0 WHERE id = ?`,
    [cartId]
  );

  const items = await db.query<any>(`SELECT * FROM cart_items WHERE cart_id = ?`, [cartId]);
  const subtotalCents = items.reduce((sum: number, item: any) => {
    return sum + item.unit_price_cents * item.qty;
  }, 0);

  return c.json({
    discount: null,
    totals: {
      subtotal_cents: subtotalCents,
      discount_cents: 0,
      shipping_cents: 0,
      tax_cents: 0,
      total_cents: subtotalCents,
    },
  }, 200);
});

export { app as checkout };
