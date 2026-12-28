import { money } from './format.js';
import { describeError } from './log.js';
import { addressLines } from './orders.js';

function orderEmail(order) {
  const { shipping } = order;
  const text = [
    order.test && 'This is a test order. No real money was taken.\n',
    'SHIP TO',
    ...(order.address ? addressLines(order.address) : ['No address was found. Check the payment in Stripe.']),
    order.phone && `Phone: ${order.phone}`,
    order.email && `Email: ${order.email}`,
    '\nITEMS',
    ...(order.items.length
      ? order.items.map((i) => `${i.name}${i.catalog_no ? ` (${i.catalog_no})` : ''}`) : [order.names]),
    '\nSHIPPING THE BUYER PAID FOR',
    shipping.service,
    shipping.box && `Box: ${shipping.box}`,
    shipping.weight && `Packed weight: ${shipping.weight}`,
    `\nTotal paid: ${money(order.total_cents)}`,
    order.site && `\nSee all orders: ${order.site}/admin/orders`,
  ].filter(Boolean).join('\n');
  return { subject: `${order.test ? 'TEST ' : ''}New order #${order.id}: ${order.names}`.slice(0, 200), text };
}

/** Emails the shop owner about new orders, through Resend. */
export function createAlerts({ orders, apiKey, to, baseUrl = 'https://api.resend.com' }) {
  const enabled = Boolean(apiKey && to);

  async function send(order) {
    const res = await fetch(`${baseUrl}/emails`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        'idempotency-key': `order-${order.session_id}`, // a repeat is not sent twice
      },
      body: JSON.stringify({
        from: 'Rock shop orders <onboarding@resend.dev>',
        to: [to],
        ...(order.email && { reply_to: order.email }),
        ...orderEmail(order),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const { message = '' } = await res.json().catch(() => ({}));
      throw new Error(`Resend answered ${res.status}: ${message}`.slice(0, 500));
    }
  }

  let queue = Promise.resolve();
  return {
    enabled,
    /** Sends every email still owed. One that fails is tried again at the next check. */
    sendPending() {
      if (!enabled) return Promise.resolve();
      queue = queue.then(async () => {
        for (const order of await orders.unannounced()) {
          try {
            await send(order);
            await orders.announced(order.id);
          } catch (err) {
            const reason = err.message || String(err);
            // Tried every two minutes, so only log a reason once.
            if (reason !== order.email_error) {
              console.error(`The email about order ${order.id} was not sent:`, describeError(err));
              await orders.emailFailed(order.id, reason);
            }
          }
        }
      }).catch((err) => console.error('Order emails failed:', describeError(err)));
      return queue;
    },
  };
}
