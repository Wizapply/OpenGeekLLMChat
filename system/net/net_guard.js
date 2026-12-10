'use strict';
/**
 * net_guard.js — サーバーが「利用者に指定された URL」を取りに行く時の SSRF 対策
 *
 * ホスト名の文字列だけを見る判定 (isPrivateHostname) は、次の2つで素通りする:
 *   - 公開DNS名がプライベートアドレスに解決される (例: 127.0.0.1 を返す A レコード)
 *   - 公開ホストがプライベートアドレスへリダイレクトする
 * そのため、実際に接続する直前の名前解決結果を検査する guardedLookup と、
 * リダイレクトを1段ずつ検査しながら辿る httpGet を用意する。
 * 検査と接続で名前解決を分けないので、DNS リバインディング (検査時は公開アドレス、
 * 接続時はプライベートアドレスを返す) でもすり抜けない。
 */

const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const zlib = require('zlib');

/** IPアドレス文字列がループバック・プライベート・リンクローカル等 (外部公開されていない帯) か */
function isPrivateAddress(ip) {
  let h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  // ゾーンID付き (fe80::1%eth0) はゾーンを外して判定する
  const zone = h.indexOf('%');
  if (zone >= 0) h = h.slice(0, zone);
  // IPv4 射影アドレス (::ffff:127.0.0.1 / ::ffff:7f00:1) は IPv4 として判定する
  const mapped = h.match(/^::ffff:(.+)$/);
  if (mapped) {
    if (net.isIP(mapped[1]) === 4) h = mapped[1];
    else {
      const hex = mapped[1].match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
      if (hex) {
        const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16);
        h = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
      }
    }
  }
  const v = net.isIP(h);
  if (v === 4) {
    const [a, b] = h.split('.').map(Number);
    if (a === 0) return true;                               // 0.0.0.0/8
    if (a === 10) return true;                              // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true;      // 100.64.0.0/10 (CGNAT / VPN)
    if (a === 127) return true;                             // 127.0.0.0/8 (loopback)
    if (a === 169 && b === 254) return true;                // 169.254.0.0/16 (link-local / クラウドのメタデータ)
    if (a === 172 && b >= 16 && b <= 31) return true;       // 172.16.0.0/12
    if (a === 192 && b === 168) return true;                // 192.168.0.0/16
    return false;
  }
  if (v === 6) {
    // ::1 / :: / fe80::/10 (link-local) / fc00::/7 (unique local)
    return h === '::1' || h === '::' || /^fe[89ab]/.test(h) || /^f[cd]/.test(h);
  }
  return false;
}

/**
 * ホスト名の文字列だけで分かる範囲の判定 (localhost と IP リテラル)。
 * DNS名の解決先までは見ないので、取得の可否はこれだけで決めず guardedLookup / httpGet を併用する。
 */
function isPrivateHostname(hostname) {
  if (!hostname) return true;
  // new URL().hostname は IPv6 を [::1] のように括弧付きで返す。末尾ドットの FQDN も揃える
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  return isPrivateAddress(h);
}

function privateAddressError(hostname, address) {
  const e = new Error(hostname === address
    ? `${hostname} はプライベートアドレスのため接続しません`
    : `${hostname} はプライベートアドレス (${address}) に解決されるため接続しません`);
  e.code = 'EPRIVATEADDR';
  return e;
}

/**
 * http.request / https.request の lookup オプションに渡す名前解決関数を作る。
 * 解決結果に1つでもプライベートアドレスが含まれていれば接続させない
 * (複数の A レコードに公開とプライベートを混ぜる手口を防ぐ)。
 * lookupImpl はテスト用の差し替え口。
 */
function createGuardedLookup(lookupImpl = dns.lookup) {
  return function guardedLookup(hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    if (typeof options === 'number') options = { family: options };
    lookupImpl(hostname, { ...options, all: true }, (err, list) => {
      if (err) return callback(err);
      const addrs = Array.isArray(list) ? list : [{ address: list, family: net.isIP(list) }];
      if (addrs.length === 0) {
        const e = new Error(`${hostname} を解決できません`);
        e.code = 'ENOTFOUND';
        return callback(e);
      }
      const bad = addrs.find(a => isPrivateAddress(a.address));
      if (bad) return callback(privateAddressError(hostname, bad.address));
      if (options && options.all) callback(null, addrs);
      else callback(null, addrs[0].address, addrs[0].family);
    });
  };
}

const guardedLookup = createGuardedLookup();

/**
 * 接続前に単独で使う検査 (http.request を自分で組み立てない箇所向け)。
 * プライベートアドレスに解決されるなら EPRIVATEADDR で reject する。
 */
