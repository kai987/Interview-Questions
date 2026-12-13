import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, SignJWT } from 'jose';
import { serveAudio } from '../workers/audio/index.js';

const pair = await generateKeyPair('ES256');
const user = '11111111-1111-4111-8111-111111111111';
const site = 'https://kai987.github.io';
const file = 'q42-' + 'a'.repeat(64) + '-' + 'b'.repeat(64) + '.mp3';
const url = 'https://audio.example/audio/demo/' + file;

function sign(overrides = {}, key = pair.privateKey) {
  return new SignJWT({
    iss: 'https://qxekaaxgsugcneeumjzi.supabase.co/auth/v1',
    sub: user, aud: 'authenticated', role: 'authenticated', ...overrides
  }).setProtectedHeader({ alg: 'ES256' }).setIssuedAt().setExpirationTime(overrides.exp ?? '3m').sign(key);
}

async function request({ token, target = url, origin = site, method = 'GET', bucket = {} } = {}) {
  const headers = { Origin: origin };
  if (token) headers.Authorization = 'Bearer ' + token;
  return serveAudio(new Request(target, { method, headers }), { AUDIO: bucket }, pair.publicKey);
}

test('R2 uses verified subject and exact filenames, with no shared cache', async () => {
  const token = await sign();
  const names = [file, 'q42-' + 'a'.repeat(64) + '.mp3', 'q42.mp3'];
  for (const name of names) {
    const target = 'https://audio.example/audio/demo/' + name;
    const bucket = {
      get(key) {
        assert.equal(key, user + '/demo/' + name);
        return { size: 3, body: new Uint8Array([1, 2, 3]) };
      },
      head: () => ({ size: 3 })
    };
    const response = await request({ target, token, bucket });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), site);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(response.headers.get('Content-Type'), 'audio/mpeg');
    assert.deepEqual(Array.from(new Uint8Array(await response.arrayBuffer())), [1, 2, 3]);
    const head = await request({ target, token, bucket, method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.body, null);
  }
});

test('invalid tokens, wrong audiences and foreign issuers never reach storage', async () => {
  let reads = 0;
  const bucket = { get() { reads++; } };
  for (const token of [undefined, 'bad', await sign({ exp: 1 }), await sign({ iss: 'https://other.test' }),
    await sign({ aud: 'public' }), await sign({}, (await generateKeyPair('ES256')).privateKey)]) {
    assert.equal((await request({ token, bucket })).status, 401);
  }
  for (const claim of [{ role: 'anon' }, { is_anonymous: true }, { sub: '../someone' }]) {
    assert.equal((await request({ token: await sign(claim), bucket })).status, 403);
  }
  assert.equal(reads, 0);
});

test('CORS preflight and read-only paths are constrained and there is no cross-user fallback', async () => {
  const token = await sign();
  const preflight = await request({ method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Headers'), 'Authorization');
  assert.equal((await request({ token, origin: site + '.example' })).status, 403);
  assert.equal((await request({ token, method: 'PUT' })).status, 405);
  for (const path of ['other/demo/' + file, 'demo%2Fother/' + file, 'demo/file.txt', 'demo/' + file + '?user=other']) {
    assert.equal((await request({ token, target: 'https://audio.example/audio/' + path })).status, 404);
  }
  const other = '22222222-2222-4222-8222-222222222222';
  const reads = [];
  const missing = await request({ token: await sign({ sub: other }), bucket: { get(key) { reads.push(key); return null; } } });
  assert.equal(missing.status, 404);
  assert.deepEqual(reads, [other + '/demo/' + file]);
});
