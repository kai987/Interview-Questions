import { createRemoteJWKSet, jwtVerify, errors } from 'jose';

const issuer = 'https://qxekaaxgsugcneeumjzi.supabase.co/auth/v1';
const keys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks.json'), {
  timeoutDuration: 5000
});
const site = 'https://kai987.github.io';
const local = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?$/;
const pathPattern = /^\/audio\/([A-Za-z0-9_-]+\/q[1-9]\d*(?:-[a-f0-9]{64}){0,2}\.mp3)$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

// Only the verified token determines the user's R2 prefix. The client supplies
// the set and filename, never an account, bucket, upstream URL or signing key.
export async function serveAudio(request, env, keySet = keys) {
  const origin = request.headers.get('Origin');
  const headers = new Headers({
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Origin'
  });
  const reply = (status, body = null) => new Response(body, { status, headers });
  if (origin && origin !== site && !local.test(origin)) return reply(403);
  if (origin) headers.set('Access-Control-Allow-Origin', origin);
  const url = new URL(request.url);
  const match = pathPattern.exec(url.pathname);
  if (!match || url.search) return reply(404);
  if (request.method === 'OPTIONS') {
    headers.set('Access-Control-Allow-Methods', 'GET, HEAD');
    headers.set('Access-Control-Allow-Headers', 'Authorization');
    headers.set('Access-Control-Max-Age', '3600');
    return reply(204);
  }
  if (!['GET', 'HEAD'].includes(request.method)) return reply(405);
  const auth = /^Bearer ([^\s]+)$/i.exec(request.headers.get('Authorization') || '');
  if (!auth) return reply(401);
  let user;
  try {
    const { payload } = await jwtVerify(auth[1], keySet, {
      issuer, audience: 'authenticated', algorithms: ['ES256'],
      requiredClaims: ['sub', 'exp', 'iat', 'role']
    });
    if (!uuid.test(payload.sub) || payload.role !== 'authenticated' || payload.is_anonymous) return reply(403);
    user = payload.sub;
  } catch (err) {
    if (err instanceof errors.JWKSTimeout || !(err instanceof errors.JOSEError)) return reply(503);
    return reply(401);
  }
  const key = user + '/' + match[1];
  try {
    const object = request.method === 'HEAD' ? await env.AUDIO.head(key) : await env.AUDIO.get(key);
    if (!object) return reply(404);
    headers.set('Content-Type', 'audio/mpeg');
    headers.set('Content-Length', String(object.size));
    return reply(200, object.body);
  } catch {
    return reply(503);
  }
}

export default {
  fetch(request, env) {
    return serveAudio(request, env);
  }
};
