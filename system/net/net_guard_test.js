/**
 * net_guard_test.js — SSRF 対策 (net_guard.js) のスモークテスト
 *
 * 依存パッケージ不要。127.0.0.1 のテストサーバーと差し替えの名前解決を使うので外部通信はしない。
 * 使い方:  node system/net/net_guard_test.js
 * 全テストが PASS なら exit 0、失敗があれば exit 1。
 */

'use strict';

const http = require('http');
const zlib = require('zlib');
const G = require('./net_guard');
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`); };
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };

(async () => {
  // ── アドレス判定 ──
  for (const [ip, want] of [['127.0.0.1', true], ['10.1.2.3', true], ['172.16.0.1', true], ['172.32.0.1', false], ['192.168.1.1', true],
    ['169.254.169.254', true], ['100.64.0.1', true], ['100.128.0.1', false], ['8.8.8.8', false], ['0.0.0.0', true],
    ['::1', true], ['::ffff:127.0.0.1', true], ['::ffff:7f00:1', true], ['fe80::1%eth0', true], ['fd00::1', true], ['2001:4860:4860::8888', false]]) {
    check(`isPrivateAddress(${ip}) = ${want}`, G.isPrivateAddress(ip) === want);
  }
  for (const [h, want] of [['localhost', true], ['a.localhost', true], ['[::1]', true], ['example.com', false], ['fcc.gov', false], ['fd.example.com', false], ['', true]]) {
    check(`isPrivateHostname(${JSON.stringify(h)}) = ${want}`, G.isPrivateHostname(h) === want);
  }

  // ── guardedLookup (lookup を差し替えて DNS 応答を模擬) ──
  const fakeDns = (table) => (host, opts, cb) => {
    const list = table[host];
    if (!list) return cb(Object.assign(new Error('ENOTFOUND ' + host), { code: 'ENOTFOUND' }));
    cb(null, list.map(a => ({ address: a, family: a.includes(':') ? 6 : 4 })));
  };
  const lk = G.createGuardedLookup(fakeDns({
    'public.test': ['93.184.216.34'],
    'evil.test': ['127.0.0.1'],
    'mixed.test': ['93.184.216.34', '10.0.0.5'],
    'v6.test': ['fd00::1'],
  }));
  const run = (host, opts) => new Promise((res) => lk(host, opts, (err, a, f) => res({ err, a, f })));
  let r = await run('public.test', {});
  check('公開アドレスは通す (単一形式)', !r.err && r.a === '93.184.216.34' && r.f === 4);
  r = await run('public.test', { all: true });
  check('公開アドレスは通す (all 形式)', !r.err && Array.isArray(r.a) && r.a[0].address === '93.184.216.34');
  r = await run('evil.test', {});
  check('127.0.0.1 に解決される名前は拒否', r.err?.code === 'EPRIVATEADDR', r.err?.message);
  r = await run('mixed.test', { all: true });
  check('公開とプライベートが混ざった応答は拒否', r.err?.code === 'EPRIVATEADDR');
  r = await run('v6.test', {});
  check('IPv6 ユニークローカルは拒否', r.err?.code === 'EPRIVATEADDR');
  r = await run('nx.test', {});
  check('解決できない名前は元のエラー', r.err?.code === 'ENOTFOUND');
  check('assertPublicHost: 公開名は通る', (await rejects(G.assertPublicHost('public.test', lk))) === null);
  check('assertPublicHost: プライベート解決は拒否', (await rejects(G.assertPublicHost('evil.test', lk)))?.code === 'EPRIVATEADDR');
  check('assertPublicHost: IPリテラルは拒否', (await rejects(G.assertPublicHost('192.168.0.1', lk)))?.code === 'EPRIVATEADDR');

  // ── httpGet ──
  let hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/ok') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end('<p>こんにちは</p>'); }
    if (req.url === '/gz') { res.setHeader('Content-Encoding', 'gzip'); return res.end(zlib.gzipSync(Buffer.from('圧縮された本文'))); }
    if (req.url === '/br') { res.setHeader('Content-Encoding', 'br'); return res.end(zlib.brotliCompressSync(Buffer.from('brotli本文'))); }
    if (req.url === '/bomb') { res.setHeader('Content-Encoding', 'gzip'); return res.end(zlib.gzipSync(Buffer.alloc(8 * 1024 * 1024))); }
    if (req.url === '/big') { return res.end(Buffer.alloc(3 * 1024 * 1024)); }
    if (req.url === '/r1') { res.writeHead(302, { Location: '/ok' }); return res.end(); }
    if (req.url === '/loop') { res.writeHead(302, { Location: '/loop' }); return res.end(); }
    if (req.url === '/to-file') { res.writeHead(302, { Location: 'file:///etc/passwd' }); return res.end(); }
    if (req.url === '/to-meta') { res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' }); return res.end(); }
    if (req.url === '/404') { res.statusCode = 404; return res.end('nope'); }
    if (req.url === '/hang') return;   // 応答しない
    res.end('x');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;

  let x = await G.httpGet(base + '/ok');
  check('通常の GET', x.ok && x.status === 200 && x.buffer.toString() === '<p>こんにちは</p>' && /text\/html/.test(x.headers['content-type']));
  x = await G.httpGet(base + '/gz');
  check('gzip を展開', x.buffer.toString() === '圧縮された本文');
  x = await G.httpGet(base + '/br');
  check('brotli を展開', x.buffer.toString() === 'brotli本文');
  x = await G.httpGet(base + '/r1');
  check('リダイレクトを辿り finalUrl が最終URL', x.ok && x.finalUrl === base + '/ok');
  x = await G.httpGet(base + '/404');
  check('404 は ok=false', !x.ok && x.status === 404);
  let e = await rejects(G.httpGet(base + '/loop'));
  check('リダイレクトループは上限で止まる', /多すぎます/.test(e?.message || ''), e?.message);
  e = await rejects(G.httpGet(base + '/to-file'));
  check('file: へのリダイレクトは拒否', /http \/ https 以外/.test(e?.message || ''), e?.message);
  e = await rejects(G.httpGet(base + '/big', { maxBytes: 1024 * 1024 }));
  check('サイズ上限', /大きすぎます/.test(e?.message || ''), e?.message);
  e = await rejects(G.httpGet(base + '/bomb', { maxBytes: 1024 * 1024 }));
  check('圧縮爆弾は展開後サイズで止まる', /大きすぎます/.test(e?.message || ''), e?.message);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 150);
  e = await rejects(G.httpGet(base + '/hang', { signal: ac.signal }));
  check('中断は AbortError', e?.name === 'AbortError');

  // blockPrivate: IPリテラル
  hits = [];
  e = await rejects(G.httpGet(base + '/ok', { blockPrivate: true }));
  check('blockPrivate: 127.0.0.1 直指定は拒否 (接続もしない)', e?.code === 'EPRIVATEADDR' && hits.length === 0, e?.message);
  // blockPrivate: 名前がプライベートに解決される (DNS を模擬。接続先の実体は 127.0.0.1 のサーバー)
  const dnsToLocal = G.createGuardedLookup(fakeDns({ 'evil.test': ['127.0.0.1'] }));
  hits = [];
  e = await rejects(G.httpGet(`http://evil.test:${port}/ok`, { blockPrivate: true, lookup: dnsToLocal }));
  check('blockPrivate: プライベートに解決される名前は拒否 (接続もしない)', e?.code === 'EPRIVATEADDR' && hits.length === 0, e?.message);
  // blockPrivate: 「公開」ホストからプライベートアドレスへのリダイレクト。
  // 公開ホスト役として、検査を通る lookup (実際の接続先は 127.0.0.1 のテストサーバー) を使う
  const passThenLocal = (host, opts, cb) => {
    // 検査は公開アドレスとして通し、接続だけローカルへ向ける (テスト用の経路)
    if (host === 'public.test') return opts.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4);
    cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
  };
  hits = [];
  e = await rejects(G.httpGet(`http://public.test:${port}/to-meta`, { blockPrivate: true, lookup: passThenLocal }));
  check('blockPrivate: メタデータアドレスへのリダイレクトは拒否', e?.code === 'EPRIVATEADDR' && hits.join() === '/to-meta', `${e?.message} hits=${hits}`);
  hits = [];
  x = await G.httpGet(`http://public.test:${port}/r1`, { blockPrivate: true, lookup: passThenLocal });
  check('blockPrivate: 公開ホスト内のリダイレクトは通る', x.ok && hits.join() === '/r1,/ok');
  // 実際の名前解決で 127.0.0.1 になる名前 (hosts の localhost 以外の別名があれば、それで確認する)
  const alias = await new Promise((res) => require('dns').lookup(require('os').hostname(), (err, addr) => res(!err && G.isPrivateAddress(addr) ? require('os').hostname() : null)));
  if (alias && !G.isPrivateHostname(alias)) {
    hits = [];
    e = await rejects(G.httpGet(`http://${alias}:${port}/ok`, { blockPrivate: true }));
    check(`blockPrivate: 実際の名前解決でプライベートになる名前 (${alias}) は拒否`, e?.code === 'EPRIVATEADDR' && hits.length === 0, e?.message);
  }

  srv.close();
  console.log(`\n結果: ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
