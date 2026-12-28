// A small stand-in for Stripe's API, so the tests use the real Stripe library without an account.
import http from 'node:http';

export async function startFakeStripe() {
  const sessions = new Map();
  const created = [];
  const prices = {
    price_good: { id: 'price_good', active: true, type: 'one_time', currency: 'usd', unit_amount: 4500 },
    price_monthly: { id: 'price_monthly', active: true, type: 'recurring', currency: 'usd', unit_amount: 4500 },
  };
  const products = { prod_good: { id: 'prod_good', active: true, default_price: prices.price_good } };

  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const reply = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const missing = () => reply(404, { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such object' } });
    const [, , kind, a, b, c] = req.url.split('?')[0].split('/');
    if (kind === 'prices') return prices[a] ? reply(200, prices[a]) : missing();
    if (kind === 'products') return products[a] ? reply(200, products[a]) : missing();
    if (kind === 'checkout' && !b) {
      const form = Object.fromEntries(new URLSearchParams(body));
      const id = `cs_test_${created.push(form)}`;
      sessions.set(id, { id, status: 'open', url: `https://checkout.stripe.com/c/pay/${id}`,
        metadata: { specimen_id: form['metadata[specimen_id]'], specimen: form['metadata[specimen]'] } });
      return reply(200, sessions.get(id));
    }
    const session = sessions.get(b);
    if (!session) return missing();
    if (c === 'expire') {
      if (session.status !== 'open') return reply(400, { error: { type: 'invalid_request_error', message: 'Not open' } });
      session.status = 'expired';
    }
    return reply(200, session);
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return {
    sessions, created,
    options: { host: '127.0.0.1', port: server.address().port, protocol: 'http' },
    close: () => { server.close(); server.closeAllConnections(); },
  };
}
