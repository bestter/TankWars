// Local-only smoke: real Cloudflare primitive and real Worker WebSocket route.
// Start `npm run worker:dev -- --local` first. Never print invitation credentials.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

const bundle = await build({
  stdin: { contents: `import { tokenMatches } from './worker/src/tokenComparison.ts';
    export default { fetch() {
      const tests = [tokenMatches('synthetic', 'synthetic'),
        !tokenMatches('Synthetic', 'synthetic'), !tokenMatches('synthetiC', 'synthetic'),
        !tokenMatches('synthEtic', 'synthetic'), !tokenMatches('', 'synthetic'),
        !tokenMatches('long-synthetic', 'synthetic'), !tokenMatches('é', 'synthetic'),
        !tokenMatches('synthetic', undefined), !tokenMatches('synthetic', '')];
      return Response.json({ passed: tests.every(Boolean), cases: tests.length });
    } };`, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'esm', platform: 'browser',
});
const runtime = new Miniflare({ workers: [{ config: { name: 'token-comparison-smoke',
  compatibilityDate: '2026-06-16', manifest: { mainModule: 'index.js', modulesRoot: '/',
    modules: { 'index.js': { type: 'esm', contents: bundle.outputFiles[0].text } } } } }] });
try {
  const result = await (await runtime.dispatchFetch('http://local.test/')).json();
  assert.equal(result.passed, true);
  console.log(`workerd primitive: ${result.cases} cases passed`);
} finally { await runtime.dispose(); }

const base = 'http://127.0.0.1:8787';
const localHeaders = { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' };
const health = await fetch(`${base}/api/health`);
if (!health.ok) throw new Error('Local Worker health check failed');
const { protocolVersion, minimumClientProtocolVersion } = await health.json();
assert.equal(protocolVersion, 10);
assert.equal(minimumClientProtocolVersion, 10);
// The host names their seat at creation; the AI name is generated (#491).
const response = await fetch(`${base}/api/rooms`, { method: 'POST',
  headers: localHeaders,
  body: JSON.stringify({
    numPlayers: 3,
    slots: [{ type: 'human', name: 'Smoke' }, { type: 'human' }, { type: 'ai' }],
    freeWeapons: true,
  }),
});
assert.equal(response.status, 200);
if (!response.ok) throw new Error('Local room creation failed');
const room = await response.json();
assert.equal(room.freeWeapons, true);
assert.equal(room.freeAdvisor, true);
assert.deepEqual(room.slots.map((slot) => slot.name), ['Smoke', undefined, 'Simple']);
const getToken = (slot) => new URL(room.slots[slot].url).searchParams.get('token');
const inviteStatus = (roomId, slot, token) => fetch(`${base}/api/rooms/${roomId}/join`, {
  method: 'POST', headers: localHeaders, body: JSON.stringify({ slot, token }),
});
// Five room requests per minute: creation plus these four lookups (#491 keeps that budget).
const settings = await inviteStatus(room.roomId, 0, getToken(0));
assert.equal(settings.status, 200);
assert.deepEqual(await settings.json(), {
  ok: true, numPlayers: 3, freeWeapons: true, freeAdvisor: true, color: room.slots[0].color,
  reservedName: 'Smoke', takenNames: ['Smoke', 'Simple'],
});
assert.equal((await inviteStatus(crypto.randomUUID(), 1, getToken(1))).status, 404);
assert.equal((await inviteStatus(room.roomId, 2, getToken(1))).status, 400);
assert.equal((await inviteStatus(room.roomId, 1, 'invalid')).status, 403);
console.log('Worker invitations: authenticated settings, reserved names and 404/400/403 verified');
const token = getToken(0);
const path = `${base}/api/rooms/${room.roomId}/ws?protocolVersion=${protocolVersion}&slot=0&token=`;
const socket = new WebSocket(path.replace('http:', 'ws:') + encodeURIComponent(token) + '&name=Smoke');
try {
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('Valid local WebSocket rejected')), { once: true });
  });
  await Promise.all(['', 'x', token + 'long', 'é', 'X' + token.slice(1),
    token.slice(0, 10) + 'X' + token.slice(11), token.slice(0, -1) + 'X'].map(async bad => {
    const status = await new Promise((resolve, reject) => {
      const req = request(path + encodeURIComponent(bad), { headers: { Upgrade: 'websocket', Connection: 'Upgrade' } }, res => {
        res.resume(); resolve(res.statusCode);
      });
      req.on('upgrade', (_res, connection) => { connection.destroy(); reject(new Error('Invalid token accepted')); });
      req.on('error', reject); req.end();
    });
    assert.equal(status, bad === '' ? 400 : 403);
    assert.equal(socket.readyState, WebSocket.OPEN);
  }));
  console.log('Worker route: valid connection accepted; 7 refusals preserve its socket');
} finally { socket.close(); }
