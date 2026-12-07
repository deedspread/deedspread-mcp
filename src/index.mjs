#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const DEFAULT_ENDPOINT = 'https://deedspread.com/api/mcp';
const REQUEST_TIMEOUT_MS = 25_000;

export function resolveEndpoint(raw = process.env.DEEDSPREAD_MCP_URL) {
  const value = (raw || DEFAULT_ENDPOINT).trim();
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('DEEDSPREAD_MCP_URL is not a valid URL');
  }
  const isLocal =
    parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new Error(
      `DEEDSPREAD_MCP_URL must use https:// (or http://localhost for local dev); received protocol "${parsed.protocol}"`
    );
  }
  return parsed.toString();
}

function isJsonRpcEnvelope(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  if (Array.isArray(parsed)) {
    return parsed.length > 0 && parsed.every((item) => isJsonRpcEnvelope(item));
  }
  return (
    parsed.jsonrpc === '2.0' &&
    ('result' in parsed || 'error' in parsed || 'method' in parsed)
  );
}

function serializeSingleLineJson(rawText) {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const parsed = JSON.parse(trimmed);
  return { parsed, line: JSON.stringify(parsed) };
}

function extractErrorSnippet(bodyText) {
  const trimmed = bodyText.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') {
      const msg =
        (typeof parsed.error === 'string' && parsed.error) ||
        (typeof parsed.error?.message === 'string' && parsed.error.message) ||
        (typeof parsed.message === 'string' && parsed.message) ||
        '';
      if (msg) return msg.slice(0, 200);
    }
  } catch {
    // Plain-text error body
  }
  return trimmed.replace(/\s+/g, ' ').slice(0, 200);
}

export function createSseParser(onData) {
  let buffer = '';
  let dataLines = [];

  function flushEvent() {
    if (dataLines.length === 0) return;
    const joined = dataLines.join('\n').trim();
    dataLines = [];
    if (joined && joined !== '[DONE]') {
      onData(joined);
    }
  }

  function processLine(rawLine) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      flushEvent();
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('data:')) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
  }

  return {
    push(chunk) {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        processLine(line);
        idx = buffer.indexOf('\n');
      }
    },
    end() {
      if (buffer.length > 0) {
        processLine(buffer);
        buffer = '';
      }
      flushEvent();
    },
  };
}

export function extractJsonRpcPayloads(contentType, bodyText) {
  const trimmed = bodyText.trim();
  if (!trimmed) return [];
  const payloads = [];
  if (contentType.toLowerCase().includes('text/event-stream')) {
    const parser = createSseParser((raw) => {
      const encoded = serializeSingleLineJson(raw);
      if (encoded) payloads.push(encoded.line);
    });
    parser.push(bodyText);
    parser.end();
    return payloads;
  }
  const encoded = serializeSingleLineJson(trimmed);
  return encoded ? [encoded.line] : [];
}

