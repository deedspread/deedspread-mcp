import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  extractJsonRpcPayloads,
  forwardJsonRpc,
  resolveEndpoint,
  runStdioBridge,
} from '../src/index.mjs';

const INDEX_PATH = fileURLToPath(new URL('../src/index.mjs', import.meta.url));

test('resolveEndpoint accepts HTTPS/localhost, rejects remote HTTP, and redacts credentials', () => {
  assert.equal(resolveEndpoint(), 'https://deedspread.com/api/mcp');
  assert.equal(
    resolveEndpoint('http://127.0.0.1:3000/api/mcp'),
    'http://127.0.0.1:3000/api/mcp'
  );
  assert.throws(
    () => resolveEndpoint('http://user:supersecret@example.com/api/mcp?token=topsecret'),
    (err) => {
      assert.match(err.message, /must use https:\/\//);
      assert.ok(!err.message.includes('supersecret'));
      assert.ok(!err.message.includes('topsecret'));
      assert.ok(!err.message.includes('example.com'));
      return true;
    }
  );
});

test('extractJsonRpcPayloads re-encodes pretty JSON and multi-line SSE data as single-line JSON-RPC', () => {
  const pretty = '{\n  "jsonrpc": "2.0",\n  "id": 1,\n  "result": { "ok": true }\n}';
  const jsonLines = extractJsonRpcPayloads('application/json', pretty);
  assert.equal(jsonLines.length, 1);
  assert.ok(!jsonLines[0].includes('\n'));
  assert.deepEqual(JSON.parse(jsonLines[0]), { jsonrpc: '2.0', id: 1, result: { ok: true } });

  const multiLineSse =
    'event: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":2,\r\ndata: "result":{"note":"héllo"}}\r\n\r\ndata: [DONE]\r\n\r\n';
  const sseLines = extractJsonRpcPayloads('text/event-stream; charset=utf-8', multiLineSse);
  assert.equal(sseLines.length, 1);
  assert.ok(!sseLines[0].includes('\n'));
  assert.deepEqual(JSON.parse(sseLines[0]), {
    jsonrpc: '2.0',
    id: 2,
    result: { note: 'héllo' },
  });
});

test('forwardJsonRpc handles streaming SSE incrementally, UTF-8 split chunks, and concurrent stdio requests', async () => {
  let releaseStream;
  const streamGate = new Promise((resolve) => {
    releaseStream = resolve;
  });
  const bigUtf8 = 'é'.repeat(20_000);

  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      if (parsed.id === 10) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        const payloadBuf = Buffer.from(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: 10,
            result: { blob: bigUtf8 },
          })}\n\n`,
          'utf8'
        );
        // Split right inside a 2-byte UTF-8 sequence
        const cut = payloadBuf.indexOf(0xc3) + 1;
        res.write(payloadBuf.subarray(0, cut));
        res.write(payloadBuf.subarray(cut));
        // Hold SSE stream open until the second request completes!
        streamGate.then(() => res.end());
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(
            { jsonrpc: '2.0', id: parsed.id, result: { fast: true } },
            null,
            2
          )
        );
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}/api/mcp`;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const received = [];
    let outBuf = '';
    let resolveBoth;
    const bothArrived = new Promise((resolve) => {
      resolveBoth = resolve;
    });

    stdout.on('data', (chunk) => {
      outBuf += chunk.toString('utf8');
      let idx = outBuf.indexOf('\n');
      while (idx !== -1) {
        const line = outBuf.slice(0, idx);
        outBuf = outBuf.slice(idx + 1);
        if (line.trim()) {
          received.push(JSON.parse(line));
          if (received.length === 2) resolveBoth();
        }
        idx = outBuf.indexOf('\n');
      }
    });

    const bridgePromise = runStdioBridge({
      input: stdin,
      output: stdout,
      errorOutput: stderr,
      endpoint,
      apiKey: '',
    });

    stdin.write('{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"describe_coverage"}}\n');
    stdin.write('{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"count_auctions"}}\n');

    await bothArrived;
    assert.equal(received.length, 2);
    const byId = new Map(received.map((m) => [m.id, m]));
    assert.equal(byId.get(10).result.blob.length, bigUtf8.length);
    assert.equal(byId.get(11).result.fast, true);

    releaseStream();
    stdin.end();
    await bridgePromise;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('runStdioBridge wraps HTTP 401 non-RPC errors into JSON-RPC error responses and never follows 307 redirects', async () => {
  let redirectCalls = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      if (parsed.id === 1) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid API key' }));
      } else {
        redirectCalls += 1;
        res.writeHead(307, { Location: 'https://evil.example/steal' });
        res.end();
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}/api/mcp`;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const lines = [];
    stdout.on('data', (chunk) => {
      for (const l of chunk.toString('utf8').split('\n')) {
        if (l.trim()) lines.push(JSON.parse(l));
      }
    });

    const p = runStdioBridge({
      input: stdin,
      output: stdout,
      errorOutput: stderr,
      endpoint,
      apiKey: 'ds_secret_key',
    });
    stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_auctions"}}\n');
    stdin.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"describe_coverage"}}\n');
    stdin.end();
    await p;

    const byId = new Map(lines.map((m) => [m.id, m]));
    assert.equal(byId.get(1).jsonrpc, '2.0');
    assert.match(byId.get(1).error.message, /401.*Invalid API key/);
    assert.ok(!byId.get(1).error.message.includes('ds_secret_key'));
    assert.equal(byId.get(2).jsonrpc, '2.0');
    assert.match(byId.get(2).error.message, /Unexpected redirect \(307\)/);
    assert.equal(redirectCalls, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('forwardJsonRpc propagates Mcp-Session-Id, negotiated MCP-Protocol-Version, and clears stale session on 404', async () => {
  const seenHeaders = [];
  let callCount = 0;
  const server = http.createServer((req, res) => {
    callCount += 1;
    seenHeaders.push({
      session: req.headers['mcp-session-id'] ?? null,
      protocol: req.headers['mcp-protocol-version'] ?? null,
    });
    if (callCount === 1) {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': 'sess-123',
      });
      res.end('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25"}}');
    } else if (callCount === 2) {
      res.writeHead(202);
      res.end('');
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"error":"Session expired"}');
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}/api/mcp`;
    let sessionId = '';
    let protocolVersion = '';

    await forwardJsonRpc('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}', {
      endpoint,
      onSessionId: (s) => { sessionId = s; },
      onProtocolVersion: (v) => { protocolVersion = v; },
    });
    assert.equal(sessionId, 'sess-123');
    assert.equal(protocolVersion, '2025-11-25');

    const notif = await forwardJsonRpc('{"jsonrpc":"2.0","method":"notifications/initialized"}', {
      endpoint,
      sessionId,
      protocolVersion,
    });
    assert.deepEqual(notif, []);
    assert.deepEqual(seenHeaders[1], { session: 'sess-123', protocol: '2025-11-25' });

    await assert.rejects(
      () =>
        forwardJsonRpc('{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}', {
          endpoint,
          sessionId,
          protocolVersion,
          onSessionId: (s) => { sessionId = s; },
        }),
      /HTTP 404/
    );
    assert.equal(sessionId, '');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('CLI bin entrypoint runs cleanly via a symlink inside a path containing spaces', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"jsonrpc":"2.0","id":99,"result":{"tools":[]}}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'deedspread mcp bin '));
  const binLink = path.join(tmpDir, 'deedspread-mcp');
  symlinkSync(INDEX_PATH, binLink);

  try {
    const endpoint = `http://127.0.0.1:${server.address().port}/api/mcp`;
    const child = spawn(process.execPath, [binLink], {
      env: { ...process.env, DEEDSPREAD_MCP_URL: endpoint },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

    child.stdin.end('{"jsonrpc":"2.0","id":99,"method":"tools/list","params":{}}\n');
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 0, `CLI exited ${code}: ${stderr}`);
    const lines = stdout.trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), {
      jsonrpc: '2.0',
      id: 99,
      result: { tools: [] },
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test('catalog.json and server.json align with contracts and Official MCP Registry schema bounds', () => {
  const catalog = JSON.parse(
    readFileSync(new URL('../catalog.json', import.meta.url), 'utf8')
  );
  const serverManifest = JSON.parse(
    readFileSync(new URL('../server.json', import.meta.url), 'utf8')
  );
  assert.equal(catalog.endpoint, 'https://deedspread.com/api/mcp');
  assert.deepEqual(
    catalog.tools.map((t) => t.name),
    [
      'describe_coverage',
      'count_auctions',
      'sample_auctions',
      'calculate_underwriting',
      'search_auctions',
      'get_auction_dossier',
      'list_recent_changes',
    ]
  );
  // Official MCP Registry 2025-12-11 ServerDetail bounds
  assert.match(serverManifest.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
  assert.ok(
    serverManifest.description.length >= 1 && serverManifest.description.length <= 100,
    `server.json description must be <= 100 chars, got ${serverManifest.description.length}`
  );
  assert.ok(serverManifest.title.length <= 100);
  assert.equal(serverManifest.remotes[0].type, 'streamable-http');
  assert.equal(serverManifest.remotes[0].url, 'https://deedspread.com/api/mcp');

  const searchParams = catalog.tools.find((t) => t.name === 'search_auctions').parameters;
  assert.ok('exclude_sfha' in searchParams);
  assert.ok(!('exclude_fema_sfha' in searchParams));
  const changeParams = catalog.tools.find((t) => t.name === 'list_recent_changes').parameters;
  assert.deepEqual(Object.keys(changeParams), ['window', 'limit']);
});
