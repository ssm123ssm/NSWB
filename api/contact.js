const MAX_BODY_BYTES = 16 * 1024;
const WINDOW_MS = 10 * 60 * 1000;
const MAX_REQUESTS = 5;
const hits = new Map();

function allow(ip, now = Date.now()) {
  const cutoff = now - WINDOW_MS;
  const recent = (hits.get(ip) || []).filter(time => time > cutoff);
  if (hits.size > 5000) {
    for (const [key, times] of hits) {
      if (times.every(time => time <= cutoff)) hits.delete(key);
    }
  }
  if (recent.length >= MAX_REQUESTS) return false;
  hits.set(ip, [...recent, now]);
  return true;
}

const fieldLimits = { name: 120, email: 254, subject: 120, message: 4000 };

module.exports = async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return response.status(405).json({ error: 'Method not allowed.' });
  }
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) {
    return response.status(413).json({ error: 'That message is too long.' });
  }
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    return response.status(415).json({ error: 'Expected JSON.' });
  }

  const ip = request.headers['x-forwarded-for']?.split(',')[0].trim() ||
    request.socket.remoteAddress || 'unknown';
  if (!allow(ip)) {
    return response.status(429).json({ error: 'Too many messages. Please try again later.' });
  }

  let body;
  try {
    body = request.body;
    if (typeof body === 'string') body = JSON.parse(body);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    if (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES) {
      return response.status(413).json({ error: 'That message is too long.' });
    }
  } catch {
    return response.status(400).json({ error: 'Invalid JSON body.' });
  }

  if (body.company) return response.status(200).json({ ok: true });

  const submission = {};
  for (const [field, limit] of Object.entries(fieldLimits)) {
    const value = typeof body[field] === 'string' ? body[field].trim() : '';
    if (!value || value.length > limit) {
      return response.status(400).json({ error: `Invalid ${field}.` });
    }
    submission[field] = value;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(submission.email)) {
    return response.status(400).json({ error: 'That email address does not look valid.' });
  }

  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.CONTACT_FROM_EMAIL;
  const to = process.env.CONTACT_TO_EMAIL || 'hello@neurasense.io';
  if (!apiKey || !from) {
    console.error('[contact] Email delivery is not configured.');
    return response.status(503).json({ error: 'Contact delivery is unavailable.' });
  }

  const { name, email, subject, message } = submission;
  const text = [
    `Name: ${name}`,
    `Email: ${email}`,
    `Subject: ${subject}`,
    `Received: ${new Date().toISOString()}`,
    '',
    message
  ].join('\n');

  try {
    const result = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: [to],
        subject: `[${subject}] ${name}`,
        text,
        reply_to: email
      }),
      signal: AbortSignal.timeout(8000)
    });
    if (!result.ok) {
      console.error('[contact] Resend rejected delivery', result.status);
      return response.status(502).json({ error: 'Could not deliver the message.' });
    }
    const receipt = await result.json();
    if (!receipt.id) throw new Error('Missing delivery ID');
    console.info('[contact] Resend accepted email', receipt.id);
    return response.status(200).json({ ok: true });
  } catch {
    console.error('[contact] Email delivery failed.');
    return response.status(502).json({ error: 'Could not deliver the message.' });
  }
};
