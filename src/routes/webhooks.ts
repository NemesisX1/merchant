import { Hono } from 'hono';
import { getDb } from '../db';
import { ApiError, uuid, now, generateOrderNumber, type HonoEnv } from '../types';
import { dispatchWebhooks } from '../lib/webhooks';
import { handleUCPMonerooWebhook } from './ucp';

// ============================================================
// WEBHOOK ROUTES
// ============================================================

export const webhooks = new Hono<HonoEnv>();

// POST /v1/webhooks/moneroo
webhooks.post('/moneroo', async (c) => {
  const signature = c.req.header('X-Moneroo-Signature');
  const body = await c.req.text();

  if (!signature) throw ApiError.invalidRequest('Missing X-Moneroo-Signature header');

  const db = getDb(c.var.db);

  // Get moneroo keys from config
  const [config] = await db.query<any>(`SELECT * FROM config WHERE key = 'moneroo'`);
  if (!config?.value) {
    throw ApiError.invalidRequest('Moneroo not configured');
  }

  const monerooConfig = JSON.parse(config.value);
  if (!monerooConfig.webhook_secret) {
    throw ApiError.invalidRequest('Moneroo webhook secret not configured');
  }

  // Verify signature using HMAC-SHA256
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(monerooConfig.webhook_secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signatureBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(body));
  const computedSignature = Array.from(new Uint8Array(signatureBuffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');

  if (!timingSafeEqual(computedSignature, signature)) {
    throw new ApiError('webhook_signature_invalid', 400, 'Invalid webhook signature');
  }

  const event = JSON.parse(body);

  // Dedupe
  const [existing] = await db.query<any>(`SELECT id FROM events WHERE moneroo_event_id = ?`, [
    event.id,
  ]);
  if (existing) return c.json({ ok: true });

  if (event.type === 'payment.success') {
    const paymentData = event.data;
    const cartId = paymentData.metadata?.cart_id;

    if (cartId) {
      const [cart] = await db.query<any>(`SELECT * FROM carts WHERE id = ?`, [cartId]);
      if (!cart) return;

      const items = await db.query<any>(`SELECT * FROM cart_items WHERE cart_id = ?`, [cartId]);

      // Handle discount
      let discountCode = null;
      let discountId = null;
      let discountAmountCents = 0;
      let discount: any = null;

      if (paymentData.metadata?.discount_id) {
        const [discountRow] = await db.query<any>(`SELECT * FROM discounts WHERE id = ?`, [
          paymentData.metadata.discount_id,
        ]);

        if (discountRow) {
          discount = discountRow;
          discountCode = discount.code;
          discountId = discount.id;
          discountAmountCents = cart.discount_amount_cents || 0;
        }
      }

      // Calculate subtotal from cart items
      const subtotalCents = items.reduce(
        (sum, item) => sum + item.unit_price_cents * item.qty,
        0
      );

      // Generate order number
      const orderNumber = generateOrderNumber();

      // Extract customer details from Moneroo payment
      const customerEmail = cart.customer_email;
      const shippingName = paymentData.customer?.first_name
        ? `${paymentData.customer.first_name} ${paymentData.customer.last_name || ''}`.trim()
        : null;
      const shippingPhone = paymentData.customer?.phone || null;
      const shippingAddress = paymentData.billing_address || null;

      // Upsert customer
      let customerId: string | null = null;
      const [existingCustomer] = await db.query<any>(
        `SELECT id, order_count, total_spent_cents FROM customers WHERE email = ?`,
        [customerEmail]
      );

      if (existingCustomer) {
        customerId = existingCustomer.id;
        await db.run(
          `UPDATE customers SET 
            name = COALESCE(?, name),
            phone = COALESCE(?, phone),
            order_count = order_count + 1,
            total_spent_cents = total_spent_cents + ?,
            last_order_at = ?,
            updated_at = ?
          WHERE id = ?`,
          [shippingName, shippingPhone, paymentData.amount ?? 0, now(), now(), customerId]
        );
      } else {
        customerId = uuid();
        await db.run(
          `INSERT INTO customers (id, email, name, phone, order_count, total_spent_cents, last_order_at)
           VALUES (?, ?, ?, ?, 1, ?, ?)`,
          [
            customerId,
            customerEmail,
            shippingName,
            shippingPhone,
            paymentData.amount ?? 0,
            now(),
          ]
        );
      }

      // Create order
      const orderId = uuid();
      await db.run(
        `INSERT INTO orders (id, customer_id, number, status, customer_email, 
         shipping_name, shipping_phone, ship_to,
         subtotal_cents, tax_cents, shipping_cents, total_cents, currency,
         discount_code, discount_id, discount_amount_cents,
         moneroo_payment_id)
         VALUES (?, ?, ?, 'paid', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          orderId,
          customerId,
          orderNumber,
          customerEmail,
          shippingName,
          shippingPhone,
          shippingAddress ? JSON.stringify(shippingAddress) : null,
          subtotalCents,
          0, // tax_cents (calculated by Moneroo if needed)
          0, // shipping_cents (calculated by Moneroo if needed)
          paymentData.amount ?? 0,
          cart.currency,
          discountCode,
          discountId,
          discountAmountCents,
          paymentData.id,
        ]
      );

      // Track discount usage
      if (discountId && discountAmountCents > 0) {
        const [existingUsage] = await db.query<any>(
          `SELECT id FROM discount_usage WHERE order_id = ? AND discount_id = ?`,
          [orderId, discountId]
        );

        if (!existingUsage) {
          if (discount?.usage_limit_per_customer !== null) {
            const usageId = uuid();
            const customerEmailLower = cart.customer_email.toLowerCase();

            const result = await db.run(
              `INSERT INTO discount_usage (id, discount_id, order_id, customer_email, discount_amount_cents)
               SELECT ?, ?, ?, ?, ?
               WHERE (
                 SELECT COUNT(*) FROM discount_usage 
                 WHERE discount_id = ? AND customer_email = ?
               ) < ?`,
              [
                usageId,
                discountId,
                orderId,
                customerEmailLower,
                discountAmountCents,
                discountId,
                customerEmailLower,
                discount.usage_limit_per_customer,
              ]
            );

            if (result.changes === 0) {
              console.warn(
                `Discount usage limit exceeded for customer ${customerEmailLower} and discount ${discountId}, ` +
                  `but order ${orderId} already created (payment succeeded).`
              );
            }
          } else {
            await db.run(
              `INSERT INTO discount_usage (id, discount_id, order_id, customer_email, discount_amount_cents)
               VALUES (?, ?, ?, ?, ?)`,
              [
                uuid(),
                discountId,
                orderId,
                cart.customer_email.toLowerCase(),
                discountAmountCents,
              ]
            );
          }
        }
      }

      // Create order items & update inventory
      for (const item of items) {
        await db.run(
          `INSERT INTO order_items (id, order_id, sku, title, qty, unit_price_cents) VALUES (?, ?, ?, ?, ?, ?)`,
          [uuid(), orderId, item.sku, item.title, item.qty, item.unit_price_cents]
        );

        await db.run(
          `UPDATE inventory SET reserved = reserved - ?, on_hand = on_hand - ?, updated_at = ? WHERE sku = ?`,
          [item.qty, item.qty, now(), item.sku]
        );

        await db.run(
          `INSERT INTO inventory_logs (id, sku, delta, reason) VALUES (?, ?, ?, 'sale')`,
          [uuid(), item.sku, -item.qty]
        );
      }

      // Update cart status
      await db.run(`UPDATE carts SET status = 'expired', updated_at = ? WHERE id = ?`, [
        now(),
        cartId,
      ]);

      // Dispatch order.created webhook
      const orderItems = await db.query<any>(`SELECT * FROM order_items WHERE order_id = ?`, [
        orderId,
      ]);
      await dispatchWebhooks(c.var.db, c.executionCtx, 'order.created', {
        order: {
          id: orderId,
          number: orderNumber,
          status: 'paid',
          customer_email: customerEmail,
          customer_id: customerId,
          shipping: {
            name: shippingName,
            phone: shippingPhone,
            address: shippingAddress,
          },
          amounts: {
            subtotal_cents: subtotalCents,
            tax_cents: 0,
            shipping_cents: 0,
            total_cents: paymentData.amount ?? 0,
            currency: cart.currency,
          },
          items: orderItems.map((i: any) => ({
            sku: i.sku,
            title: i.title,
            qty: i.qty,
            unit_price_cents: i.unit_price_cents,
          })),
          moneroo: {
            payment_id: paymentData.id,
          },
        },
      });
    } else if (paymentData.metadata?.ucp_checkout_session_id) {
      await handleUCPMonerooWebhook(db, paymentData.id, paymentData);
    }
  }

  // Log event
  await db.run(
    `INSERT INTO events (id, moneroo_event_id, type, payload) VALUES (?, ?, ?, ?)`,
    [uuid(), event.id, event.type, JSON.stringify(event.data)]
  );

  return c.json({ ok: true });
});

// Helper function for timing-safe comparison
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const bufferA = new TextEncoder().encode(a);
  const bufferB = new TextEncoder().encode(b);
  let result = 0;
  for (let i = 0; i < bufferA.length; i++) {
    result |= bufferA[i] ^ bufferB[i];
  }
  return result === 0;
}
