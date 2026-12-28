// A small stand-in for Stripe's API, so the tests use the real Stripe library without an account.
import http from 'node:http';

// What the site sends, checked against the Checkout Session parameters in the installed library.
const KNOWN = new Set(['mode', 'allowed_payment_method_types', 'line_items', 'phone_number_collection',
  'expires_at', 'success_url', 'cancel_url', 'metadata', 'payment_intent_data']);

/** Gathers "metadata[a]=1" style fields into { a: '1' }. */
const group = (form, prefix) => Object.fromEntries(Object.entries(form)
  .filter(([k]) => k.startsWith(`${prefix}[`)).map(([k, v]) => [k.slice(prefix.length + 1, -1), v]));

export async function startFakeStripe() {
  const fake = { error: null };
  const sessions = new Map();
  const created = [];

  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const reply = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const missing = () => reply(404, { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such object' } });
    const [, , kind, , b, c] = req.url.split('?')[0].split('/');
    const params = new URLSearchParams(req.url.split('?')[1]);
    const show = (session, expanded) => ({
      ...session, payment_status: session.status === 'complete' ? 'paid' : 'unpaid',
      payment_intent: expanded ? session.payment_intent : session.payment_intent.id,
    });
    if (kind === 'checkout' && !b && req.method === 'GET') {
      const data = [...sessions.values()].filter((s) => s.status === params.get('status')).reverse();
      return reply(200, { object: 'list', url: '/v1/checkout/sessions', has_more: false,
        data: data.map((s) => show(s, params.get('expand[0]') === 'data.payment_intent')) });
    }
    if (kind === 'checkout' && !b) {
      const form = Object.fromEntries(new URLSearchParams(body));
      // Like Stripe, refuse anything that is not a known part of the request.
      const unknown = Object.keys(form).find((name) => !KNOWN.has(name.split('[')[0]));
      const error = fake.error || (unknown && { type: 'invalid_request_error', code: 'parameter_unknown', param: unknown,
        message: `Received unknown parameter: ${unknown}` });
      if (error) return reply(400, { error });
      const id = `cs_test_${created.push(form)}`;
      sessions.set(id, { id, status: 'open', url: `https://checkout.stripe.com/c/pay/${id}`,
        created: Math.floor(Date.now() / 1000), livemode: false, success_url: form.success_url,
        customer_details: { email: 'bo@example.com', phone: '+15555550100' },
        amount_total: [0, 1, 2].reduce((sum, i) => sum + Number(form[`line_items[${i}][price_data][unit_amount]`] || 0), 0),
        metadata: group(form, 'metadata'),
        payment_intent: { id: `pi_${created.length}`, shipping: {
          name: form['payment_intent_data[shipping][name]'],
          address: group(form, 'payment_intent_data[shipping][address]'),
        } } });
      return reply(200, show(sessions.get(id)));
    }
    const session = sessions.get(b);
    if (!session) return missing();
    if (c === 'expire') {
      if (session.status !== 'open') return reply(400, { error: { type: 'invalid_request_error', message: 'Not open' } });
      session.status = 'expired';
    }
    return reply(200, show(session, params.get('expand[0]') === 'payment_intent'));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return Object.assign(fake, {
    sessions, created,
    options: { host: '127.0.0.1', port: server.address().port, protocol: 'http' },
    close: () => { server.close(); server.closeAllConnections(); },
  });
}
