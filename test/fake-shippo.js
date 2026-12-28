// A small stand-in for Shippo's API, which records what it was asked.
import http from 'node:http';

export async function startFakeShippo() {
  const requests = [];
  const rate = (provider, name, token, amount, days, extra = {}) => ({
    object_id: `rate_${requests.length}_${token}`, provider, amount, currency: 'USD', estimated_days: days,
    duration_terms: '', servicelevel: { name, token }, ...extra,
  });
  const fake = { requests, status: 201, none: false };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const shipment = JSON.parse(body);
    requests.push({ url: req.url, key: req.headers.authorization, ...shipment });
    const rates = shipment.parcels[0].template
      ? [rate('USPS', 'Priority Mail', 'usps_priority', '10.40', 2),
        rate('USPS', 'Priority Mail Express', 'usps_priority_express', '1.00', 1)]
      : [rate('UPS', 'Ground', 'ups_ground', '14.25', 4), rate('USPS', 'Priority Mail', 'usps_priority', '12.10', 2),
        rate('USPS', 'Ground Advantage', 'usps_ground_advantage', '8.05', null, { duration_terms: 'Delivery in 2 to 5 days' }),
        rate('UPS', 'Next Day Air', 'ups_next_day_air', '61.00', 1), rate('DHL', 'Odd', 'odd', '1.00', 1, { currency: 'EUR' })];
    res.writeHead(fake.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ rates: fake.none ? [] : rates, messages: [{ source: 'USPS', text: 'test' }] }));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return Object.assign(fake, {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => { server.close(); server.closeAllConnections(); },
  });
}
