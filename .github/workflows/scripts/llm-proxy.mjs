#!/usr/bin/env node

/**
 * @file llm-proxy.mjs
 * @description TrueFoundry / GCP Gemini API 互換性吸収プロキシサーバー
 *
 * 【背景・目的】
 * TrueFoundry AI Gateway (https://gateway.truefoundry.ai) 経由で Gemini モデル
 * （chat/gemini-flash 等）を使用する際、OpenCodeReview CLI が送信する OpenAI 互換の
 * Function Calling リクエストにおいて、2ターン目以降の `role: "tool"` (または `role: "function"`)
 * メッセージを TrueFoundry 側が GCP Vertex AI API へ変換プロキシする過程で不具合が発生します。
 *
 * 具体的には、TrueFoundry が `role: "tool"` を GCP 側の `role: "function"` に誤変換して送信し、
 * GCP 側から以下のエラー（HTTP 400 Bad Request）が返却されて review 処理が失敗します：
 *   "gcp error: Role 'function' is not supported. Please use a valid role: SYSTEM, SYSTEM_1, USER, ASSISTANT, DEVELOPER, CONTEXT, USER_CONTEXT, MODEL, USER."
 *
 * 【仕組み】
 * このスクリプトは、OpenCodeReview CLI からの通信をローカル（http://127.0.0.1:8080）で受け取り、
 * メッセージ配列内の `role: "tool"` または `role: "function"` を GCP が受容可能な `role: "user"` に
 * 動的に書き換えた上で、実際の LLM ゲートウェイ（`REAL_OCR_LLM_URL`）へ中継転送します。
 * OpenCodeReview CLI 本体には一切変更を加えることなく、互換性問題を完全に回避できます。
 */

import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import zlib from 'node:zlib';

/**
 * レスポンスの Buffer を Content-Encoding に応じて解凍する
 * @param {Buffer} buffer
 * @param {string} [encoding]
 * @returns {string} 解凍後のテキスト
 */
function decodeResponseBody(buffer, encoding) {
  try {
    if (!encoding) return buffer.toString('utf-8');
    const enc = encoding.toLowerCase();
    if (enc.includes('gzip')) {
      return zlib.gunzipSync(buffer).toString('utf-8');
    }
    if (enc.includes('deflate')) {
      return zlib.inflateSync(buffer).toString('utf-8');
    }
    if (enc.includes('br')) {
      return zlib.brotliDecompressSync(buffer).toString('utf-8');
    }
    return buffer.toString('utf-8');
  } catch (err) {
    return `[Decode Failed: ${err.message}] ${buffer.toString('utf-8')}`;
  }
}

/**
 * リクエストペイロード内の messages 配列を変換する関数。
 * `role: "tool"` または `role: "function"` を `role: "user"` に変換し、
 * ツール実行結果のコンテキストを保持したテキストに整形します。
 *
 * @param {object} payload - OpenAI 互換リクエストオブジェクト
 * @returns {object} 変換後のリクエストオブジェクト
 */
export function transformPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return payload;
  }
  if (!Array.isArray(payload.messages)) {
    return payload;
  }

  const transformedMessages = payload.messages.map((msg) => {
    if (!msg || typeof msg !== 'object') return msg;

    // role: "tool" または role: "function" の場合に role: "user" へ置換し、tool_call_idを除去
    if (msg.role === 'tool' || msg.role === 'function') {
      const toolCallIdHeader = msg.tool_call_id ? `[Tool Call ID: ${msg.tool_call_id}]\n` : '';
      const contentStr = typeof msg.content === 'string'
        ? msg.content
        : JSON.stringify(msg.content);

      const cleanedMsg = { ...msg, role: 'user', content: `[Tool Execution Result]\n${toolCallIdHeader}${contentStr}` };
      delete cleanedMsg.tool_call_id;
      return cleanedMsg;
    }

    // assistant メッセージで content が空かつ tool_calls が存在する場合、あるいは tool_calls が残っている場合は文字列化
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      const toolCallsSummary = msg.tool_calls
        .map((tc) => `Tool: ${tc.function?.name || 'unknown'}, Args: ${tc.function?.arguments || '{}'}`)
        .join('\n');

      const existingContent = msg.content ? `${msg.content}\n` : '';
      const cleanedMsg = {
        ...msg,
        content: `${existingContent}[Called Tools]\n${toolCallsSummary}`,
      };
      delete cleanedMsg.tool_calls;
      return cleanedMsg;
    }

    return msg;
  });

  const cleanedPayload = {
    ...payload,
    messages: transformedMessages,
  };

  const envMaxTokens = process.env.MAX_COMPLETION_TOKENS ? parseInt(process.env.MAX_COMPLETION_TOKENS, 10) : null;
  if (envMaxTokens && !isNaN(envMaxTokens) && typeof cleanedPayload.max_completion_tokens === 'number' && cleanedPayload.max_completion_tokens > envMaxTokens) {
    cleanedPayload.max_completion_tokens = envMaxTokens;
  }

  return cleanedPayload;
}

const MAX_FORWARD_BODY_BYTES = 1024 * 1024;