function assertPublicHost(hostname, lookup = guardedLookup) {
  const h = String(hostname || '').replace(/^\[|\]$/g, '');
  if (isPrivateHostname(h)) return Promise.reject(privateAddressError(h, h));
  if (net.isIP(h)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    lookup(h, { all: true }, (err) => (err ? reject(err) : resolve()));
  });
}

function abortError() {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  return e;
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

/**
 * GET してボディを Buffer で返す。fetch の代わりに使う理由:
 *   - blockPrivate: true の時、接続のたびに解決先アドレスを検査できる (fetch では差し込めない)
 *   - リダイレクトを1段ずつ自前で辿り、各段の行き先を同じ基準で検査できる
 *   - 展開後のサイズで上限を掛けられる (圧縮爆弾対策)
 *
 * @returns {Promise<{ ok, status, headers, buffer, finalUrl }>}
 *   headers は小文字キーのオブジェクト。2xx 以外はボディを読まず buffer は空。
 */
function httpGet(urlStr, opts = {}) {
  const {
    headers = {},
    signal,
    maxBytes = Infinity,
    maxRedirects = 5,
    blockPrivate = false,
    sizeLabel = 'レスポンス',
    lookup = guardedLookup,       // テスト用の差し替え口
  } = opts;

  return new Promise((resolve, reject) => {
    let settled = false;
    let currentReq = null;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(v);
    };
    const fail = (e) => { if (currentReq) currentReq.destroy(); done(reject, e); };
    const onAbort = () => fail(abortError());

    if (signal) {
      if (signal.aborted) return reject(abortError());
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const visit = (target, redirectsLeft) => {
      let u;
      try { u = new URL(target); } catch { return fail(new Error(`URLが不正です: ${target}`)); }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return fail(new Error(`http / https 以外のURLには接続しません (${u.protocol})`));
      }
      if (blockPrivate && isPrivateHostname(u.hostname)) {
        return fail(privateAddressError(u.hostname, u.hostname.replace(/^\[|\]$/g, '')));
      }
      const mod = u.protocol === 'https:' ? https : http;
      const req = mod.request(u, {
        method: 'GET',
        headers: { 'Accept-Encoding': 'gzip, deflate, br', ...headers },
        // 接続を使い回すと、検査なしで開いた既存の接続に乗ってしまう余地があるので毎回張り直す
        agent: false,
        ...(blockPrivate ? { lookup } : {}),
      }, (res) => {
        const status = res.statusCode || 0;
        if (REDIRECT_STATUS.has(status) && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) return fail(new Error(`リダイレクトが多すぎます (上限 ${maxRedirects} 回)`));
          let next;
          try { next = new URL(res.headers.location, u).href; } catch { return fail(new Error('リダイレクト先が不正です')); }
          return visit(next, redirectsLeft - 1);
        }
        if (status < 200 || status >= 300) {
          res.resume();
          return done(resolve, { ok: false, status, headers: res.headers, buffer: Buffer.alloc(0), finalUrl: u.href });
        }

        // 展開後のバイト数で上限を掛ける (Content-Length は信用しない)
        const enc = String(res.headers['content-encoding'] || '').toLowerCase().trim();
        let body = res;
        if (enc === 'gzip' || enc === 'x-gzip') body = res.pipe(zlib.createGunzip());
        else if (enc === 'deflate') body = res.pipe(zlib.createInflate());
        else if (enc === 'br') body = res.pipe(zlib.createBrotliDecompress());
        const chunks = [];
        let bytes = 0;
        body.on('data', (d) => {
          bytes += d.length;
          if (bytes > maxBytes) {
            return fail(new Error(`${sizeLabel}が大きすぎます (上限 ${Math.round(maxBytes / 1024 / 1024)} MB)`));
          }
          chunks.push(d);
        });
        body.on('end', () => done(resolve, { ok: true, status, headers: res.headers, buffer: Buffer.concat(chunks), finalUrl: u.href }));
        body.on('error', (e) => fail(e));
        if (body !== res) res.on('error', (e) => fail(e));
        res.on('aborted', () => fail(Object.assign(new Error('接続が途中で切れました'), { code: 'ECONNRESET' })));
      });
      currentReq = req;
      req.on('error', (e) => fail(e));
      req.end();
    };

    visit(urlStr, maxRedirects);
  });
}

module.exports = {
  isPrivateAddress,
  isPrivateHostname,
  createGuardedLookup,
  guardedLookup,
  assertPublicHost,
  httpGet,
};
