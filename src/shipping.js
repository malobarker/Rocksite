import { packOrder } from './packing.js';

const OPTIONS_SHOWN = 3;

export const STATES = ['AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA', 'HI', 'ID', 'IL',
  'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM',
  'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI',
  'WY', 'PR', 'GU', 'VI', 'AS', 'MP', 'AA', 'AE', 'AP'];

/** Reads a US address from a form. Field names start with the prefix. */
export function parseAddress(body = {}, prefix = '') {
  const read = (field, max) => (typeof body[prefix + field] === 'string'
    ? body[prefix + field].trim().slice(0, max) : '');
  const address = {
    name: read('name', 100), street1: read('street1', 100), street2: read('street2', 100),
    city: read('city', 100), state: read('state', 2), zip: read('zip', 10),
  };
  const errors = [];
  if (!address.name) errors.push('Enter a name.');
  if (!address.street1) errors.push('Enter a street address.');
  if (!address.city) errors.push('Enter a city.');
  if (!STATES.includes(address.state)) errors.push('Choose a state.');
  if (!/^\d{5}(-\d{4})?$/.test(address.zip)) errors.push('Enter a ZIP code, such as 85001.');
  return { address, errors };
}

function deliveryText({ estimated_days: days, duration_terms: terms }) {
  if (days) return `About ${days} ${days === 1 ? 'day' : 'days'}`;
  return terms || 'The carrier gave no delivery time';
}

function toOption(rate, boxName, handlingCents) {
  const service = rate.servicelevel?.name || '';
  const name = service.toLowerCase().startsWith(rate.provider.toLowerCase())
    ? service : `${rate.provider} ${service}`.trim();
  const shippingCents = Math.round(Number(rate.amount) * 100);
  return {
    name, box: boxName, delivery: deliveryText(rate), rate_id: rate.object_id,
    shipping_cents: shippingCents, handling_cents: handlingCents, cents: shippingCents + handlingCents,
  };
}

/** Gets shipping prices from Shippo. */
export function createShipping({ apiKey, baseUrl = 'https://api.goshippo.com' }) {
  async function ratesFor(parcel, from, to) {
    const res = await fetch(`${baseUrl}/shipments/`, {
      method: 'POST',
      headers: { authorization: `ShippoToken ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        address_from: { ...from, country: 'US' },
        address_to: { ...to, country: 'US' },
        parcels: [parcel],
        async: false,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`Shippo answered ${res.status}`);
    const { rates = [], messages = [] } = await res.json();
    if (!rates.length) {
      console.error('Shippo returned no rates:', messages.map((m) => `${m.source}: ${m.text}`).join(' | ').slice(0, 1000));
    }
    return rates.filter((r) => r.currency === 'USD' && Number(r.amount) > 0);
  }

  return {
    enabled: Boolean(apiKey),

    /** The cheapest ways to send all the specimens in one box, each with the handling fee added. */
    async quote(specimens, { from, to, handlingCents }) {
      const { box, ounces, flatRate } = packOrder(specimens);
      const weight = { weight: String(ounces), mass_unit: 'oz' };
      const [length, width, height] = box.map(String);
      const requests = [
        ratesFor({ length, width, height, distance_unit: 'in', ...weight }, from, to)
          .then((rates) => rates.map((r) => toOption(r, '', handlingCents))),
      ];
      if (flatRate) {
        requests.push(ratesFor({ template: flatRate.template, ...weight }, from, to)
          // Flat rate boxes may only be sent by Priority Mail.
          .then((rates) => rates.filter((r) => r.servicelevel?.token === 'usps_priority')
            .map((r) => toOption(r, flatRate.name, handlingCents))));
      }
      const results = await Promise.allSettled(requests);
      const failed = results.filter((r) => r.status === 'rejected');
      failed.forEach((r) => console.error('Shipping prices failed:', r.reason.message));
      if (failed.length === results.length) throw new Error('Shippo could not be reached');

      const options = results.flatMap((r) => r.value || [])
        .sort((a, b) => a.cents - b.cents).slice(0, OPTIONS_SHOWN);
      return { box, ounces, options };
    },
  };
}
