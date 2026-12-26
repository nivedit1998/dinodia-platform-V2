import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const guard = new URL('../scripts/stage1_loopback_guard.mjs', import.meta.url).href;

function probe(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopback-guard-'));
  const log = path.join(dir, 'outbound.log');
  try {
    const result = spawnSync(process.execPath, ['--import', guard, '--input-type=module', '-e', `
      import net from 'node:net'; import tls from 'node:tls'; import http from 'node:http'; import https from 'node:https';
      const outcome = (start) => new Promise((resolve) => {
        try { const s = start(); s.on('error', (e) => resolve(e.message)); s.on('connect', () => { s.destroy(); resolve('connected'); }); }
        catch (e) { resolve(e.message); }
      });
      ${body}`], { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, STAGE1_OUTBOUND_TARGET_LOG: log }, cwd: fileURLToPath(new URL('..', import.meta.url)) });
    assert.equal(result.status, 0, result.stderr);
    return { results: JSON.parse(result.stdout), log: fs.readFileSync(log, 'utf8') };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('loopback guard blocks every outbound connection style before DNS', () => {
  const { results, log } = probe(`
    const h = 'guard-check.invalid';
    console.log(JSON.stringify([
      await outcome(() => net.connect({ host: h, port: 443 })),
      await outcome(() => net.connect(443, h)),
      await outcome(() => new net.Socket().connect(443, h)),
      await outcome(() => tls.connect({ host: h, port: 443 })),
      await outcome(() => http.get('http://' + h)),
      await outcome(() => https.get('https://' + h)),
      await outcome(() => net.connect('/tmp/guard-check.sock')),
    ]));`);
  assert.equal(results.length, 7);
  for (const message of results) assert.match(message, /egress is restricted to loopback/);
  assert.doesNotMatch(log, /ALLOWED/);
  assert.equal(log.match(/DENIED\tguard-check\.invalid/g).length, 6);
});

test('loopback guard still allows local connections', () => {
  const { results } = probe(`
    const server = net.createServer((c) => c.end()); await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    console.log(JSON.stringify([await outcome(() => net.connect({ host: '127.0.0.1', port })), await outcome(() => net.connect(port, '127.0.0.1'))]));
    server.close();`);
  assert.deepEqual(results, ['connected', 'connected']);
});
