const crypto = require('crypto');

/**
 * The owner's Supabase function that holds the AI keys and a small storage. Vercel gives every
 * request a short-lived signed token; that token is all the function needs, so no key is kept here.
 * While APPS_AI_URL is not set, the AI and sharing features stay hidden.
 */
const isEnabled = () => Boolean(process.env.APPS_AI_URL);

/** An error whose message may be shown to the visitor. */
function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

async function callService(req, body, busyMessage = 'The server is busy right now. Please try again in a minute.') {
  let response;
  try {
    response = await fetch(process.env.APPS_AI_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${req.headers['x-vercel-oidc-token']}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90000)
    });
    if (response.ok) return await response.json();
  } catch (err) {
    console.error('Service call failed:', err.message);
    throw failure(503, busyMessage);
  }
  if (response.status === 404) return null;
  console.error('Service answered', response.status);
  // The storage explains itself when the links of the day are used up (429) or it is full (507)
  if (body.op && [429, 507].includes(response.status)) {
    const answer = await response.json().catch(() => null);
    const message = typeof answer?.error === 'string' && answer.error.trim();
    if (message) throw failure(response.status, message.slice(0, 200));
  }
  throw failure(503, busyMessage);
}

/** Counts one use of `name` today, or throws `message` when `max` is used up. */
async function useUp(req, name, max, message) {
  const answer = await callService(req, { op: 'limit', key: name, max });
  if (answer?.allowed !== true) throw failure(429, message);
}

/** Stands for a visitor for one day. The address itself is never stored or sent. */
function visitorId(req) {
  // Vercel sets this header itself, so a visitor cannot pick another address
  const address = (process.env.VERCEL && req.get('x-real-ip')) || req.socket.remoteAddress;
  const day = new Date().toISOString().slice(0, 10);
  // Keyed, because a plain hash of an IP address can be undone by trying all of them
  return crypto.createHmac('sha256', process.env.RENDER_ACCESS_KEY || 'html-to-mp4').update(`${day} ${address}`).digest('hex').slice(0, 32);
}

module.exports = { isEnabled, failure, callService, useUp, visitorId };
