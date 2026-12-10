/**
 * chat_store.js — チャット履歴 (chats/<id>.json) の保存・読み出し
 *
 * server.js の /chats ルートから使う。1チャット = 1ファイルの素朴な構成はそのままに、
 * ルートに直書きだった頃の問題を直してある:
 *
 * - 一覧が重い: /chats は全ファイルを毎回 JSON.parse していた。チャットには添付
 *   ドキュメントの本文と Embedding (数MBになる) も入っており、画面は保存のたびに
 *   一覧を取り直すので、チャットが増えるほど保存1回が遅くなる。
 *   → 一覧に要る項目 (タイトル・件数・更新日時) だけを覚えておき、ファイルの
 *     更新時刻とサイズが変わっていないものは読み直さない。
 * - 保存中に落ちると壊れる: 本体へ直接 writeFileSync していたため、書き込み途中で
 *   プロセスが落ちる (電源断・kill・ディスク満杯) と、中途半端な JSON が残って
 *   そのチャットが開けなくなる。
 *   → 一時ファイルへ書いてから rename で入れ替える (同じディレクトリ内の rename は
 *     アトミックなので、常に「古い内容」か「新しい内容」のどちらかが残る)。
 * - createdAt が保存のたびに変わる: 画面は createdAt を送らないので、毎回その時刻で
 *   上書きされていた。
 *   → 既存ファイルの createdAt を引き継ぐ。
 *
 * 依存: Node 標準のみ。
 */

'use strict';

const fs = require('fs');
const path = require('path');

// チャットIDのサニタイズ（パストラバーサル防止）。使えない ID には null を返す
function sanitizeChatId(id) {
  if (!id || typeof id !== 'string') return null;
  // 英数字・ハイフン・アンダースコアのみ許可
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return null;
  if (id.length > 64) return null;
  return id;
}

/**
 * @param {string} dir チャットを置くディレクトリ (無ければ作る)
 * @returns {{ list, get, save, remove }}
 *   どの関数も id は sanitizeChatId 済みであること (呼び出し側のルートで検証する)
 */
function createChatStore(dir) {
  fs.mkdirSync(dir, { recursive: true });

  // 一覧用の要約キャッシュ: id → { mtimeMs, size, summary, createdAt }
  // ファイルを外から書き換え・追加・削除されても、mtime/size の変化と
  // readdir の結果で追従する (サーバーの再起動は不要)
  const cache = new Map();
  let tmpSeq = 0;

  const fileOf = (id) => path.join(dir, `${id}.json`);

  function summarize(id, data) {
    return {
      id,
      title: data.title || '無題',
      updatedAt: data.updatedAt || data.createdAt || '',
      messageCount: Array.isArray(data.messages) ? data.messages.length : 0,
      docCount: Array.isArray(data.documents) ? data.documents.length : 0,
    };
  }

  function remember(id, st, data) {
    const entry = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      summary: summarize(id, data),
      createdAt: data.createdAt || '',
    };
    cache.set(id, entry);
    return entry;
  }

  // キャッシュが今のファイルと合っていればそれを、違えば読み直して返す。
  // ファイルが無い・壊れている時は null
  function entryOf(id) {
    const file = fileOf(id);
    let st;
    try { st = fs.statSync(file); } catch { cache.delete(id); return null; }
    const hit = cache.get(id);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
    try {
      return remember(id, st, JSON.parse(fs.readFileSync(file, 'utf-8')));
    } catch {
      cache.delete(id);
      return null;
    }
  }

  /** 一覧 (更新日時の新しい順)。壊れたファイルは載せない */
  function list() {
    const seen = new Set();
    const out = [];
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const id = f.slice(0, -'.json'.length);
      const entry = entryOf(id);
      if (!entry) continue;
      seen.add(id);
      out.push(entry.summary);
    }
    for (const id of cache.keys()) if (!seen.has(id)) cache.delete(id);
    out.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    return out;
  }

  /** 1件取得。無ければ null。JSON が壊れている時は例外 */
  function get(id) {
    const file = fileOf(id);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  }

  /** 保存 (新規 or 上書き)。保存した内容を返す */
  function save(id, body) {
    const file = fileOf(id);
    const now = new Date().toISOString();
    const src = (body && typeof body === 'object' && !Array.isArray(body)) ? body : {};
    const payload = {
      ...src,
      id,
      createdAt: src.createdAt || entryOf(id)?.createdAt || now,
      updatedAt: now,
    };
    // 同じチャットへの保存が同時に来ても一時ファイルが衝突しないよう、名前を毎回変える
    const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch {}
      throw e;
    }
    try { remember(id, fs.statSync(file), payload); } catch { cache.delete(id); }
    return payload;
  }

  /** 削除。消したら true、元から無ければ false */
  function remove(id) {
    const file = fileOf(id);
    cache.delete(id);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    return true;
  }

  return { list, get, save, remove };
}

module.exports = { createChatStore, sanitizeChatId };
