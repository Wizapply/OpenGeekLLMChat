/**
 * http_json.js — LLM サーバーへの JSON POST (fetch を使わない版)
 *
 * Node の fetch (undici) には「レスポンスヘッダが届くまで300秒」という既定の上限があり、
 * 呼び出し側で AbortController のタイムアウトを長くしても変えられない。
 * llama-server は stream:false だと生成が終わるまでヘッダを返さないので、5分を超える
 * 生成 (大きいページの OCR、長い教師データ生成、エージェント API の長い応答) は
 * 設定したタイムアウトに関係なく必ず "fetch failed" で切れていた。
 * (ocr.pageTimeoutSec の既定は 600 秒だが、実際には 300 秒で切れていた)
 *
 * ここでは http/https モジュールを直接使う。上限は呼び出し側が決める:
 *   - signal    … AbortSignal。中断すると AbortError (name === 'AbortError') で reject する
 *   - timeoutMs … 無通信がこの時間続いたら ETIMEDOUT で reject する (0 = 無制限)
 *
 * 戻り値は fetch の Response に似せた最小限の形 ({ ok, status, headers, text(), json() }) で、
 * 呼び出し側は fetch からほぼそのまま置き換えられる。リダイレクトは追わない
 * (LLM のエンドポイントはリダイレクトしない前提)。
 *
 * 依存: Node 標準のみ。
 */

'use strict';

const http = require('http');
const https = require('https');

function abortError() {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  return e;
}

/**
 * @param {string} urlStr
 * @param {object|string} payload オブジェクトは JSON にして送る
 * @param {{ signal?: AbortSignal, timeoutMs?: number, headers?: object }} [opts]
 */
function postJson(urlStr, payload, { signal, timeoutMs = 0, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(e); }
    const body = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');

    let settled = false;
    let req = null;
    const onAbort = () => { if (req) req.destroy(); settle(reject, abortError()); };
    function settle(fn, value) {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(value);
    }

    req = (u.protocol === 'https:' ? https : http).request(u, {
      method: 'POST',
      agent: false,   // 接続を使い回さない (落ちた llama-server の古い接続を掴まないため)
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
        'Connection': 'close',
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        settle(resolve, {
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          headers: res.headers,
          text: async () => text,
          json: async () => JSON.parse(text),
        });
      });
      res.on('error', (e) => settle(reject, e));
      // 本文の途中で相手が落ちた (llama-server の異常終了など)
      res.on('close', () => {
        if (!res.complete) settle(reject, Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
      });
    });

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', (e) => settle(reject, e));
    if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => {
        req.destroy(Object.assign(
          new Error(`応答待ちがタイムアウトしました (${Math.round(timeoutMs / 1000)}秒)`), { code: 'ETIMEDOUT' }));
      });
    }
    req.end(body);
  });
}

module.exports = { postJson };
