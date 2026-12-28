// A small stand-in for Resend's API, which keeps the emails it was given.
import http from 'node:http';

export async function startFakeResend() {
  const fake = { emails: [], refuse: false };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (!fake.refuse) fake.emails.push({ auth: req.headers.authorization, key: req.headers['idempotency-key'], ...JSON.parse(body) });
    res.writeHead(fake.refuse ? 403 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(fake.refuse ? { message: 'You can only send testing emails to your own email address.' } : { id: 'x' }));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return Object.assign(fake, {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => { server.close(); server.closeAllConnections(); },
  });
}
