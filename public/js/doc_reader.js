/**
 * doc_reader.js — RAG ドキュメントの原文を「行番号付き」で読み出す共通処理
 *
 * RAG の検索 (search_documents / search_persistent_documents) が返すのは
 * 500 文字程度のチャンクだけなので、ソースコードのように「関数の全体」
 * 「ファイル全体の構造」が要る質問では、LLM は断片から推測するしかなかった。
 * read_document ツールは、検索で見つけた場所 (行番号) を手がかりに、
 * 原文を行単位で必要なだけ読めるようにする。
 *
 * ブラウザ (チャット添付ドキュメント) とサーバー (永続RAG / 外部APIのツール対応モード)
 * の両方で同じ切り出し規則を使うため、harness_client.js と同じく
 * window.DocReader と module.exports の両方に公開する。
 *   ブラウザ: <script src="/js/doc_reader.js"> → window.DocReader
 *   Node    : require('./public/js/doc_reader.js')
 */
(function (global) {
  'use strict';

  const DEFAULT_MAX_CHARS = 12000;

  // readDocumentMaxChars が 0 (自動) の時の1回あたりの上限を、モデルのコンテキスト長から決める。
  // 1回の読み込みでコンテキストの約15%まで (2字≒1トークンの安全側の概算)。
  // 256K のモデルなら約8万字 (2,000行級のソースを1〜2回で読める)、32K なら約1万字
  function autoMaxChars(ctxTokens) {
    const ctx = parseInt(ctxTokens, 10);
    if (!Number.isFinite(ctx) || ctx <= 0) return DEFAULT_MAX_CHARS;
    return Math.max(6000, Math.min(80000, Math.floor(ctx * 0.15 * 2)));
  }

  // ─── チャンク ⇔ 全文 ───
  // チャンクは「前のチャンクの末尾 overlap 文字」と重なって隙間なく並んでいる
  // (chunkText / ragChunkText の分割規則)。重なりを削って連結すれば
  // 登録時の全文に完全に戻る (最後以外のチャンクは必ず chunkSize 文字ちょうどで、
  // 次のチャンクは「前の開始位置 + chunkSize - overlap」から始まるため)。
  function joinChunks(chunks, overlap) {
    if (!Array.isArray(chunks) || chunks.length === 0) return '';
    const ov = Math.max(0, overlap | 0);
    let text = String(chunks[0] || '');
    for (let i = 1; i < chunks.length; i++) {
      const c = String(chunks[i] || '');
      text += ov > 0 ? c.slice(ov) : c;
    }
    return text;
  }

  // 各チャンクの開始オフセット (全文中の文字位置)
  function chunkOffsets(chunks, overlap) {
    const ov = Math.max(0, overlap | 0);
    const offs = [];
    let pos = 0;
    for (let i = 0; i < (chunks || []).length; i++) {
      offs.push(pos);
      pos += String(chunks[i] || '').length - ov;
    }
    return offs;
  }

  // ─── 行番号 ───
  // 各行の開始オフセット。行番号は 1 始まり
  function lineStarts(text) {
    const s = [0];
    const t = String(text || '');
    for (let i = 0; i < t.length; i++) {
      if (t.charCodeAt(i) === 10) s.push(i + 1);
    }
    return s;
  }

  // オフセット → 行番号 (二分探索)
  function lineOfOffset(starts, offset) {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  }

  // 文字範囲 [from, to) が何行目〜何行目かを返す
  function lineRangeOf(starts, from, to) {
    const a = lineOfOffset(starts, Math.max(0, from));
    const b = lineOfOffset(starts, Math.max(from, to - 1));
    return [a, b];
  }

  // 全文を行に分ける。末尾の改行で生まれる空行は数えない (エディタの行数と合わせる)。
  // CRLF の \r は表示の邪魔になるだけなので落とす
  function splitLines(text) {
    const lines = String(text || '').split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    return lines.map(l => (l.endsWith('\r') ? l.slice(0, -1) : l));
  }

  const toInt = (v) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
  };

  /**
   * 行番号付きで切り出す。
   *   opts.startLine / opts.endLine … 1 始まり・両端含む。省略時は先頭から / 上限まで
   *   opts.maxChars                 … 1 回で返す最大文字数 (超えたら行の切れ目で止める)
   * 戻り値:
   *   { ok, totalLines, startLine, endLine, truncated, nextStartLine, body, error }
   *   body は「  12 | コード」形式の行番号付きテキスト
   */
  function readLines(text, opts = {}) {
    const lines = splitLines(text);
    const total = lines.length;
    const maxChars = Math.max(500, toInt(opts.maxChars) || DEFAULT_MAX_CHARS);
    if (total === 0 || (total === 1 && lines[0] === '')) {
      return { ok: false, totalLines: 0, error: 'ドキュメントが空です' };
    }
    let start = toInt(opts.startLine);
    let end = toInt(opts.endLine);
    if (start === null || start < 1) start = 1;
    if (start > total) {
      return {
        ok: false, totalLines: total,
        error: `start_line=${start} は範囲外です (このドキュメントは全 ${total} 行)`,
      };
    }
    if (end === null || end > total) end = total;
    if (end < start) end = start;

    const width = String(total).length;
    const out = [];
    let used = 0;
    let last = start - 1;
    let cutLine = false;
    for (let n = start; n <= end; n++) {
      let line = lines[n - 1];
      const prefix = String(n).padStart(width, ' ') + ' | ';
      // 1 行だけで上限を超える (minify 済み JS 等) 場合は、その行を途中で切って返す
      if (out.length === 0 && prefix.length + line.length > maxChars) {
        line = line.slice(0, Math.max(0, maxChars - prefix.length)) + ' …(この行は長いため途中まで)';
        out.push(prefix + line);
        last = n;
        cutLine = true;
        break;
      }
      if (out.length > 0 && used + prefix.length + line.length + 1 > maxChars) break;
      out.push(prefix + line);
      used += prefix.length + line.length + 1;
      last = n;
    }
    const truncated = last < end || cutLine;
    return {
      ok: true,
      totalLines: total,
      startLine: start,
      endLine: last,
      requestedEndLine: end,
      truncated,
      nextStartLine: last < total ? last + 1 : null,
      body: out.join('\n'),
    };
  }

  // 内容中の最長バッククォート列より 1 本長いフェンス (コード中の ``` でフェンスが壊れないように)
  function fenceFor(body) {
    const longest = (String(body).match(/`{3,}/g) || []).reduce((mx, s) => Math.max(mx, s.length), 2);
    return '`'.repeat(Math.max(3, longest + 1));
  }

  /**
   * readLines の結果を LLM に渡す tool 結果のテキストにする
   */
  function formatForLlm(name, r) {
    if (!r || !r.ok) {
      return `read_document エラー (${name}): ${(r && r.error) || '読み込めませんでした'}`;
    }
    const whole = r.startLine === 1 && r.endLine === r.totalLines && !r.truncated;
    const head = whole
      ? `【原文: ${name}】全 ${r.totalLines} 行 (全体)`
      : `【原文: ${name}】全 ${r.totalLines} 行中 ${r.startLine}〜${r.endLine} 行目`;
    const fence = fenceFor(r.body);
    let tail = '';
    if (r.truncated) {
      tail = `\n\n…(1回で読める上限に達したため ${r.endLine} 行目で止めました。`
        + (r.nextStartLine ? `続きは start_line=${r.nextStartLine} で読めます` : '')
        + ')';
    } else if (r.nextStartLine) {
      tail = `\n\n(この後に ${r.nextStartLine}〜${r.totalLines} 行目が続きます)`;
    }
    return head + '\n'
      + '※ 行頭の「番号 | 」は位置を示すためのもので、原文には含まれません。'
      + 'コードを引用・修正して書くときは行番号と「| 」を付けずに書いてください。\n'
      + fence + '\n' + r.body + '\n' + fence + tail;
  }

  // ─── ドキュメント名の解決 ───
  // LLM はファイル名を書き崩すことがある (大文字小文字・フォルダの有無・拡張子の省略)。
  // 完全一致 → 大文字小文字無視 → フォルダを除いた名前 → 拡張子なし → 部分一致(1件だけ)
  // の順に探し、見つかった添字を返す。見つからなければ -1
  function resolveName(names, query) {
    const q = String(query || '').trim();
    if (!q || !Array.isArray(names) || names.length === 0) return -1;
    const base = (s) => String(s || '').split(/[\\/]/).pop();
    const noExt = (s) => base(s).replace(/\.[^.]+$/, '');
    const lower = (s) => String(s || '').toLowerCase();
    const tests = [
      (n) => n === q,
      (n) => lower(n) === lower(q),
      (n) => lower(base(n)) === lower(base(q)),
      (n) => lower(noExt(n)) === lower(noExt(q)),
    ];
    for (const t of tests) {
      const hits = [];
      names.forEach((n, i) => { if (t(n)) hits.push(i); });
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) return hits[0];
    }
    const partial = [];
    names.forEach((n, i) => {
      if (lower(n).includes(lower(noExt(q))) || lower(q).includes(lower(noExt(n)))) partial.push(i);
    });
    return partial.length === 1 ? partial[0] : -1;
  }

  const api = {
    DEFAULT_MAX_CHARS,
    autoMaxChars,
    joinChunks,
    chunkOffsets,
    lineStarts,
    lineOfOffset,
    lineRangeOf,
    splitLines,
    readLines,
    formatForLlm,
    resolveName,
  };

  global.DocReader = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
