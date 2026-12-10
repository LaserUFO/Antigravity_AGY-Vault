// HTTP Helpers, CSRF Token Guard, Origin Check, Body Readers & HTML Boot Injector (`src/server/http-utils.mjs`).

import { timingSafeEqual } from 'node:crypto';
import { gzip } from 'node:zlib';
import { GZIP_MIN_BYTES, MAX_TARBALL_BYTES } from '../shared/constants.mjs';

export function safeCompareTokens(candidate, expected) {
  if (!candidate || !expected) return false;
  const a = Buffer.from(String(candidate), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function isAllowedHostHeader(hostHeader) {
  if (hostHeader === undefined || hostHeader === null) return false;
  const host = String(hostHeader).trim().toLowerCase();
  if (!host) return false;
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(host);
}

export function isAllowedOriginHeader(originHeader) {
  if (originHeader === undefined) return true;
  const orig = String(originHeader).trim().toLowerCase();
  if (!orig || orig === 'null') return false;
  if (orig.startsWith('vscode-webview://') || orig.startsWith('plugin://')) return true;
  try {
    const u = new URL(orig);
    return (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

export function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        rejectPromise(new Error('ERR_BODY_TOO_LARGE: JSON 请求体积超出限制'));
        req.destroy?.();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) {
        resolvePromise({});
        return;
      }
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        rejectPromise(new Error(`ERR_INVALID_JSON: ${err?.message || String(err)}`));
      }
    });
    req.on('error', rejectPromise);
  });
}

export function readBinaryBody(req, maxBytes = MAX_TARBALL_BYTES) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        rejectPromise(new Error('ERR_BODY_TOO_LARGE: 上传压缩包超过 256MB 限制'));
        req.destroy?.();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks)));
    req.on('error', rejectPromise);
  });
}

function acceptsGzip(acceptEncoding) {
  return typeof acceptEncoding === 'string' && /\bgzip\b/i.test(acceptEncoding);
}

export function sendJson(res, status, payload, onFlushed = null) {
  const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  const ae = res.req?.headers?.['accept-encoding'] || '';
  if (bodyBuf.length > GZIP_MIN_BYTES && acceptsGzip(ae)) {
    gzip(bodyBuf, (err, gz) => {
      if (res.writableEnded || res.destroyed) return;
      if (!err && gz) {
        res.writeHead(status, {
          ...headers,
          'Content-Encoding': 'gzip',
          Vary: 'Accept-Encoding',
          'Content-Length': String(gz.length),
        });
        if (typeof onFlushed === 'function') res.end(gz, onFlushed);
        else res.end(gz);
        return;
      }
      res.writeHead(status, { ...headers, 'Content-Length': String(bodyBuf.length) });
      if (typeof onFlushed === 'function') res.end(bodyBuf, onFlushed);
      else res.end(bodyBuf);
    });
    return;
  }
  res.writeHead(status, { ...headers, 'Content-Length': String(bodyBuf.length) });
  if (typeof onFlushed === 'function') res.end(bodyBuf, onFlushed);
  else res.end(bodyBuf);
}

export function sendHtml(res, rawHtml) {
  const buf = Buffer.from(String(rawHtml || ''), 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': String(buf.length),
  });
  res.end(buf);
}

export function injectBootIntoHtml(rawHtml, bootObj, { preloadToken = '' } = {}) {
  const bootPayload = JSON.stringify(bootObj).replace(/</g, '\\u003c');
  const bootScript = `<script>window.__VAULT_BOOT__=${bootPayload};</script>`;
  let html = String(rawHtml || '');
  const preloadTagRe = /<script\b[^>]*\bsrc=(["'])\/preload\.js\1[^>]*>/i;
  if (preloadTagRe.test(html)) {
    html = html.replace(preloadTagRe, (m) => `${bootScript}\n  ${m}`);
  } else if (html.includes('</head>')) {
    html = html.replace('</head>', `${bootScript}\n</head>`);
  } else {
    html = `${bootScript}\n${html}`;
  }
  if (preloadToken) {
    html = html.replace(
      /src=(["'])\/preload\.js\1/g,
      `src=$1/preload.js?token=${encodeURIComponent(preloadToken)}$1`,
    );
  }
  return html;
}

export function createInjectHandler(handleRequest) {
  return async ({ method = 'GET', url = '/', headers = {}, body = null } = {}) => {
    const { Readable } = await import('node:stream');
    const lowerHeaders = { host: '127.0.0.1' };
    for (const [k, v] of Object.entries(headers || {})) {
      lowerHeaders[k.toLowerCase()] = String(v);
    }
    let bodyBuf = Buffer.alloc(0);
    if (Buffer.isBuffer(body)) bodyBuf = body;
    else if (typeof body === 'string') bodyBuf = Buffer.from(body, 'utf8');
    else if (body && typeof body === 'object') {
      bodyBuf = Buffer.from(JSON.stringify(body), 'utf8');
      if (!lowerHeaders['content-type']) lowerHeaders['content-type'] = 'application/json';
    }
    const req = Readable.from(bodyBuf.length > 0 ? [bodyBuf] : []);
    req.method = String(method).toUpperCase();
    req.url = String(url);
    req.headers = lowerHeaders;
    req.destroy = () => {};

    let statusCode = 200;
    const resHeaders = {};
    const outChunks = [];
    let ended = false;
    let resolveDone;
    const donePromise = new Promise((r) => {
      resolveDone = r;
    });

    const res = {
      req,
      headersSent: false,
      writeHead(code, hdrs = {}) {
        statusCode = code;
        this.headersSent = true;
        for (const [k, v] of Object.entries(hdrs)) resHeaders[k.toLowerCase()] = v;
        return this;
      },
      write(chunk) {
        if (chunk) outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        return true;
      },
      end(chunk, cb) {
        if (ended) return;
        ended = true;
        if (typeof chunk === 'function') {
          cb = chunk;
          chunk = null;
        }
        if (chunk) outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const rawBody = Buffer.concat(outChunks);
        const text = rawBody.toString('utf8');
        resolveDone({
          statusCode,
          headers: resHeaders,
          body: rawBody,
          text,
          json() {
            return JSON.parse(text);
          },
        });
        if (typeof cb === 'function') cb();
      },
    };

    try {
      await handleRequest(req, res);
    } catch (err) {
      if (!res.headersSent) {
        const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 400;
        sendJson(res, status, { ok: false, code: err?.code || '', error: err?.message || String(err) });
      }
    }
    return donePromise;
  };
}
