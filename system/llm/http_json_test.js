/**
 * http_json_test.js — postJson (http_json.js) のスモークテスト
 *
 * 依存パッケージ不要。127.0.0.1 のテストサーバーを相手にするので LLM は要らない。
 * 使い方:  node system/llm/http_json_test.js         (数秒)
 *          node system/llm/http_json_test.js slow    (約10分。応答ヘッダまで310秒かかる応答を
 *                                                     fetch は受け取れず postJson は受け取れることを確認)
 * 全テストが PASS なら exit 0、失敗があれば exit 1。
 */

'use strict';

const http = require('http');
const { postJson } = require('./http_json');
const slow = process.argv[2] === 'slow';
let passed = 0, failed = 0;
const ok = (c, n, d = '') => { c ? passed++ : failed++; console.log(`  ${c ? '✅' : '❌'} ${n}${d ? ' — ' + d : ''}`); };
const srv = http.createServer((req, res) => {
  let b = ''; req.on('data', d => b += d); req.on('end', () => {
    if (req.url === '/echo') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ got: JSON.parse(b) })); }
    if (req.url === '/err') { res.writeHead(503); return res.end('loading model'); }
    if (req.url === '/hang') return;                        // 何も返さない
    if (req.url === '/die') { res.writeHead(200); res.write('{"par'); return setTimeout(() => res.destroy(), 50); }
    if (req.url === '/slow') return setTimeout(() => { res.writeHead(200); res.end('{"late":true}'); }, 310000);
  });
});
srv.listen(0, '127.0.0.1', async () => {
  const B = `http://127.0.0.1:${srv.address().port}`;
  let r = await postJson(B + '/echo', { a: 'あ' });
  ok(r.ok && r.status === 200 && (await r.json()).got.a === 'あ', '通常の POST (日本語の本文)');
  r = await postJson(B + '/err', {});
  ok(!r.ok && r.status === 503 && (await r.text()) === 'loading model', 'エラー応答は ok=false で本文が読める');
  const ac = new AbortController(); setTimeout(() => ac.abort(), 100);
  let e = await postJson(B + '/hang', {}, { signal: ac.signal }).catch(x => x);
  ok(e.name === 'AbortError', '中断すると AbortError', e.name);
  const ac2 = new AbortController(); ac2.abort();
  e = await postJson(B + '/echo', {}, { signal: ac2.signal }).catch(x => x);
  ok(e.name === 'AbortError', '中断済みの signal は即 AbortError');
  e = await postJson(B + '/hang', {}, { timeoutMs: 200 }).catch(x => x);
  ok(e.code === 'ETIMEDOUT', '無通信タイムアウトは ETIMEDOUT', e.message);
  e = await postJson(B + '/die', {}).catch(x => x);
  ok(e.code === 'ECONNRESET', '本文の途中で切れたら ECONNRESET', e.code + ' ' + e.message);
  e = await postJson('http://127.0.0.1:1/x', {}).catch(x => x);
  ok(e.code === 'ECONNREFUSED', '接続拒否は ECONNREFUSED', e.code);
  if (slow) {
    const t0 = Date.now();
    const f = await fetch(B + '/slow', { method: 'POST', body: '{}' }).then(() => 'ok', x => `${x.message} (${x.cause && x.cause.code})`);
    ok(f !== 'ok', 'fetch は300秒でヘッダ待ちを打ち切る (postJson に置き換えた理由)', `${f} / ${((Date.now() - t0) / 1000).toFixed(0)}秒`);
    const t1 = Date.now();
    const p = await postJson(B + '/slow', {}).then(async x => JSON.stringify(await x.json()), x => 'ERR ' + x.message);
    ok(p === '{"late":true}', `ヘッダまで310秒かかる応答を受け取れる`, `${p} / ${((Date.now() - t1) / 1000).toFixed(0)}秒`);
  }
  srv.close(); srv.closeAllConnections && srv.closeAllConnections();
  console.log(`\n結果: ${passed} PASS / ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
});