export async function forwardJsonRpc(
  rawLine,
  {
    endpoint = resolveEndpoint(),
    apiKey = process.env.DEEDSPREAD_API_KEY?.trim() || '',
    sessionId = '',
    protocolVersion = '',
    onSessionId,
    onProtocolVersion,
    onPayload,
    fetchImpl = fetch,
    timeoutMs = REQUEST_TIMEOUT_MS,
  } = {}
) {
  const headers = {
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
    'User-Agent': 'deedspread-mcp-bridge/1.0.0',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  if (sessionId) {
    headers['Mcp-Session-Id'] = sessionId;
  }
  if (protocolVersion) {
    headers['MCP-Protocol-Version'] = protocolVersion;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const payloads = [];

  function emitParsed(rawJson) {
    const encoded = serializeSingleLineJson(rawJson);
    if (!encoded) return null;
    if (!isJsonRpcEnvelope(encoded.parsed)) return null;
    const negotiated = encoded.parsed?.result?.protocolVersion;
    if (
      typeof negotiated === 'string' &&
      negotiated.trim() &&
      typeof onProtocolVersion === 'function'
    ) {
      onProtocolVersion(negotiated.trim());
    }
    payloads.push(encoded.line);
    if (typeof onPayload === 'function') {
      onPayload(encoded.line);
    }
    return encoded.line;
  }

  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: rawLine,
      redirect: 'manual',
      signal: controller.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error(`Unexpected redirect (${res.status}) from MCP endpoint`);
    }
    if (res.status === 404 && sessionId && typeof onSessionId === 'function') {
      onSessionId('');
    }
    const nextSessionId = res.headers.get('mcp-session-id');
    if (nextSessionId && typeof onSessionId === 'function') {
      onSessionId(nextSessionId);
    }
    if (res.status === 202 || res.status === 204) {
      await res.body?.cancel?.().catch(() => {});
      return payloads;
    }

    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/event-stream') && res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let rawCapture = '';
      const parser = createSseParser((eventData) => {
        try {
          emitParsed(eventData);
        } catch {
          // Ignore malformed non-JSON event chunks; handled below if !res.ok
        }
      });
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const textChunk = decoder.decode(value, { stream: true });
        if (!res.ok && rawCapture.length < 512) rawCapture += textChunk;
        parser.push(textChunk);
      }
      const tail = decoder.decode();
      if (tail) {
        if (!res.ok && rawCapture.length < 512) rawCapture += tail;
        parser.push(tail);
      }
      parser.end();
      if (!res.ok && payloads.length === 0) {
        const detail = extractErrorSnippet(rawCapture);
        throw new Error(
          detail ? `MCP endpoint HTTP ${res.status}: ${detail}` : `MCP endpoint HTTP ${res.status}`
        );
      }
      return payloads;
    }

    const text = await res.text();
    if (ct.includes('text/event-stream')) {
      const parser = createSseParser((eventData) => {
        try {
          emitParsed(eventData);
        } catch {
          // Ignored; checked via !res.ok below
        }
      });
      parser.push(text);
      parser.end();
    } else if (text.trim()) {
      try {
        emitParsed(text);
      } catch {
        // Non-JSON response body
      }
    }

    if (!res.ok && payloads.length === 0) {
      const detail = extractErrorSnippet(text);
      throw new Error(
        detail ? `MCP endpoint HTTP ${res.status}: ${detail}` : `MCP endpoint HTTP ${res.status}`
      );
    }
    if (res.ok && text.trim() && payloads.length === 0) {
      throw new Error('MCP endpoint returned non-JSON-RPC payload');
    }
    return payloads;
  } finally {
    clearTimeout(timer);
  }
}

export async function runStdioBridge({
  input = process.stdin,
  output = process.stdout,
  errorOutput = process.stderr,
  endpoint = resolveEndpoint(),
  apiKey = process.env.DEEDSPREAD_API_KEY?.trim() || '',
  fetchImpl = fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  let sessionId = '';
  let protocolVersion = '';
  const inFlight = new Set();
  const rl = readline.createInterface({
    input,
    crlfDelay: Infinity,
  });

  function writeLine(line) {
    output.write(`${line}\n`);
  }

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let hasId = false;
    let parsedId = null;
    try {
      const msg = JSON.parse(trimmed);
      if (
        msg &&
        typeof msg === 'object' &&
        !Array.isArray(msg) &&
        Object.prototype.hasOwnProperty.call(msg, 'id')
      ) {
        hasId = true;
        parsedId = msg.id;
      }
    } catch {
      writeLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON' },
        })
      );
      continue;
    }

    const task = forwardJsonRpc(trimmed, {
      endpoint,
      apiKey,
      sessionId,
      protocolVersion,
      fetchImpl,
      timeoutMs,
      onSessionId: (next) => {
        sessionId = next;
      },
      onProtocolVersion: (next) => {
        protocolVersion = next;
      },
      onPayload: (payloadLine) => {
        writeLine(payloadLine);
      },
    }).catch((err) => {
      const message = err instanceof Error ? err.message : 'MCP bridge error';
      if (hasId) {
        writeLine(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsedId,
            error: {
              code: -32000,
              message,
            },
          })
        );
      } else {
        errorOutput.write(`deedspread-mcp error: ${message}\n`);
      }
    });

    inFlight.add(task);
    task.finally(() => {
      inFlight.delete(task);
    });
  }

  if (inFlight.size > 0) {
    await Promise.allSettled([...inFlight]);
  }
}

export function isDirectExecution(metaUrl = import.meta.url, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    const modulePath = realpathSync(fileURLToPath(metaUrl));
    const entryPath = realpathSync(path.resolve(argv1));
    return modulePath === entryPath;
  } catch {
    try {
      return path.resolve(fileURLToPath(metaUrl)) === path.resolve(argv1);
    } catch {
      return false;
    }
  }
}

if (isDirectExecution()) {
  runStdioBridge().catch((err) => {
    process.stderr.write(
      `deedspread-mcp fatal: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(1);
  });
}
