/** Hides Stripe, Shippo and Resend keys, including ones Stripe has already partly masked. */
const hideKeys = (text) => String(text)
  .replace(/\b(?:sk|rk|pk|re|whsec|shippo)_[\w*.…-]+/g, '[key hidden]')
  .replace(/\b(Bearer|ShippoToken)\s+\S+/gi, '$1 [key hidden]');

/** An error as text for the logs: everything Stripe says about it, and never a key. */
export function describeError(err) {
  if (!err?.type?.startsWith('Stripe')) return hideKeys(err?.stack || err);
  const details = {
    type: err.type, code: err.code, param: err.param, decline_code: err.decline_code,
    status: err.statusCode, request: err.requestId, help: err.doc_url,
  };
  const extra = Object.entries(details).filter(([, value]) => value).map(([k, value]) => `${k}=${value}`);
  // One line, because Railway shows each line as a separate log entry.
  return hideKeys(`${err.message} (${extra.join(', ')})`).replace(/\s*\n\s*/g, ' ');
}