function createForwardingServer({ port, forward }) {
  const server = http.createServer((req, res) => {
    const reply = (status, body) => {
      if (res.headersSent || res.destroyed) return;
      const bytes = Buffer.from(JSON.stringify(body));
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': bytes.length });
      res.end(bytes);
    };
    const refuse = () => reply(400, { error: { message: 'REQUEST_REFUSED' } });
    const chunks = [];
    let size = 0;
    req.on('error', () => {});
    req.on('data', chunk => {
      size += chunk.length;
      if (size <= MAX_FORWARD_BODY_BYTES) chunks.push(chunk);
    });
    req.on('end', async () => {
      try {
        if (size > MAX_FORWARD_BODY_BYTES || req.method !== 'POST' || req.url !== '/chat/completions') return refuse();
        const { status, body } = await forward(JSON.parse(Buffer.concat(chunks).toString('utf-8')), req.headers);
        reply(status, body);
      } catch {
        refuse();
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

/**
 * ローカルプロキシサーバーを作成・起動する
 *
 * @param {object} options
 * @param {string} options.targetUrl - 転送先の実際の LLM エンドポイント URL
 * @param {number} [options.port=8080] - バインドするローカルポート
 * @param {Function} [options.forward] - 指定時は透過転送を行わず、JSON要求をこの関数へ渡して
 *   戻り値 {status, body} だけを返す。URL・ヘッダー・本文はログへ出力しない。
 * @returns {Promise<http.Server>} 起動した http.Server インスタンス
 */
export function createProxyServer({ targetUrl, port = 8080, forward }) {
  if (typeof forward === 'function') return createForwardingServer({ port, forward });
  if (!targetUrl) {
    throw new Error('targetUrl is required for createProxyServer');
  }

  const parsedTarget = new URL(targetUrl);
  const isHttps = parsedTarget.protocol === 'https:';
  const transport = isHttps ? https : http;

  const server = http.createServer((req, res) => {
    let bodyChunks = [];
    req.on('data', (chunk) => bodyChunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(bodyChunks).toString('utf-8');
      let forwardedBody = rawBody;

      if (rawBody && (req.headers['content-type']?.includes('application/json') || rawBody.startsWith('{'))) {
        try {
          const json = JSON.parse(rawBody);
          const transformed = transformPayload(json);
          forwardedBody = JSON.stringify(transformed);
        } catch (error) {
          // JSONパースに失敗した場合は変換せずにそのまま転送
        }
      }

      // 転送用ヘッダーの準備（host, content-length, transfer-encoding, accept-encoding を調整）
      const headers = {};
      for (const [key, value] of Object.entries(req.headers)) {
        const lowerKey = key.toLowerCase();
        if (
          lowerKey !== 'host' &&
          lowerKey !== 'content-length' &&
          lowerKey !== 'transfer-encoding' &&
          lowerKey !== 'accept-encoding'
        ) {
          headers[key] = value;
        }
      }
      headers['content-length'] = String(Buffer.byteLength(forwardedBody));
      headers['accept-encoding'] = 'identity';

      // 転送先パスの組み立て
      let targetBase = parsedTarget.pathname.replace(/\/+$/, '');
      const reqPath = req.url.split('?')[0];
      let targetPath;

      if (reqPath && reqPath !== '/') {
        if (targetBase.endsWith(reqPath)) {
          targetPath = targetBase;
        } else if (reqPath.startsWith('/chat/completions') && targetBase.endsWith('/chat/completions')) {
          targetPath = targetBase;
        } else {
          targetPath = targetBase + reqPath;
        }
      } else {
        targetPath = targetBase.endsWith('/chat/completions') ? targetBase : targetBase + '/chat/completions';
      }

      // 上流（TrueFoundry / Groq 等）へのリクエスト設定
      const options = {
        hostname: parsedTarget.hostname,
        port: parsedTarget.port || (isHttps ? 443 : 80),
        path: targetPath + parsedTarget.search,
        method: req.method,
        headers,
      };

      console.log(`[LLM Proxy] ${req.method} ${req.url} -> forwarding to ${options.hostname}:${options.port}${options.path}`);

      const proxyReq = transport.request(options, (proxyRes) => {
        console.log(`[LLM Proxy] Upstream response status: ${proxyRes.statusCode}`);

        if (proxyRes.statusCode < 200 || proxyRes.statusCode >= 300) {
          const resChunks = [];
          proxyRes.on('data', (chunk) => resChunks.push(chunk));
          proxyRes.on('end', () => {
            const rawBuffer = Buffer.concat(resChunks);
            const contentEncoding = proxyRes.headers['content-encoding'];
            const decodedBody = decodeResponseBody(rawBuffer, contentEncoding);
            console.error(`[LLM Proxy Error Response Body (${proxyRes.statusCode})]: ${decodedBody}`);
            if (!res.headersSent) {
              res.writeHead(proxyRes.statusCode, proxyRes.headers);
              res.end(rawBuffer);
            }
          });
        } else {
          res.writeHead(proxyRes.statusCode, proxyRes.headers);
          proxyRes.pipe(res, { end: true });
        }
      });

      proxyReq.on('error', (error) => {
        console.error('[LLM Proxy Error] Upstream connection failed:', error.message);
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Bad Gateway', message: error.message }));
        }
      });

      proxyReq.write(forwardedBody);
      proxyReq.end();
    });
  });

  return new Promise((resolve, reject) => {
    server.listen(port, '127.0.0.1', () => {
      console.log(`[LLM Proxy] Listening on http://127.0.0.1:${port} -> forwarding to ${targetUrl}`);
      resolve(server);
    });
    server.on('error', reject);
  });
}

// 直接スクリプトとして実行された場合の処理
const isExecutedDirectly = process.argv[1] &&
  (process.argv[1].endsWith('llm-proxy.mjs') || import.meta.url.endsWith(process.argv[1]));

if (isExecutedDirectly) {
  const targetUrl = process.env.REAL_OCR_LLM_URL || process.env.OCR_LLM_URL || 'https://gateway.truefoundry.ai/chat/completions';
  const port = parseInt(process.env.LLM_PROXY_PORT || '8080', 10);

  createProxyServer({ targetUrl, port }).catch((err) => {
    console.error('[LLM Proxy Fatal Error]', err);
    process.exit(1);
  });
}
