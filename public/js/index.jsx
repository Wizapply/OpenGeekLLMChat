const { useState, useRef, useEffect, useCallback } = React;

// ─── Utility: ユーザー指定の役割をシステムプロンプト先頭に差し込む ───
// LLM はシステムプロンプト先頭の指示を最優先しやすいため、末尾追加ではなく
// 先頭に「最優先指示」として配置し、汎用ルール(meta 等)より役割を優先させる。
function applyRolePrompt(basePrompt, chatRole) {
  if (!chatRole || !chatRole.trim()) return basePrompt;
  const roleBlock =
    '【最優先指示: ユーザー指定の役割】\n' +
    '以下の役割・指示に厳密に従って応答してください。これは以降のどの一般的なルールよりも優先されます。\n\n' +
    chatRole.trim() +
    '\n\n────────────────────\n\n';
  return roleBlock + (basePrompt || '');
}

// ─── Utility: バイト数フォーマット ───
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}GB`;
}

// ─── Utility: 暴走ループ検出（末尾の周期性チェック） ───
// 日本語 (ひらがな/カタカナ/漢字) を含むか
const HAS_JA_RE = /[぀-ゟ゠-ヿ一-鿿]/;

// 外部APIのツール対応モードで選べるツール (起動フォームと、起動中サーバーの
// 「🔧 ツール対応」リボンのホバー表示で共用する)。id は server.js の tools と一致させる
const API_AGENT_TOOLS = [
  { id: 'ml', label: '🤖 機械学習 (ml_predict 等5ツール)' },
  { id: 'web_search', label: '🌐 Web検索 (web_search)' },
  { id: 'file', label: '📁 ファイル参照 (list_files / read_file)' },
  { id: 'rag', label: '📚 RAG文書検索 (search_documents)' },
  { id: 'gdrive', label: '☁️ GDrive (gdrive_* ツール)' },
  { id: 'git', label: '🐙 Git (git_* ツール: GitHub / Gitea / ローカル git)' },
  { id: 'image', label: '🎨 画像生成 (POST /v1/images/generations)' },
  { id: 'model3d', label: '🧊 3Dモデル生成 (Meshy互換 /openapi/v2/text-to-3d, /openapi/v1/image-to-3d)' },
];
const API_AGENT_TOOL_LABEL = Object.fromEntries(API_AGENT_TOOLS.map(t => [t.id, t.label]));

// 外部LLM (有料API) へ切り替えた理由の表示名。msg.cloudLlm.reason に入る
const CLOUD_REASON_LABELS = {
  toggle: '🌩️ トグルON (最終回答を外部LLMに依頼)',
  manual: '手動で聞き直し',
  ctxExhausted: 'ローカルのコンテキスト不足',
  lengthCapped: 'ローカルの出力打ち切り',
  thinkingOnly: 'ローカルが思考のみで終了',
  emptyResponse: 'ローカルの応答が空',
  loopDetected: 'ローカルの思考ループ',
  giveUp: 'ローカルが回答できず',
  error: 'ローカル推論のエラー',
};

// ─── 「印なしで漏れた思考ブロック」の検出 ───
// Qwen3.6 35B-A3B[MoE] は <think> も reasoning_content も付かないまま、
// 英語の計画メモを本文の先頭に書いてしまうことがある:
//   2. Deconstruct Request:
//   * Part 1: RDMA specifications/overview
//   3. Knowledge Retrieval & Structuring (Internal):
// 既存の独白検出は「I will ...」のような【文単位】のパターンなので、
// この見出し+箇条書き形式は1行も一致せず、まるごと本文に残ってしまう。
//
// ここでは文面ではなく【構造】で見る:
//   - 日本語で聞かれているのに、先頭に日本語を1文字も含まない塊がある
//   - その塊に計画メモ特有の目印がある
// 英語で質問された時は動かさない (英語で答えるのが正しいため)。
// 目印を要求するのは、英語の見出しや用語で始まる正当な回答を消さないため。
// 計画メモ特有の語。実際のリーク例から採取している。
// 日本語の回答の中に英語で紛れ込むことはまず無い語を選ぶこと
const PLAN_STRONG_RE = new RegExp([
  '\\(Internal\\)',
  '\\b(Deconstruct|Knowledge Retrieval|Self-correction|Constraint Checklist|Response Plan)\\b',
  '\\b(Structuring|Structure:|Draft|Drafting|Mental Refinement|Content Generation|Analyze User Input)\\b',
  "\\b(Here'?s a thinking process|thinking process)\\b",
  '^\\s*(I (will|need to|should|am going to|must)|The user|Let me|Let\'?s)\\b',
].join('|'), 'im');
const PLAN_STRUCT_RE = /^\s*(?:\d+[.)]\s+[A-Z][A-Za-z].*:|[*-]\s+\S)/;

// content から「印なしで漏れた思考」を抜き出す。
// 戻り値 { reasoning, answer } / 該当なしなら null
//
// 思考は先頭だけに出るとは限らない。実際のリークでは
//   [英語の計画メモ] → [日本語の回答] → [英語の自己検証メモ]
// のように本文を挟み込む形で現れる。そのため全域を走査し、
// 「日本語を1文字も含まない連続した塊」ごとに判定する。
function splitLeakedReasoning(content, expectJapanese) {
  if (!expectJapanese || !content) return null;
  const lines = content.split('\n');
  const isPlanLine = new Array(lines.length).fill(false);
  let inFence = false;
  let seenBody = false;   // 日本語かコードを1度でも通過したか (=先頭の塊は終わり)
  let i = 0;

  while (i < lines.length) {
    if (/^\s*```/.test(lines[i])) { inFence = !inFence; seenBody = true; i++; continue; }
    // コードの中身は英語で正常。日本語行と空行は塊の切れ目にしない(空行は計画メモ内にも出る)
    if (inFence || HAS_JA_RE.test(lines[i])) { if (lines[i].trim()) seenBody = true; i++; continue; }
    if (!lines[i].trim()) { i++; continue; }

    // 非日本語の行が始まった → 日本語かコードに当たるまでを1つの塊とする
    let j = i, lastNonEmpty = i;
    while (j < lines.length && !/^\s*```/.test(lines[j]) && !HAS_JA_RE.test(lines[j])) {
      if (lines[j].trim()) lastNonEmpty = j;
      j++;
    }
    const run = lines.slice(i, lastNonEmpty + 1);
    const nonEmpty = run.filter(l => l.trim());
    const structCount = nonEmpty.filter(l => PLAN_STRUCT_RE.test(l)).length;
    // 先頭の塊は計画メモが出やすいので緩める。本文の途中・末尾に現れる英語は
    // 正当な技術用語や引用のこともあるため、強い目印を必須にする
    const isPlan = seenBody
      ? PLAN_STRONG_RE.test(run.join('\n'))
      : (PLAN_STRONG_RE.test(run.join('\n')) || (nonEmpty.length >= 3 && structCount >= 2));
    if (isPlan) {
      for (let k = i; k <= lastNonEmpty; k++) isPlanLine[k] = true;
    } else {
      seenBody = true;   // 本文とみなした英語ブロック以降は「途中」扱いにする
    }
    i = j;
  }

  if (!isPlanLine.some(Boolean)) return null;
  const reasoning = lines.filter((_, k) => isPlanLine[k]).join('\n').trim();
  const answer = lines.filter((_, k) => !isPlanLine[k]).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();   // 抜いた跡の空行を詰める
  return { reasoning, answer };
}

// ─── 要約用チャンク分割 (コンパクション) ───
// 会話テキスト配列を、1回の要約リクエストに収まる塊へ順序を保って分割する。
// トークンは「2字/トークン」の概算 (コンパクション判定の estTok と同じ規則)。
// 1要素単体で予算を超える巨大テキスト (貼り付けた長文など) は、n_ctx 溢れを
// 防ぐため先頭優先で切り詰める。
function chunkTextsForSummary(texts, chunkBudgetTok) {
  const estTok = (s) => Math.ceil(String(s || '').length / 2);
  const chunks = [];
  let cur = [];
  let curTok = 0;
  for (let t of texts) {
    if (estTok(t) > chunkBudgetTok) {
      t = t.slice(0, chunkBudgetTok * 2) + '\n…(長いため以降を省略)';
    }
    const tok = estTok(t);
    if (cur.length > 0 && curTok + tok > chunkBudgetTok) {
      chunks.push(cur);
      cur = [];
      curTok = 0;
    }
    cur.push(t);
    curTok += tok;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

// ─── 高速ツールルーティング (System-1) のキーワード ───
// 毎ターン判断LLM (数秒〜数十秒) に聞くのではなく、明白なケースはキーワードで即決する。
// ここの判定は「粗くて良い」: 外れても従来の判断LLM or 無駄な検索1回に落ちるだけで、
// 回答が壊れることはない。曖昧なケース (複数ヒット・全ヒットなし+RAG有効) は
// 従来どおり判断LLMへ回す。agentContext.fastToolRouting=false で無効化できる。
const FAST_WEB_HINT_RE = /最新|今日|昨日|明日|現在|今週|今月|今年|最近|ニュース|天気|気温|株価|為替|相場|価格|値段|速報|順位|結果|スコア|発売|リリース|latest|today|current|news|weather|price|stock/i;
const FAST_WEB_CMD_RE = /検索して|調べて|ググ|search for/i;
const FAST_DOC_HINT_RE = /資料|ドキュメント|添付|アップロード/;
const FAST_GDRIVE_HINT_RE = /ドライブ|drive|クラウド/i;
const FAST_GIT_HINT_RE = /\bgit|github|gitea|gitlab|リポジトリ|レポジトリ|コミット|ブランチ|プルリク|push|pull|ソースコード/i;
// Git ツールの進捗表示ラベル (通常チャットのツール実行で使う)
const GIT_TOOL_LABELS = {
  git_list_repos: '📚 Git リポジトリ一覧',
  git_status: '🔎 Git の状態を確認',
  git_pull: '⬇️ Git リモートから取得',
  git_list_files: '📂 Git のファイル一覧',
  git_read_file: '📄 Git のファイルを読み込み',
  git_search: '🔍 Git を全文検索',
  git_log: '🕘 Git の履歴',
  git_show_commit: '🧾 Git のコミット内容',
  git_diff: '± Git の差分',
  git_list_branches: '🌿 Git のブランチ一覧',
  git_import_to_server: '⬇️ Git からサーバーへ取り込み',
  git_write_file: '✍️ Git の作業コピーに書き込み',
  git_export_from_server: '⬆️ サーバーから Git へコピー',
  git_delete_file: '🗑️ Git のファイルを削除',
  git_checkout: '🌿 Git のブランチ切り替え',
  git_commit: '✅ Git にコミット',
  git_push: '🚀 Git リモートへ push',
};
const FAST_TTS_HINT_RE = /音声|読み上げ|しゃべ|喋|の声で/;
const FAST_IMGGEN_HINT_RE = /描いて|イラスト|画像を(作|生成|描)|絵を(作|生成|描)/;
const FAST_MODEL3D_HINT_RE = /3\s*D|３Ｄ|立体|モデリング|glb|メッシュ|フィギュア/i;

// ─── チャット直接添付されたテキストファイルの展開 ───
// 数KBのソースコード・config等は、RAG (ドキュメント登録→embedding→検索) を経由せず
// メッセージ本文へそのまま埋め込む。画面には 📄 チップだけを出し、
// モデルへ送る本文にはこの関数で全文を展開する。
// ファイル内容に ``` が含まれてもフェンスが壊れないよう、
// 内容中の最長バッククォート列より1本長いフェンスで囲む
function expandInlineTextFiles(m, baseText) {
  if (!m || !m.textFiles || m.textFiles.length === 0) return baseText;
  const blocks = m.textFiles.map(f => {
    const body = String(f.text || '');
    const longestTicks = (body.match(/`{3,}/g) || []).reduce((mx, s) => Math.max(mx, s.length), 2);
    const fence = '`'.repeat(Math.max(3, longestTicks + 1));
    return `【添付ファイル: ${f.name}】\n${fence}\n${body}\n${fence}`;
  }).join('\n\n');
  return baseText ? `${baseText}\n\n${blocks}` : blocks;
}

// ─── 「回答ではなく検索クエリを書いてしまった」応答の検出 ───
// 最終応答では tools を渡していないため、モデルが「検索すべき」と判断しても
// 呼び出す手段が無く、検索語だけを本文に出すことがある。
// 実例: 「MPIライブラリで書けますか？」→ "mpi4py MPI-3 one-sided RMA MPI_Win_create support"
//
// 誤検出すると正当な短い英語回答を潰すので、条件は厳しくする:
//   日本語で聞かれている / 1行 / 日本語を含まない / 文として終わっていない / 2〜16語
function looksLikeSearchQuery(text, expectJapanese) {
  if (!expectJapanese) return false;
  const t = (text || '').trim();
  if (!t || t.includes('\n') || t.length > 120) return false;
  if (HAS_JA_RE.test(t)) return false;              // 日本語があれば回答文
  if (/[。．.!?？！:：]$/.test(t)) return false;      // 文・見出しとして終わっていれば回答
  if (/^[`#>*\-|]/.test(t)) return false;           // コード/見出し/箇条書き/表は対象外
  const words = t.split(/\s+/).filter(Boolean);
  return words.length >= 2 && words.length <= 16;   // 語の羅列 = クエリらしさ
}

// ─── 「読みたい範囲だけを書いてしまった」応答の検出 ───
// 最終応答 (tools なし) で、もっと原文を読みたいモデルが read_document の引数を
// 本文に書いて止まることがある。実例: "main.c 2670 2753 main.c 1000 1200"
// 本文全体が「ファイル名 + 行番号」の並びだけでできている時だけ拾い、
// [{ name, start, end }] を返す (普通の回答文を誤って拾わないよう、余計な語があれば空)
const READ_REQ_RE = /([\w.\-\/]+\.[A-Za-z][A-Za-z0-9]{0,7})\s*[:：(（,、]?\s*(?:行\s*)?(\d+)?(?:\s*(?:[-–〜~～,、]|\s)\s*(\d+))?\s*(?:行\s*(?:目)?)?[)）]?/g;
function parseReadRequests(text) {
  const t = String(text || '').replace(/read_document|start_line|end_line|name|[=:'"`*]/g, ' ').trim();
  if (!t || t.length > 400 || t.includes('\n\n')) return [];
  const reqs = [];
  let m;
  READ_REQ_RE.lastIndex = 0;
  while ((m = READ_REQ_RE.exec(t)) !== null) {
    if (!m[0].trim()) { READ_REQ_RE.lastIndex++; continue; }
    const start = m[2] ? parseInt(m[2], 10) : undefined;
    const end = m[3] ? parseInt(m[3], 10) : undefined;
    reqs.push({ name: m[1], start, end: end !== undefined && start !== undefined && end < start ? start : end });
  }
  if (reqs.length === 0) return [];
  // ファイル名と行番号を取り除いて何も残らない (= 文章を含まない) ことを確かめる
  const rest = t.replace(READ_REQ_RE, '').replace(/[\s,、;；|\-\[\]()（）]+/g, '');
  return rest ? [] : reqs;
}

// 末尾が「同じ文字列の連続した繰り返し」でできているかを調べ、
// 見つかったらその周期(文字数)を、無ければ 0 を返す。
//
// 【なぜこの方式にしたか】
// 以前は「正規化した100文字の塊が応答全体のどこかで3回現れたら打ち切り」だった。
// しかしファイル内容の引用 (CSV・ログ・設定ファイル・コード) では、同じ100文字が
// 離れた場所に何度も現れるのが普通で、GDrive やサーバーのファイルを読ませると
// 本文の途中で生成が中断される誤検出が多発していた。
// 本物の暴走ループは「直前に出したものをそのまま繰り返す」ので、
// 末尾が【連続して】周期的かどうかだけを見る方が精度が高い。
// 少し変化しながら繰り返すループは取り逃がすが、その場合も max_tokens で
// 頭打ちになるだけで、正しい回答を途中で切るより害が小さい。
function findTailRepetition(text, opts = {}) {
  const minPeriod = opts.minPeriod ?? 16;    // これ未満の短い繰り返しは見ない（箇条書き記号等の誤検出防止）
  const maxPeriod = opts.maxPeriod ?? 400;   // 段落まるごとのループまで拾えるように広めに取る
  const minRepeats = opts.minRepeats ?? 4;   // 4回以上ぴったり繰り返していたら異常とみなす
  const minSpan = opts.minSpan ?? 90;        // 繰り返し部分の合計文字数の下限（短い周期ほど回数を要求する）
  const minDistinct = opts.minDistinct ?? 8; // 記号の羅列 (====== や ,,,,,) は繰り返しでも正常
  const n = text.length;
  for (let p = minPeriod; p <= maxPeriod; p++) {
    const repeats = Math.max(minRepeats, Math.ceil(minSpan / p));
    const span = repeats * p;
    if (span > n) break;                     // これ以上長い周期は末尾に収まらない
    const limit = n - span;
    let periodic = true;
    for (let i = n - 1; i >= limit + p; i--) {
      if (text[i] !== text[i - p]) { periodic = false; break; }
    }
    if (!periodic) continue;
    if (new Set(text.slice(n - p)).size < minDistinct) continue;
    return p;
  }
  return 0;
}

// 「少し変化しながら繰り返す」段落ループの検出。
// findTailRepetition は完全一致の周期しか拾えないため、
// 「うーん、でも指示では…」のように言い回しを少し変えつつ同じ検討を
// 書き続けるループ (指示の解釈に迷った時に出る) は素通りしてしまう。
// しかもこの種のループは2種類の段落が交互に出る (A,B,A',B',…) ことがあるので、
// 「隣接段落の類似」ではなく「末尾の段落が、それより前の段落とほぼ同一か」を見る:
// 末尾3段落のうち2つ以上に、先行するほぼ同一 (類似度0.9以上) の段落があればループ。
// 類似度は文字バイグラム集合の重なりで測る。
//
// 誤検出への保険:
//   - 80文字以上の段落だけを対象 (短い相づちは見ない)
//   - Markdownの表・箇条書き・見出し・コード行は除外 (似た行が並ぶのが正常なため)
//   - 正当な文章で「長い段落の9割一致の再出現」が末尾に2つ並ぶことはまず無い。
//     万一誤検出しても、打ち切り + 「続きを生成」ボタンが出るだけで回答は失われない
function findSimilarParagraphLoop(tail) {
  const paras = tail.split(/\n+/)
    .map(s => s.trim())
    .filter(s => s.length >= 80 && !/^[|\-*#>0-9`]/.test(s));
  if (paras.length < 4) return false;  // 先頭の段落は tail の切れ目で欠けている可能性があるため多めに要求
  const bigrams = (s) => {
    const set = new Set();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const sets = paras.map(bigrams);
  const similarity = (A, B) => {
    let inter = 0;
    for (const g of A) if (B.has(g)) inter++;
    return inter / Math.max(A.size, B.size);
  };
  let dupCount = 0;
  for (let i = Math.max(1, paras.length - 3); i < paras.length; i++) {
    for (let j = 0; j < i; j++) {
      if (similarity(sets[i], sets[j]) >= 0.9) { dupCount++; break; }
    }
  }
  return dupCount >= 2;
}

// ─── Utility: GDrive のファイル参照を実IDに解決する ───
// Google Drive の ID は 33文字前後のランダム文字列で、LLM はこれを正確に書き写すのが
// 非常に苦手。1〜2文字変えたり途中で切ったりして「IDが違ったのでやり直す」を繰り返し、
// ツールのターン上限に当たって回答にたどり着けなくなる
// (「Let me try reading with the exact original ID...」と言ったまま止まる現象)。
//
// そこで直前の検索/一覧の結果を覚えておき、
//   ・通し番号 (1, 2, 3...)   ・ファイル名   ・多少崩れたID
// のどれからでも正しい ID に解決できるようにする。
function commonPrefixLen(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}
function commonSuffixLen(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
  return i;
}

/**
 * @param {string} ref     LLM が渡してきた値 (ID / 番号 / ファイル名)
 * @param {{list: Array<{id:string,name:string}>, seen: Map<string,string>}} recent
 * @returns {{id: string, note: string}} note は補正した場合の説明 (LLMに返して学習させる)
 */
function resolveGdriveFileRef(ref, recent) {
  const raw = String(ref ?? '').trim();
  if (!raw) return { id: '', note: '' };
  const list = recent?.list || [];
  const seen = recent?.seen || new Map();
  if (list.length === 0 && seen.size === 0) return { id: raw, note: '' };

  // 1. 既知のIDと完全一致 → そのまま
  if (seen.has(raw)) return { id: raw, note: '' };

  // 2. 通し番号 ("2" や "[2]") → 直前の一覧の n 番目
  const num = raw.match(/^\[?(\d{1,3})\]?$/);
  if (num) {
    const hit = list[Number(num[1]) - 1];
    if (hit) return { id: hit.id, note: `(番号 ${num[1]} = 「${hit.name}」として解決)` };
  }

  // 3. ファイル名 (完全一致 → 前方一致 → 部分一致)
  const lower = raw.toLowerCase();
  const entries = [...seen.entries()].map(([id, name]) => ({ id, name: name || '' }));
  const byName = entries.find(f => f.name.toLowerCase() === lower)
    || entries.find(f => f.name.toLowerCase().startsWith(lower))
    || (raw.length >= 3 ? entries.find(f => f.name.toLowerCase().includes(lower)) : null);
  if (byName) return { id: byName.id, note: `(ファイル名 "${raw}" = 「${byName.name}」として解決)` };

  // 4. 崩れたID: 前後の一致長が十分なら同じものとみなす。
  //    IDはランダムなので十数文字一致すれば別ファイルと衝突しない。
  if (raw.length >= 8) {
    let best = null, bestScore = 0;
    for (const f of entries) {
      const score = commonPrefixLen(f.id, raw) + commonSuffixLen(f.id, raw);
      if (score > bestScore) { bestScore = score; best = f; }
    }
    if (best && bestScore >= 12) {
      return { id: best.id, note: `(ID の写し間違いを補正して「${best.name}」を読みました)` };
    }
  }
  return { id: raw, note: '' };
}

// ─── Utility: テキストをチャンクに分割 ───
// (サーバー側 ragChunkText と挙動を揃える: 末尾チャンク到達で break、overlap 不正値もガード)
function chunkText(text, chunkSize = 500, overlap = 100) {
  const chunks = [];
  if (!text) return chunks;
  // overlap >= chunkSize だと進まなくなる → 強制的に半分まで抑える
  const safeOverlap = Math.min(overlap, Math.floor(chunkSize / 2));
  let start = 0;
  while (start < text.length) {
    const end = Math.min(start + chunkSize, text.length);
    chunks.push(text.slice(start, end));
    if (end >= text.length) break;
    start += chunkSize - safeOverlap;
  }
  return chunks;
}

// ─── チャット添付ドキュメントの行番号 (read_document 用) ───
// 検索結果に「行 a〜b」を添えて、LLM が read_document で前後の原文を読みに行けるようにする。
// 行頭位置の索引はドキュメントごとに1回だけ作る (doc オブジェクトをキーにしたキャッシュ)
const docLineIndexCache = new WeakMap();
function docChunkLineRange(doc, chunkIndex) {
  const DR = window.DocReader;
  if (!DR || !doc || typeof doc.text !== 'string' || !Array.isArray(doc.chunks)) return null;
  let li = docLineIndexCache.get(doc);
  if (!li) {
    // chunkText の既定 (500文字 / 重なり100) と同じ重なりで位置を計算する
    li = { starts: DR.lineStarts(doc.text), offs: DR.chunkOffsets(doc.chunks, 100) };
    docLineIndexCache.set(doc, li);
  }
  const off = li.offs[chunkIndex];
  if (off === undefined) return null;
  return DR.lineRangeOf(li.starts, off, off + String(doc.chunks[chunkIndex] || '').length);
}

// ─── Utility: コサイン類似度 ───
// サーバー側 ragCosineSim と挙動を揃える
function cosineSim(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-10);
}

// ─── PDFテキスト抽出 (PDF.js, OCR済みPDFのテキストレイヤーから抽出) ───
// 大きいPDFでもページ単位で逐次処理するためメモリ効率が良い
// onProgress(currentPage, totalPages) で進捗を通知
async function extractPdfText(file, onProgress) {
  if (typeof pdfjsLib === 'undefined') {
    throw new Error('PDF.jsの読み込みに失敗しました (CDN https://cdnjs.cloudflare.com にアクセスできない可能性があります)');
  }
  // PDF.js の worker を指定 (同じバージョンのCDNを使う)
  if (!pdfjsLib.GlobalWorkerOptions.workerSrc) {
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const parts = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    if (onProgress) onProgress(i, pdf.numPages);
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    // テキストアイテムを順番に連結 (PDF構造上の自然な順序)
    const pageText = content.items.map(it => it.str).join(' ');
    if (pageText.trim()) {
      parts.push(`[Page ${i}]\n${pageText}`);
    }
    // メモリ解放
    page.cleanup();
  }
  await pdf.destroy();
  const fullText = parts.join('\n\n');
  if (!fullText.trim()) {
    throw new Error('PDFからテキストを抽出できませんでした。スキャン画像のみで OCR されていない可能性があります');
  }
  return fullText;
}

// ─── Marked.js 設定 ───
marked.setOptions({
  breaks: true,
  gfm: true,
});

// ─── カスタムRenderer: コードブロックにヘッダー追加 ───
const renderer = new marked.Renderer();
renderer.code = function(arg1, arg2) {
  // marked v12+: arg1 = { text, lang } / older: arg1 = code, arg2 = lang
  const text = (typeof arg1 === 'object' && arg1 !== null) ? (arg1.text || arg1.code || '') : (arg1 || '');
  const rawLanguage = (typeof arg1 === 'object' && arg1 !== null) ? (arg1.lang || arg1.language || '') : (arg2 || '');
  // フェンスの言語名はモデル出力なので、class属性やonclickに混ぜる前に安全な文字だけへ絞る
  const language = String(rawLanguage || '').replace(/[^\w+#.\-]/g, '').slice(0, 30);
  let highlighted;
  if (language && hljs.getLanguage(language)) {
    try { highlighted = hljs.highlight(text, { language }).value; } catch { highlighted = text; }
  } else {
    try { highlighted = hljs.highlightAuto(text).value; } catch { highlighted = text; }
  }
  // 重要: ID は code テキストのハッシュから決定的に生成する
  // Math.random() を使うと再レンダリングのたびに ID が変わり、
  // ユーザーが「▶ 実行」を押した直後の再レンダリングで output-<id> が消滅する
  // → runPython() の document.getElementById() が失敗して結果が表示されない
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
  }
  const id = 'code-' + Math.abs(hash).toString(36) + '-' + text.length;
  const isPython = /^py(thon[23]?)?$/.test(language);
  const isPreviewable = /^(html|threejs|three\.js|3d|webgl|canvas)$/.test(language);
  const isDataTable = /^(csv|tsv)$/.test(language.toLowerCase());
  let actionBtns = '';
  if (isPython) {
    actionBtns += '<button class="run-btn" onclick="runPython(\'' + id + '\', this)">▶ 実行</button>';
  }
  if (isPreviewable) {
    actionBtns += '<button class="run-btn preview-btn" onclick="runPreview(\'' + id + '\', this)">▶ プレビュー</button>';
  }
  if (isDataTable) {
    // 生成した CSV/TSV を ML データテーブル / ファインチューニング教師データへ登録
    actionBtns += '<button class="run-btn csvreg-btn" onclick="registerCsvData(\'' + id + '\', \'' + language.toLowerCase() + '\')">📊 学習に登録</button>';
  }
  return '<div class="code-block-wrapper"><div class="code-header"><span>' + (language || 'code') + '</span><div class="code-header-actions">' + actionBtns + '<button class="copy-btn" onclick="copyCode(this, \'' + id + '\')">コピー</button><button class="copy-btn dl-btn" onclick="downloadCode(this, \'' + id + '\', \'' + language + '\')">ダウンロード</button></div></div><pre><code id="' + id + '" class="hljs language-' + language + '">' + highlighted + '</code></pre><div id="output-' + id + '"></div></div>';
};
// ─── カスタムRenderer: 飛べないリンクは素のテキストに落とす ───
// RAG の出典をモデルが Markdown のリンク記法で書き出すことがある。
// 例: 「[219](テラメカニックス-走行力学-.md)」
// これは相対パスなので現在のURL (/chat/xxx) に連結され、存在しないページへの
// リンクになる。しかもファイル名はモデルが書き崩していて手掛かりにもならない。
// http(s)/mailto/アンカー/絶対パス以外はリンクにせず、文字として表示する。
renderer.link = function (arg1, title, text) {
  // marked v12 は (href, title, text)。将来版のオブジェクト形式にも備える
  const isObj = typeof arg1 === 'object' && arg1 !== null;
  const href = String(isObj ? (arg1.href || '') : (arg1 || ''));
  const ttl = String(isObj ? (arg1.title || '') : (title || ''));
  const label = String(isObj ? (arg1.text || '') : (text || ''));
  // /chat/<何か>.md は存在しない。モデルがフルURLで出典を捏造した時の形なので弾く
  const bogusDoc = /\/chat\/[^?#]*\.md$/i.test(href);
  const navigable = /^(https?:\/\/|mailto:|#|\/)/i.test(href) && !bogusDoc;
  if (!navigable) return label || href;
  const q = (s) => s.replace(/"/g, '&quot;');
  return '<a href="' + q(href) + '"' + (ttl ? ' title="' + q(ttl) + '"' : '')
    + ' target="_blank" rel="noreferrer noopener">' + label + '</a>';
};
marked.use({ renderer });

// ─── uploads/ragfiles 配下のファイルURL ───
// カテゴリ付きの資料は "カテゴリ/名前.pdf" のような相対パスなので、
// パスの区切りを保ったままセグメント単位でエンコードする
// (全体を encodeURIComponent すると "/" が %2F になり、プロキシ環境で扱いが揺れる)
function ragFileUrl(relName) {
  return '/uploads/ragfiles/' + String(relName || '').split('/').map(encodeURIComponent).join('/');
}

// ─── コピー関数（グローバル）───
window.copyCode = function(btn, id) {
  const el = document.getElementById(id);
  if (!el) return;
  const text = el.textContent;
  const onSuccess = () => {
    btn.textContent = 'コピー済';
    btn.classList.add('copied');
    setTimeout(() => { btn.textContent = 'コピー'; btn.classList.remove('copied'); }, 2000);
  };
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(onSuccess).catch(() => fallbackCopy(text, onSuccess));
  } else {
    fallbackCopy(text, onSuccess);
  }
};
function fallbackCopy(text, cb) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); cb(); } catch {}
  document.body.removeChild(ta);
}

// ─── コードのダウンロード（グローバル）───
// 生成コードを UTF-8 (BOMなし) のファイルとして保存する。JSの文字列を Blob に
// 渡すと UTF-8 でエンコードされる。BOM を付けないのは、シバン行のあるスクリプトや
// JSON・設定ファイルが BOM で壊れることがあるため (コードファイルの標準は BOM なし)。
// 拡張子はフェンスの言語名から引く。知らない言語は .txt。
const CODE_DOWNLOAD_EXT = {
  python: 'py', python2: 'py', python3: 'py', py: 'py',
  javascript: 'js', js: 'js', jsx: 'jsx', typescript: 'ts', ts: 'ts', tsx: 'tsx',
  html: 'html', htm: 'html', css: 'css', json: 'json', xml: 'xml', svg: 'svg',
  bash: 'sh', sh: 'sh', shell: 'sh', zsh: 'sh', bat: 'bat', powershell: 'ps1',
  sql: 'sql', yaml: 'yml', yml: 'yml', toml: 'toml', ini: 'ini', dockerfile: 'dockerfile',
  markdown: 'md', md: 'md', csv: 'csv', tsv: 'tsv', text: 'txt', txt: 'txt', plaintext: 'txt',
  c: 'c', h: 'h', cpp: 'cpp', 'c++': 'cpp', hpp: 'hpp', java: 'java',
  csharp: 'cs', cs: 'cs', 'c#': 'cs', go: 'go', rust: 'rs', ruby: 'rb', php: 'php',
  kotlin: 'kt', swift: 'swift', scala: 'scala', r: 'r', dart: 'dart', lua: 'lua', perl: 'pl',
};
window.downloadCode = function(btn, id, lang) {
  const el = document.getElementById(id);
  if (!el) return;
  const text = el.textContent;
  const ext = CODE_DOWNLOAD_EXT[String(lang || '').toLowerCase()] || 'txt';
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const name = `code_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${ext}`;
  try {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    btn.textContent = '保存しました';
    btn.classList.add('copied');
    setTimeout(() => { btn.textContent = 'ダウンロード'; btn.classList.remove('copied'); }, 2000);
  } catch {}
};

// ─── CSV/TSV の「学習に登録」（グローバル）───
// チャットが生成した CSV/TSV コードブロックを、ML データテーブル (DuckDB) や
// ファインチューニングの教師データとして登録するダイアログを開く。
// コードブロックは Markdown レンダラーが HTML 文字列として生成するため、
// React (App) 側へは CustomEvent で橋渡しする (App が拾ってダイアログ表示)。
window.registerCsvData = function(id, lang) {
  const el = document.getElementById(id);
  if (!el) return;
  window.dispatchEvent(new CustomEvent('ogc:register-csv', {
    detail: { content: el.textContent, lang: String(lang || '').toLowerCase() === 'tsv' ? 'tsv' : 'csv' },
  }));
};

// ─── Python 実行関数（グローバル）───
window.runPython = function(codeId, btn) {
  const codeEl = document.getElementById(codeId);
  const outputEl = document.getElementById('output-' + codeId);
  if (!codeEl || !outputEl) return;

  const code = codeEl.textContent;
  btn.textContent = '⏳ 実行中...';
  btn.classList.add('running');
  btn.disabled = true;

  // WebSocket接続
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(protocol + '//' + location.host + '/ws/python');
  const outputId = 'term-body-' + codeId;
  const inputId = 'term-input-' + codeId;
  const inputRowId = 'term-input-row-' + codeId;

  // 初期UI
  outputEl.innerHTML =
    '<div class="code-output">' +
      '<div class="code-output-header" style="color:var(--orange)"><span>⏳ 実行中...</span><button class="terminal-kill-btn" onclick="killPython(\'' + codeId + '\')">■ 停止</button></div>' +
      '<div class="code-output-body" id="' + outputId + '"></div>' +
      '<div class="terminal-input-row" id="' + inputRowId + '">' +
        '<span class="terminal-prompt">›</span>' +
        '<input class="terminal-stdin" id="' + inputId + '" placeholder="入力してEnter..." />' +
        '<button class="terminal-send-btn" onclick="sendStdin(\'' + codeId + '\')">送信</button>' +
      '</div>' +
    '</div>';

  // stdin入力のEnterキー対応
  setTimeout(() => {
    const inp = document.getElementById(inputId);
    if (inp) {
      inp.addEventListener('keydown', function(e) {
        if (e.key === 'Enter') { e.preventDefault(); sendStdin(codeId); }
      });
      inp.focus();
    }
  }, 50);

  // WebSocketを要素に紐付け
  outputEl._ws = ws;

  ws.onopen = function() {
    ws.send(JSON.stringify({ type: 'run', code: code }));
  };

  ws.onmessage = function(event) {
    const msg = JSON.parse(event.data);
    const body = document.getElementById(outputId);
    if (!body) return;

    if (msg.type === 'stdout') {
      body.innerHTML += escapeHtml(msg.data);
      body.scrollTop = body.scrollHeight;
    }
    if (msg.type === 'stderr') {
      body.innerHTML += '<span style="color:var(--red)">' + escapeHtml(msg.data) + '</span>';
      body.scrollTop = body.scrollHeight;
    }
    if (msg.type === 'image') {
      // Python matplotlib で生成された画像を表示
      // filename が "plots/xxx.png" なら /plots/xxx.png（自動生成画像）
      // それ以外は /files/xxx.png（ユーザーが明示的にsavefigしたuploads配下）
      const url = (msg.filename.startsWith('plots/')
        ? '/' + msg.filename
        : '/files/' + encodeURIComponent(msg.filename)) + '?t=' + Date.now();
      const displayName = msg.filename.replace(/^plots\//, '');
      const imgHtml = '<div style="margin:8px 0;padding:8px;background:var(--bg-primary);border-radius:6px;">'
        + '<img src="' + url + '" style="max-width:100%;height:auto;display:block;cursor:zoom-in;border-radius:4px;" '
        + 'onclick="window.open(this.src, \'_blank\')" alt="' + escapeHtml(displayName) + '">'
        + '<div style="display:flex;align-items:center;justify-content:space-between;font-size:11px;color:var(--text-muted);margin-top:6px;gap:8px;">'
        + '<span>📊 ' + escapeHtml(displayName) + '</span>'
        + '<button onclick="window.attachImageToChat(\'' + escapeHtml(msg.filename) + '\')" '
        + 'style="background:var(--accent-dim);border:1px solid var(--accent);color:var(--accent);padding:3px 10px;border-radius:4px;cursor:pointer;font-size:11px;font-weight:600;">'
        + '📎 チャットに添付</button>'
        + '</div>'
        + '</div>';
      body.innerHTML += imgHtml;
      body.scrollTop = body.scrollHeight;
    }
    if (msg.type === 'exit') {
      const isError = msg.exitCode !== 0;
      // ヘッダーを完了に更新
      const header = outputEl.querySelector('.code-output-header');
      if (header) {
        header.className = 'code-output-header ' + (isError ? 'error' : 'success');
        header.innerHTML = '<span>' + (isError ? '❌ エラー' : '✅ 実行完了') + '</span><span class="exit-code">exit: ' + msg.exitCode + '</span>';
      }
      // 入力欄を非表示
      const inputRow = document.getElementById(inputRowId);
      if (inputRow) inputRow.style.display = 'none';
      // ボタン復帰
      btn.textContent = '▶ 実行';
      btn.classList.remove('running');
      btn.disabled = false;
      ws.close();
    }
  };

  ws.onerror = function() {
    outputEl.innerHTML = '<div class="code-output"><div class="code-output-header error">❌ WebSocket接続エラー</div></div>';
    btn.textContent = '▶ 実行';
    btn.classList.remove('running');
    btn.disabled = false;
  };

  ws.onclose = function() {
    outputEl._ws = null;
  };
};

// ─── stdin 送信 ───
window.sendStdin = function(codeId) {
  const outputEl = document.getElementById('output-' + codeId);
  const inputEl = document.getElementById('term-input-' + codeId);
  const bodyEl = document.getElementById('term-body-' + codeId);
  if (!outputEl || !inputEl || !outputEl._ws) return;

  const value = inputEl.value;
  inputEl.value = '';

  // 入力をターミナルに表示
  if (bodyEl) {
    bodyEl.innerHTML += '<span style="color:var(--accent)">' + escapeHtml(value) + '</span>\n';
    bodyEl.scrollTop = bodyEl.scrollHeight;
  }

  outputEl._ws.send(JSON.stringify({ type: 'stdin', data: value }));
  inputEl.focus();
};

// ─── プロセス停止 ───
window.killPython = function(codeId) {
  const outputEl = document.getElementById('output-' + codeId);
  if (outputEl && outputEl._ws) {
    outputEl._ws.send(JSON.stringify({ type: 'kill' }));
  }
};

// ─── コードプレビュー（Three.js / HTML）───
window.runPreview = function(codeId, btn) {
  const codeEl = document.getElementById(codeId);
  const outputEl = document.getElementById('output-' + codeId);
  if (!codeEl || !outputEl) return;

  // 既にプレビュー中なら閉じる
  if (outputEl.querySelector('.code-preview-container')) {
    outputEl.innerHTML = '';
    btn.textContent = '▶ プレビュー';
    return;
  }

  const code = codeEl.textContent;
  btn.textContent = '✕ 閉じる';

  // Three.js CDN（正規URL）
  const THREE_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js';
  const ORBIT_CDN = 'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/controls/OrbitControls.js';
  const threeScriptTags = '<script src="' + THREE_CDN + '"><\/script>'
    + '<script src="' + ORBIT_CDN + '"><\/script>'
    + '<script>window.OrbitControls=THREE.OrbitControls;<\/script>';

  const needsThree = /THREE[\.\(]/i.test(code);

  // LLMが生成した壊れたThree.js読み込みタグを除去する正規表現
  const badThreeRe = /<script[^>]*src=["'][^"']*(?:three|THREE)[^"']*["'][^>]*><\/script>/gi;

  let htmlContent = code;

  // コードが完全なHTMLでない場合、ラッピング
  if (!/<html[\s>]/i.test(code)) {
    const hasScript = /<script/i.test(code);
    let body = code;

    // LLMが生成した壊れたThree.js scriptタグを除去
    if (needsThree) {
      body = body.replace(badThreeRe, '');
    }

    // スクリプトタグなし = JSコードそのもの
    if (!hasScript && !/<body/i.test(body)) {
      body = '<script>' + body + '<\/script>';
    }

    htmlContent = '<!DOCTYPE html><html><head><meta charset="utf-8">'
      + '<style>body{margin:0;overflow:hidden;background:#000;}canvas{display:block;}</style>'
      + (needsThree ? threeScriptTags : '')
      + '</head><body>' + body + '</body></html>';
  } else {
    // 完全なHTML — LLMのThree.jsタグを正規CDNに強制置換
    if (needsThree) {
      // 既存のThree.js読み込みタグを全て除去
      htmlContent = htmlContent.replace(badThreeRe, '');
      // head内に正規CDNを注入
      if (/<head[^>]*>/i.test(htmlContent)) {
        htmlContent = htmlContent.replace(/<head[^>]*>/i, '$&' + threeScriptTags);
      } else {
        htmlContent = htmlContent.replace(/<html[^>]*>/i, '$&<head>' + threeScriptTags + '</head>');
      }
    }
  }

  // import文をグローバルTHREEに書き換え（ESM → UMD対応）
  htmlContent = htmlContent.replace(/import\s+\*\s+as\s+THREE\s+from\s+['"][^'"]*['"]\s*;?/g, '// THREE is loaded globally');
  htmlContent = htmlContent.replace(/import\s+THREE\s+from\s+['"][^'"]*['"]\s*;?/g, '// THREE is loaded globally');
  // three/examples, three/addons 等のimportはコメント化（シムで定義済み）— from 'three' より先に処理
  htmlContent = htmlContent.replace(/import\s+\{[^}]*\}\s+from\s+['"][^'"]*(?:examples|addons|jsm?|controls)[^'"]*['"]\s*;?/g,
    '// import removed (loaded globally)');
  htmlContent = htmlContent.replace(/import\s+\{\s*([^}]+)\}\s+from\s+['"]three['"]\s*;?/g, 'const { $1 } = THREE;');
  // type="module" を除去（UMDで読み込むため）
  htmlContent = htmlContent.replace(/<script\s+type=["']module["']/gi, '<script');
  const errorHelper = '<script>'
    + 'window.onerror=function(m,s,l,c,e){'
    + 'var d=document.createElement("div");'
    + 'd.style.cssText="position:fixed;bottom:0;left:0;right:0;background:rgba(220,40,40,0.9);color:#fff;padding:8px 12px;font:12px monospace;z-index:9999;white-space:pre-wrap;";'
    + 'd.textContent="Error: "+m+"\\n  at line "+l;'
    + 'document.body.appendChild(d);'
    + 'setTimeout(function(){d.remove()},8000);'
    + '};'
    + '<\/script>';
  htmlContent = htmlContent.replace(/<\/body>/i, errorHelper + '</body>');

  outputEl.innerHTML =
    '<div class="code-preview-container">'
    + '<div class="code-preview-header">'
    + '<span>プレビュー</span>'
    + '<div style="display:flex;gap:6px;align-items:center;">'
    + '<div class="code-preview-resize">'
    + '<button onclick="resizePreview(\'' + codeId + '\',300)" title="小">S</button>'
    + '<button class="active" onclick="resizePreview(\'' + codeId + '\',400)" title="中">M</button>'
    + '<button onclick="resizePreview(\'' + codeId + '\',600)" title="大">L</button>'
    + '<button onclick="resizePreview(\'' + codeId + '\',800)" title="特大">XL</button>'
    + '</div>'
    + '<button class="code-preview-close" onclick="closePreview(\'' + codeId + '\')">✕</button>'
    + '</div>'
    + '</div>'
    + '<iframe class="code-preview-iframe" id="preview-' + codeId + '" sandbox="allow-scripts"></iframe>'
    + '</div>';

  const iframe = document.getElementById('preview-' + codeId);
  iframe.srcdoc = htmlContent;
};

window.closePreview = function(codeId) {
  const outputEl = document.getElementById('output-' + codeId);
  if (outputEl) outputEl.innerHTML = '';
  // ボタンを元に戻す
  const wrapper = document.getElementById(codeId)?.closest('.code-block-wrapper');
  if (wrapper) {
    const btn = wrapper.querySelector('.preview-btn');
    if (btn) btn.textContent = '▶ プレビュー';
  }
};

window.resizePreview = function(codeId, height) {
  const iframe = document.getElementById('preview-' + codeId);
  if (iframe) iframe.style.height = height + 'px';
  // ボタンのactive状態更新
  const container = iframe?.closest('.code-preview-container');
  if (container) {
    container.querySelectorAll('.code-preview-resize button').forEach(b => {
      b.classList.toggle('active', parseInt(b.getAttribute('onclick').match(/\d+/)?.[0]) === height);
    });
  }
};

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ─── 数式の照合 ─────────────────────────────────────────
// 資料の本文は ragSources[].text として手元にあるので、回答に書かれた数式が
// 本当にそこから写されたものかを、モデルに聞かずに文字列比較で確かめられる。
// DRY サンプラーが原因で n が \infty に化けた件は、これで検出できる。
//
// 注意: ここで見ているのは「渡した資料どおりに書いたか」であって、
// 「式が正しいか」ではない。OCR が間違っていれば、忠実に写した時点で一致する。
function extractMathSpans(text) {
  // コードブロック内の $ は数式ではないので先に落とす
  const s = String(text || '').replace(/```[\s\S]*?```/g, '');
  // OCR の出力は不揃いで、同じ本でも $$…$$ のページと \begin{equation} の
  // ページが混ざる。どちらも数式として扱わないと照合対象から漏れる
  const re = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\begin\{(?:equation|align|gather|displaymath)\*?\}([\s\S]+?)\\end\{(?:equation|align|gather|displaymath)\*?\}|\$([^$\n]+?)\$|\\\(([\s\S]+?)\\\)/g;
  const out = [];
  let m;
  while ((m = re.exec(s)) !== null) {
    // $$…$$ / \[…\] / \begin{equation} はブロック数式。「これが式です」と
    // 提示している箇所。インラインは文中で項を取り出して説明していることが
    // 多いので扱いを分ける
    const display = m[1] != null || m[2] != null || m[3] != null;
    const body = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '').trim();
    if (body) out.push({ raw: body, display });
  }
  return out;
}

// 表記ゆれの吸収。$ と $$ の違い、\left\right の有無、空白や波括弧の付け方で
// 不一致にしたくない。両辺に同じ正規化をかけるので、比較としては壊れない
function normalizeMath(s) {
  return String(s || '')
    // 式番号 (\tag{5.3}) は資料側にしか無いことが多く、比較の邪魔になる
    .replace(/\\tag\*?\{[^}]*\}/g, '')
    // \text{ のとき, } のような説明文は式そのものではないので中身ごと落とす。
    // 資料側は式だけが載っているため、残すと必ず不一致になる
    .replace(/\\(?:text|textrm|textbf|mathrm)\{[^}]*\}/g, '')
    .replace(/\\left|\\right|\\displaystyle|\\quad|\\qquad|\\cdot|\\[,;:!]/g, '')
    // 添字・上付きの記号は落とす。OCR は n1 / n_1 / n^{1} を揺れて出すので、
    // ここを区別すると同じ式が不一致になる ($k_1\{s_0(X)\}^{n_1}$ と ^{n1} など)。
    // 位置の情報は文字の並び順として残るので、式の取り違えは検出できる
    .replace(/[_^]/g, '')
    .replace(/[{}\s]/g, '');
}

// 短い式は何にでも一致してしまい情報量が無いので対象外にする。
// ただしブロック数式 ($$…$$) は「これが式です」という主張なので、
// 文中で記号に触れているだけのインラインより短くても判定する。
// p_m = \frac{W}{2BD} は正規化して12字 (添字記号を落とすので14字→12字)。
// 25字では取りこぼしていた
const MATH_MIN_LEN = 25;          // インライン数式
const MATH_MIN_LEN_DISPLAY = 10;  // ブロック数式

// 2文字組の重なりで似ている度合いを測る (Dice係数)。外部ライブラリ不要で、
// 記号の並びのような短い文字列でも素直に効く
function diceSimilarity(a, b) {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const g = a.slice(i, i + 2);
    grams.set(g, (grams.get(g) || 0) + 1);
  }
  let hit = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const g = b.slice(i, i + 2);
    const c = grams.get(g) || 0;
    if (c > 0) { grams.set(g, c - 1); hit++; }
  }
  return (2 * hit) / ((a.length - 1) + (b.length - 1));
}

// 食い違っている部分だけを切り出す。共通の先頭と末尾を落として真ん中を残す。
// ε が係数から分母へ移ったような違いは、これで一目で分かる
function diffMiddle(a, b) {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  return {
    head: a.slice(0, s),
    aMid: a.slice(s, a.length - e),
    bMid: b.slice(s, b.length - e),
    tail: e ? a.slice(a.length - e) : '',
  };
}

function checkMathAgainstSources(content, ragSources) {
  const sources = ragSources || [];
  if (!sources.length) return null;
  const srcNorm = sources.map(s => normalizeMath(s.text));
  // 資料側の数式も抜いておく。一致しなかった時に「原文はこう」と並べるため
  const srcSpans = [];
  for (const s of sources) {
    for (const { raw } of extractMathSpans(s.text)) {
      const key = normalizeMath(raw);
      if (key.length >= MATH_MIN_LEN_DISPLAY) srcSpans.push({ raw, key, src: s });
    }
  }
  const spans = extractMathSpans(content)
    .map(f => ({ ...f, key: normalizeMath(f.raw) }))
    .filter(f => f.key.length >= (f.display ? MATH_MIN_LEN_DISPLAY : MATH_MIN_LEN));
  if (!spans.length) return null;

  // 条件と式を1本の数式に詰め込んだ回答への保険:
  //   $$0 \leq s_0(X) \leq H \text{ のとき, } \quad p_0(X) = k_1\{s_0(X)\}^{n_1}$$
  // 資料側は式ごとに分かれて載っているので、丸ごとでは決して一致しない。
  // \text{…} と \quad を切れ目として分解し、断片が全て資料にあれば一致とみなす
  const mathParts = (raw) => String(raw)
    .split(/\\(?:text|textrm|textbf|mathrm)\{[^}]*\}|\\q?quad/g)
    .map(normalizeMath)
    .filter(k => k.length >= MATH_MIN_LEN_DISPLAY);

  const matched = [];    // 資料の本文にそのまま在る
  const unmatched = [];  // 在らず、かつ「本来こうだ」と示せる
  const unverified = []; // 在らず、示すものも無い (判定を保留する)
  for (const f of spans) {
    if (srcNorm.some(src => src.includes(f.key))) { matched.push(f.raw); continue; }
    // 丸ごとでは無くても、条件と式に分解した断片が全て資料にあるなら一致
    const parts = mathParts(f.raw);
    if (parts.length > 1 && parts.every(k => srcNorm.some(src => src.includes(k)))) {
      matched.push(f.raw); continue;
    }
    // 一番近い資料側の式を探す。無関係な式を並べると却って混乱するので閾値を置く
    let best = null, bestScore = 0;
    for (const c of srcSpans) {
      const sc = diceSimilarity(f.key, c.key);
      if (sc > bestScore) { bestScore = sc; best = c; }
    }
    const near = bestScore >= 0.55 ? best : null;
    // 対応する式を示せない時は「不一致」と断定しない。理由が3つあり得て、
    // どれなのか判別できないため:
    //   ・モデルが書き換えた
    //   ・モデルが式を変形・分解して説明した (正しい)
    //   ・資料側の OCR が数式を LaTeX 化できていない (正しい)
    // 実際、p_m = \frac{W}{2BD} に対して資料は "pm = W2BD" と分数の横線が
    // 落ちた状態で、意味は同じなのに文字列は一致しない。
    // ここを警告にすると、正しい回答が毎回警告されて信用されなくなる。
    if (!near) {
      // インラインは項の説明であることが多いので黙る。ブロックは中立の印を出す
      if (f.display) unverified.push(f.raw);
      continue;
    }
    unmatched.push({ raw: f.raw, near });
  }
  const total = matched.length + unmatched.length + unverified.length;
  if (!total) return null;   // 「数式0本は資料どおりです」は意味を成さない
  return { total, matched, unmatched, unverified };
}

/**
 * 照合結果を数式そのものの位置に貼る。
 * 出典欄にまとめて出すと、どの式のことなのか本文と突き合わせないと分からない。
 * verdicts は「正規化した式 → 判定」の Map (checkMathAgainstSources が作る)。
 */
function mathVerdictMap(check) {
  if (!check) return null;
  const m = new Map();
  for (const raw of check.matched || []) m.set(normalizeMath(raw), { ok: true });
  for (const u of check.unmatched || []) m.set(normalizeMath(u.raw), { ok: false, near: u.near });
  for (const raw of check.unverified || []) m.set(normalizeMath(raw), { ok: null });
  return m.size ? m : null;
}

// 一致しなかった式の下に、資料側の式と食い違い部分を並べる HTML を作る。
//
// 要素はすべてインライン (span/code/mark) にすること。数式は marked が作った
// <p> の中へ後から差し込まれるので、<div> を混ぜるとブラウザが <p> を閉じてしまい、
// この塊が数式の外へ飛び出す。見た目はCSSの display:block で作る。
function mathDiffHtml(raw, near) {
  if (!near) {
    return '<span class="math-chk-note">取得した資料の本文に、これに近い式が見つかりませんでした</span>';
  }
  const d = diffMiddle(raw, near.raw);
  const row = (label, cls, mid) =>
    '<span class="math-chk-row"><span class="math-chk-tag ' + cls + '">' + label + '</span>'
    + '<code>' + escapeHtml(d.head) + '<mark>' + escapeHtml(mid) + '</mark>' + escapeHtml(d.tail) + '</code></span>';
  return '<span class="math-chk-diff">'
    + row('回答', 'ans', d.aMid)
    + row('資料', 'src', d.bMid)
    + '<span class="math-chk-note">' + escapeHtml(near.src.label)
    + (near.src.pageText ? ' p.' + escapeHtml(near.src.pageText) : '') + ' より</span>'
    + '</span>';
}

// ─── LaTeX レンダリング ───
function renderLatex(text, verdicts) {
  if (!text || typeof katex === 'undefined') return text;

  const placeholders = [];
  let idx = 0;

  function placeholder(html) {
    const key = '\x00MATH' + (idx++) + '\x00';
    placeholders.push({ key, html });
    return key;
  }

  function renderKatex(expr, displayMode) {
    let html;
    try {
      html = katex.renderToString(expr, { displayMode, throwOnError: false, trust: true });
    } catch {
      html = '<code>' + escapeHtml(expr) + '</code>';
    }
    const v = verdicts && verdicts.get(normalizeMath(expr));
    if (!v) return html;
    if (v.ok === true) {
      return '<span class="math-chk ok" title="取得した資料の本文と一致します（資料自体の正しさまでは保証しません）">'
        + html + '<span class="math-chk-badge">✓ 資料と一致</span></span>';
    }
    if (v.ok === null) {
      // 資料側に対応する式が見つからない。書き換えなのか、式を変形したのか、
      // 資料の OCR が数式を LaTeX 化できていないのか、区別できない
      return '<span class="math-chk unk" title="資料側に対応する式が見つからず、照合できませんでした。誤りとは限りません（資料のOCRが数式を取れていない場合もここに入ります）">'
        + html + '<span class="math-chk-badge">? 照合できず</span></span>';
    }
    return '<span class="math-chk ng" title="取得した資料の本文と一致しません">'
      + html + '<span class="math-chk-badge">⚠ 資料と不一致</span>'
      + (displayMode ? mathDiffHtml(expr, v.near) : '') + '</span>';
  }

  // コードブロック保護: ```...``` をプレースホルダーに退避
  const codeBlocks = [];
  let cbIdx = 0;
  text = text.replace(/```[\s\S]*?```/g, (m) => {
    const k = '\x00CODE' + (cbIdx++) + '\x00';
    codeBlocks.push({ key: k, text: m });
    return k;
  });

  // インラインコード保護: `...` をプレースホルダーに退避
  const inlineCodes = [];
  let icIdx = 0;
  text = text.replace(/`[^`\n]+`/g, (m) => {
    const k = '\x00IC' + (icIdx++) + '\x00';
    inlineCodes.push({ key: k, text: m });
    return k;
  });

  // ブロック数式: $$ ... $$ or \[ ... \]
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_, expr) => placeholder(renderKatex(expr.trim(), true)));
  text = text.replace(/\\\[([\s\S]+?)\\\]/g, (_, expr) => placeholder(renderKatex(expr.trim(), true)));
  // OCR が \begin{equation} 形式で出すことがある。KaTeX はこの環境名を解さないので
  // 中身だけ取り出してブロック数式として描画する (\tag は KaTeX が解釈できる)
  text = text.replace(/\\begin\{(?:equation|displaymath)\*?\}([\s\S]+?)\\end\{(?:equation|displaymath)\*?\}/g,
    (_, expr) => placeholder(renderKatex(expr.trim(), true)));

  // インライン数式: $ ... $ or \( ... \)（ただし $5 や $10 のような通貨表記は除外）
  //
  // 通貨の除外を「開き $ の直後が数字＋空白なら数式でない」で判定すると、
  // $0 \leq s_0(X) \leq H$ のように数字で始まる式まで弾かれる。しかも弾かれた
  // 開き $ の次に見つかる $ が「開き」として使われるため、以降の $ の対応が
  // 1つずつずれ、式の間の日本語 (「のとき」等) が数式として描画される。
  // そこで除外はコールバック側で内容を見て決める:
  //   数字で始まり、空白を含み、LaTeX らしい文字を1つも含まないものだけ通貨とみなす
  //   ("5 と " → 通貨 / "0 \leq s_0(X) \leq H" → 数式 / "1/6" → 数式)
  const looksLikeCurrency = (e) => /^\d/.test(e) && /\s/.test(e) && !/[\\^_={}<>/]/.test(e);
  text = text.replace(/(?<!\$)\$(?!\$)([^\n$]+?)\$(?!\$)/g, (m, expr) => {
    const e = expr.trim();
    if (!e || looksLikeCurrency(e)) return m;
    return placeholder(renderKatex(e, false));
  });
  text = text.replace(/\\\(([\s\S]+?)\\\)/g, (_, expr) => placeholder(renderKatex(expr.trim(), false)));

  // コードブロック・インラインコードを復元
  inlineCodes.forEach(({ key, text: t }) => { text = text.replace(key, t); });
  codeBlocks.forEach(({ key, text: t }) => { text = text.replace(key, t); });

  // 日本語/中国語/韓国語に隣接する **...** の周囲にゼロ幅空白を挿入してMarkdownの太字を有効化
  // CommonMark仕様の "Intraword Emphasis" 制約への対策
  // 例: 気温は**24℃**程度  →  気温は​**24℃**​程度
  // 例: **「Matrix Core」**と呼ばれる  →  **​「Matrix Core」​**​と呼ばれる
  // 対象: 漢字/ひらがな/カタカナ/ハングル + CJK記号・句読点（「」『』、。…など）+ 全角英数記号
  // \uFF00-\uFFEF: 半角・全角形（全角英数、句読点）
  // \u3000-\u303F: CJK記号・句読点（、。「」『』〈〉…）
  // \u30FB: ・ (中黒)
  const CJK_CHAR = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u3000-\\u303F\\u30FB\\uFF00-\\uFFEF]';
  text = text.replace(new RegExp(`(${CJK_CHAR})\\*\\*(?=\\S)`, 'gu'), '$1\u200B**');
  text = text.replace(new RegExp(`(?<=\\S)\\*\\*(${CJK_CHAR})`, 'gu'), '**\u200B$1');

  // Markdown変換
  let html;
  try { html = marked.parse(text); } catch { html = text; }

  // 数式プレースホルダーを復元
  placeholders.forEach(({ key, html: h }) => { html = html.replace(key, h); });

  return html;
}

// ─── MarkdownContent コンポーネント ───
// MarkdownContent: メッセージのcontentをMarkdownレンダリング
// React.memo でラップして、contentが変わらなければ再レンダリングしない（出力DOMの保持のため重要）
const MarkdownContent = React.memo(function MarkdownContent({ content, mathSources }) {
  const ref = useRef(null);

  // 数式の照合結果。式そのものの位置にバッジを出すため、ここで作って
  // renderLatex に渡す。mathSources が null の間 (ストリーミング中) は照合しない
  const mathVerdicts = React.useMemo(
    () => mathVerdictMap(mathSources ? checkMathAgainstSources(content, mathSources) : null),
    [content, mathSources]);

  // [[gen_image:URL|encodedPrompt]] / [[gen_audio:URL|encodedText]] マーカーを
  // パースしてセグメントに分割。
  // 高速パス: マーカーが含まれていなければ分割せず単純レンダリング
  const segments = React.useMemo(() => {
    if (!content) return [];
    if (!content.includes('[[gen_image:') && !content.includes('[[gen_audio:') && !content.includes('[[gen_model:')) {
      return [{ type: 'text', value: content }];
    }
    const result = [];
    const regex = /\[\[gen_(image|audio|model):([^|\]]+)(?:\|([^\]]*))?\]\]/g;
    let lastIndex = 0;
    let match;
    while ((match = regex.exec(content)) !== null) {
      if (match.index > lastIndex) {
        result.push({ type: 'text', value: content.slice(lastIndex, match.index) });
      }
      if (match[1] === 'model') {
        // [[gen_model:GLB_URL|encodedPrompt|thumbUrl]] (encodeURIComponent は | を %7C にするので split で安全に分けられる)
        const [encPrompt = '', thumb = ''] = (match[3] || '').split('|');
        let prompt = '';
        try { prompt = decodeURIComponent(encPrompt); } catch { prompt = encPrompt; }
        result.push({ type: 'gen_model', url: match[2], prompt, thumb });
        lastIndex = regex.lastIndex;
        continue;
      }
      let metaText = '';
      try { metaText = decodeURIComponent(match[3] || ''); } catch { metaText = match[3] || ''; }
      if (match[1] === 'audio') {
        result.push({ type: 'gen_audio', url: match[2], text: metaText });
      } else {
        result.push({ type: 'gen_image', url: match[2], prompt: metaText });
      }
      lastIndex = regex.lastIndex;
    }
    if (lastIndex < content.length) {
      result.push({ type: 'text', value: content.slice(lastIndex) });
    }
    return result;
  }, [content]);

  const hasMarkers = segments.some(s => s.type === 'gen_image' || s.type === 'gen_audio' || s.type === 'gen_model');

  // マーカー無し: dangerouslySetInnerHTML でシンプルにレンダリング
  // React.memo で contentが変わらない限りこの関数自体が呼ばれないので、
  // 既に書き込まれた output-* の中身は再レンダリングで消えない
  if (!hasMarkers) {
    const html = renderLatex(content || '', mathVerdicts);
    return React.createElement('div', {
      ref,
      dangerouslySetInnerHTML: { __html: html },
    });
  }

  // マーカーがある場合: セグメント毎に描画
  return (
    <div ref={ref}>
      {segments.map((seg, i) => {
        if (seg.type === 'text') {
          if (!seg.value.trim()) return null;
          const html = renderLatex(seg.value, mathVerdicts);
          return <div key={i} dangerouslySetInnerHTML={{ __html: html }} />;
        }
        if (seg.type === 'gen_image') {
          return <GeneratedImage key={i} url={seg.url} prompt={seg.prompt} />;
        }
        if (seg.type === 'gen_audio') {
          return <GeneratedAudio key={i} url={seg.url} text={seg.text} />;
        }
        if (seg.type === 'gen_model') {
          return <GeneratedModel key={i} url={seg.url} prompt={seg.prompt} thumb={seg.thumb} />;
        }
        return null;
      })}
    </div>
  );
});

// ─── 生成画像コンポーネント ───
// チャット欄に小さなサムネイルで表示し、クリックでフルサイズプレビュー、
// ダウンロードボタンとプロンプトコピーボタンを提供する
function GeneratedImage({ url, prompt }) {
  const [showLightbox, setShowLightbox] = useState(false);
  const [copied, setCopied] = useState(false);

  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(prompt || '');
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  }

  function downloadImage() {
    // Blob経由でダウンロード（同一オリジンなのでCORSなし）
    const a = document.createElement('a');
    a.href = url;
    // ファイル名は URL のbasename or デフォルト
    const filename = url.split('/').pop() || `generated_${Date.now()}.png`;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  return (
    <>
      <div className="gen-image-card">
        <img
          src={url}
          alt={prompt || '生成画像'}
          className="gen-image-thumb"
          onClick={() => setShowLightbox(true)}
          loading="lazy"
        />
        <div className="gen-image-actions">
          {prompt && (
            <div className="gen-image-prompt" title={prompt}>
              <span className="gen-image-prompt-label">📝</span>
              <span className="gen-image-prompt-text">{prompt}</span>
            </div>
          )}
          <div className="gen-image-buttons">
            <button className="gen-image-btn" onClick={() => setShowLightbox(true)} title="拡大表示">
              🔍 拡大
            </button>
            <button className="gen-image-btn" onClick={downloadImage} title="画像をダウンロード">
              💾 保存
            </button>
            {prompt && (
              <button className="gen-image-btn" onClick={copyPrompt} title="プロンプトをコピー">
                {copied ? '✓ コピー済' : '📋 プロンプト'}
              </button>
            )}
          </div>
        </div>
      </div>
      {showLightbox && (
        <div className="gen-image-lightbox" onClick={() => setShowLightbox(false)}>
          <img src={url} alt={prompt || '生成画像'} onClick={e => e.stopPropagation()} />
          <button className="gen-image-lightbox-close" onClick={() => setShowLightbox(false)}>✕</button>
          <button className="gen-image-lightbox-download" onClick={(e) => { e.stopPropagation(); downloadImage(); }}>
            💾 ダウンロード
          </button>
        </div>
      )}
    </>
  );
}

// ─── 生成音声コンポーネント ───
// チャット欄に <audio controls> プレーヤーを表示し、再生とダウンロードを提供する。
//
// 重要: <audio src="/uploads/..."> に直接URLを渡すと、応答ストリーミング中の
// 再レンダリングでネットワーク読み込みが繰り返し中断され、ロードが完了せず
// 再生ボタンが押せない(HAVE_NOTHING, 0:00/0:00)状態になることがある。
// そこで一度 fetch でファイル全体を取得して Blob URL 化し、それを src に使う。
// Blobはメモリ上の完結リソースなので、再レンダリングの影響を受けず、長さも
// 即座に確定してシーク・再生が安定する。
function GeneratedAudio({ url, text }) {
  const [blobUrl, setBlobUrl] = useState(null);
  const [err, setErr] = useState(null);

  useEffect(() => {
    let cancelled = false;
    let objUrl = null;
    setBlobUrl(null);
    setErr(null);
    fetch(url, { credentials: 'same-origin' })
      .then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.blob();
      })
      .then(b => {
        if (cancelled) return;
        objUrl = URL.createObjectURL(b);
        setBlobUrl(objUrl);
      })
      .catch(e => { if (!cancelled) setErr(e.message); });
    return () => {
      cancelled = true;
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [url]);

  function downloadAudio() {
    const a = document.createElement('a');
    a.href = url;
    const filename = url.split('/').pop() || `speech_${Date.now()}.wav`;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  return (
    <div className="gen-audio-card">
      <div className="gen-audio-header">
        <span className="gen-audio-icon">🔊</span>
        {text && <span className="gen-audio-text" title={text}>{text}</span>}
      </div>
      {blobUrl ? (
        <audio key={blobUrl} className="gen-audio-player" src={blobUrl} controls preload="auto" />
      ) : (
        <div className="gen-audio-loading">{err ? `読み込み失敗: ${err}` : '音声を読み込み中…'}</div>
      )}
      <div className="gen-audio-actions">
        <button className="gen-image-btn" onClick={downloadAudio} title="音声をダウンロード">
          💾 保存
        </button>
      </div>
    </div>
  );
}

// ─── 生成3Dモデル (GLB) ビューア ───
// [[gen_model:GLB_URL|encodedPrompt|thumbUrl]] マーカーから描く。
// Three.js (r128、コードプレビューと同じ版) と GLTFLoader / OrbitControls を
// 最初に3Dモデルを表示する時だけ読み込む (通常のチャットでは読まない)。
const MODEL_VIEWER_LIBS = {
  three: 'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js',
  gltf: 'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/loaders/GLTFLoader.js',
  orbit: 'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/controls/OrbitControls.js',
};
// WebGL コンテキストはブラウザごとに上限 (16前後) があるので、同時に動かすビューアを絞る。
// 上限を超えた分はサムネイル表示にして、クリックで起動する
const MODEL_VIEWER_MAX_ACTIVE = 4;
let modelViewerActive = 0;
let threeLibsPromise = null;

function modelMarker(m) {
  return `[[gen_model:${m.url}|${encodeURIComponent(m.prompt || '')}|${m.thumb || ''}]]`;
}

function loadThreeForModelViewer() {
  const T = window.THREE;
  if (T && T.GLTFLoader && T.OrbitControls) return Promise.resolve(T);
  if (!threeLibsPromise) {
    const add = (src) => new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      el.onload = resolve;
      el.onerror = () => reject(new Error(`ライブラリを読み込めません: ${src}`));
      document.head.appendChild(el);
    });
    threeLibsPromise = (window.THREE ? Promise.resolve() : add(MODEL_VIEWER_LIBS.three))
      .then(() => Promise.all([
        window.THREE.GLTFLoader ? null : add(MODEL_VIEWER_LIBS.gltf),
        window.THREE.OrbitControls ? null : add(MODEL_VIEWER_LIBS.orbit),
      ]))
      .then(() => window.THREE)
      .catch((e) => { threeLibsPromise = null; throw e; });
  }
  return threeLibsPromise;
}

function GeneratedModel({ url, prompt, thumb }) {
  const stageRef = useRef(null);
  const cardRef = useRef(null);
  const viewRef = useRef(null);       // { controls, wireframe(on), dispose }
  const [phase, setPhase] = useState('idle');  // idle | waiting | loading | ready | error
  const [err, setErr] = useState(null);
  const [stats, setStats] = useState(null);
  const [autoRotate, setAutoRotate] = useState(true);
  const [wire, setWire] = useState(false);
  const [copied, setCopied] = useState(false);
  const [wantStart, setWantStart] = useState(false);
  const [force, setForce] = useState(false);   // 同時表示数の上限を超えていても、クリックされたら起動する

  // 画面に入ったら起動 (履歴に3Dモデルが多くても、見えていないものは WebGL を作らない)
  useEffect(() => {
    const el = cardRef.current;
    if (!el || wantStart) return;
    if (typeof IntersectionObserver === 'undefined') { setWantStart(true); return; }
    const io = new IntersectionObserver((entries) => {
      if (entries.some(e => e.isIntersecting)) { setWantStart(true); io.disconnect(); }
    }, { rootMargin: '200px' });
    io.observe(el);
    return () => io.disconnect();
  }, [wantStart]);

  useEffect(() => {
    if (!wantStart) return;
    if (!force && modelViewerActive >= MODEL_VIEWER_MAX_ACTIVE) { setPhase('waiting'); return; }
    let disposed = false;
    let raf = 0;
    let renderer = null;
    let ro = null;
    let counted = true;
    modelViewerActive++;
    setPhase('loading');
    setErr(null);

    loadThreeForModelViewer().then((THREE) => {
      if (disposed) return;
      const stage = stageRef.current;
      if (!stage) return;
      const w = stage.clientWidth || 320;
      const h = stage.clientHeight || 300;
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: false });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(w, h);
      renderer.outputEncoding = THREE.sRGBEncoding;
      renderer.setClearColor(0x000000, 0);
      stage.appendChild(renderer.domElement);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(40, w / h, 0.01, 1000);
      scene.add(new THREE.HemisphereLight(0xffffff, 0x444455, 1.1));
      const key = new THREE.DirectionalLight(0xffffff, 1.0);
      key.position.set(3, 5, 4);
      scene.add(key);
      const fill = new THREE.DirectionalLight(0xffffff, 0.45);
      fill.position.set(-4, 2, -3);
      scene.add(fill);
      // 環境マップが無いと metallic の高い素材が真っ黒になるので、カメラに追従する補助光を足す
      const camLight = new THREE.PointLight(0xffffff, 0.35);
      camera.add(camLight);
      scene.add(camera);

      const controls = new THREE.OrbitControls(camera, renderer.domElement);
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;
      controls.autoRotate = true;
      controls.autoRotateSpeed = 1.6;

      const materials = [];
      const loader = new THREE.GLTFLoader();
      loader.load(url, (gltf) => {
        if (disposed) return;
        const root = gltf.scene;
        let verts = 0;
        let faces = 0;
        root.traverse((o) => {
          if (!o.isMesh) return;
          const g = o.geometry;
          const n = g.attributes.position ? g.attributes.position.count : 0;
          verts += n;
          faces += g.index ? g.index.count / 3 : n / 3;
          for (const m of (Array.isArray(o.material) ? o.material : [o.material])) {
            if (!m) continue;
            // 頂点カラーだけで色が付いているモデル (テクスチャ無し) もそのまま見えるように
            if (g.attributes.color && !m.map) m.vertexColors = true;
            if (m.metalness != null && m.metalness > 0.6 && !m.envMap) m.metalness = 0.6;
            m.side = THREE.DoubleSide;
            materials.push(m);
          }
        });
        // 原点中心・視野に収まるように配置
        const box = new THREE.Box3().setFromObject(root);
        const size = box.getSize(new THREE.Vector3());
        const center = box.getCenter(new THREE.Vector3());
        root.position.sub(center);
        scene.add(root);
        const radius = Math.max(size.x, size.y, size.z) * 0.5 || 1;
        const dist = radius / Math.sin((camera.fov * Math.PI / 180) / 2) * 1.05;
        camera.position.set(dist * 0.55, dist * 0.35, dist * 0.75);
        camera.near = dist / 100;
        camera.far = dist * 100;
        camera.updateProjectionMatrix();
        controls.target.set(0, 0, 0);
        controls.minDistance = radius * 0.3;
        controls.maxDistance = dist * 4;
        controls.update();
        setStats({ verts, faces: Math.round(faces) });
        setPhase('ready');
      }, undefined, (e) => {
        if (disposed) return;
        setErr(e?.message || 'GLB を読み込めませんでした');
        setPhase('error');
      });

      const tick = () => {
        raf = requestAnimationFrame(tick);
        controls.update();
        renderer.render(scene, camera);
      };
      tick();

      ro = new ResizeObserver(() => {
        const cw = stage.clientWidth;
        const ch = stage.clientHeight;
        if (!cw || !ch) return;
        renderer.setSize(cw, ch);
        camera.aspect = cw / ch;
        camera.updateProjectionMatrix();
      });
      ro.observe(stage);

      viewRef.current = {
        controls,
        setWire: (on) => materials.forEach(m => { m.wireframe = on; }),
        dispose: () => {
          scene.traverse((o) => {
            if (o.geometry) o.geometry.dispose();
            const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
            for (const m of mats) {
              for (const k of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap']) {
                if (m[k]) m[k].dispose();
              }
              m.dispose();
            }
          });
          controls.dispose();
        },
      };
    }).catch((e) => {
      if (disposed) return;
      setErr(e.message);
      setPhase('error');
    });

    return () => {
      disposed = true;
      if (counted) { modelViewerActive--; counted = false; }
      cancelAnimationFrame(raf);
      if (ro) ro.disconnect();
      if (viewRef.current) { try { viewRef.current.dispose(); } catch {} viewRef.current = null; }
      if (renderer) {
        renderer.dispose();
        try { renderer.forceContextLoss(); } catch {}
        if (renderer.domElement.parentNode) renderer.domElement.parentNode.removeChild(renderer.domElement);
      }
    };
    // phase は依存に入れない (loading への遷移で自分を作り直さないため)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, wantStart, force]);

  useEffect(() => { if (viewRef.current) viewRef.current.controls.autoRotate = autoRotate; }, [autoRotate, phase]);
  useEffect(() => { if (viewRef.current) viewRef.current.setWire(wire); }, [wire, phase]);

  function download() {
    const a = document.createElement('a');
    a.href = url;
    const parts = url.split('/');
    const id = parts.length >= 2 ? parts[parts.length - 2] : '';
    a.download = /^[0-9a-f-]{36}$/.test(id) ? `model_${id.slice(0, 8)}.glb` : (parts.pop() || 'model.glb');
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  function toggleFullscreen() {
    const el = cardRef.current;
    if (!el) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
  }

  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(prompt || '');
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  }

  const showPoster = phase !== 'ready';
  return (
    <div className="gen-model-card" ref={cardRef}>
      <div className="gen-model-stage" ref={stageRef}>
        {showPoster && (
          <div className="gen-model-poster">
            {thumb && <img src={thumb} alt={prompt || '3Dモデル'} loading="lazy" />}
            <div className="gen-model-poster-label">
              {phase === 'error' ? `表示できません: ${err}`
                : phase === 'waiting' ? (
                  <button className="gen-image-btn" onClick={() => setForce(true)}>
                    ▶ 3Dで表示
                  </button>
                )
                : '3Dモデルを読み込み中…'}
            </div>
          </div>
        )}
      </div>
      <div className="gen-image-actions">
        {prompt && (
          <div className="gen-image-prompt" title={prompt}>
            <span className="gen-image-prompt-label">🧊</span>
            <span className="gen-image-prompt-text">{prompt}</span>
          </div>
        )}
        <div className="gen-image-buttons">
          <button className="gen-image-btn" onClick={download} title="GLB ファイルをダウンロード">💾 GLB</button>
          <button className="gen-image-btn" onClick={() => setAutoRotate(v => !v)} disabled={phase !== 'ready'}
            title="自動回転の ON/OFF">{autoRotate ? '⏸ 回転停止' : '🔄 自動回転'}</button>
          <button className="gen-image-btn" onClick={() => setWire(v => !v)} disabled={phase !== 'ready'}
            title="ワイヤーフレーム表示">{wire ? '■ 面表示' : '◇ ワイヤー'}</button>
          <button className="gen-image-btn" onClick={toggleFullscreen} title="全画面表示">⛶ 全画面</button>
          {prompt && (
            <button className="gen-image-btn" onClick={copyPrompt} title="プロンプトをコピー">
              {copied ? '✓ コピー済' : '📋 プロンプト'}
            </button>
          )}
          {stats && <span className="gen-model-stats">{stats.faces.toLocaleString()} 面 / {stats.verts.toLocaleString()} 頂点</span>}
        </div>
      </div>
    </div>
  );
}

// ─── ThinkingBlock: 折りたたみ表示 ───
function ThinkingBlock({ thinking, isStreaming }) {
  const [open, setOpen] = useState(false);
  const contentRef = useRef(null);

  useEffect(() => {
    if (open && contentRef.current) {
      contentRef.current.scrollTop = contentRef.current.scrollHeight;
    }
  }, [thinking, open]);

  if (!thinking) return null;

  return (
    <div className="thinking-block">
      <button className="thinking-toggle" onClick={() => setOpen(!open)}>
        <span className={`thinking-toggle-icon ${open ? 'open' : ''}`}>▶</span>
        <span className={`thinking-label-dot ${isStreaming ? '' : 'done'}`} />
        {isStreaming ? '思考中...' : '思考プロセス'}
      </button>
      {open && (
        <div className="thinking-content" ref={contentRef}>{thinking}</div>
      )}
    </div>
  );
}

// ════════════════════════════════════════════════
// マルチLLMオーケストレーション
// ════════════════════════════════════════════════

// ノード種別のメタ情報（ラベル・アイコン・説明）
const ORCH_NODE_TYPES = [
  { value: 'llm', icon: '🤖', label: 'LLM', desc: '1つのモデルに処理させる基本ノード' },
  { value: 'aggregate', icon: '🧩', label: '統合', desc: '複数の上流ノードの出力を1つにまとめる' },
  { value: 'router', icon: '🔀', label: 'ルーター', desc: 'モデルに分岐先を選ばせる。選ばれなかった枝は実行されない' },
  { value: 'debate', icon: '💬', label: '討論', desc: '複数モデルが複数ラウンド議論する' },
  { value: 'output', icon: '🎯', label: '最終出力', desc: 'ユーザーへの回答にするノードを指定する' },
];

function orchNodeMeta(type) {
  return ORCH_NODE_TYPES.find(t => t.value === type) || ORCH_NODE_TYPES[0];
}

// ─── 実行中の進捗パネル（チャット内に表示） ───
function OrchestraPanel({ orch }) {
  const [openNodes, setOpenNodes] = useState({});
  const [showVram, setShowVram] = useState(false);
  if (!orch) return null;

  const modeLabel = orch.mode === 'resident' ? '常駐並列'
    : orch.mode === 'swap' ? '逐次スワップ' : '判定中';
  const gb = (mb) => (mb / 1024).toFixed(1);
  const doneCount = (orch.nodes || []).filter(n => n.status === 'done' || n.status === 'skipped').length;
  const total = (orch.nodes || []).filter(n => n.type !== 'output').length || (orch.nodes || []).length;

  return (
    <div className="orch-panel">
      <div className="orch-panel-header">
        <span className={`orch-panel-dot ${orch.status === 'running' ? '' : 'done'}`} />
        <span className="orch-panel-title">🎼 {orch.workflowName || 'オーケストレーション'}</span>
        <span className={`orch-mode-badge ${orch.mode || ''}`} title={orch.reason || ''}>{modeLabel}</span>
        {orch.ragChunkCount > 0 && (
          <span className="orch-mode-badge" title="参照ドキュメント(RAG)を渡しています">📚 {orch.ragChunkCount}件</span>
        )}
        {orch.imageCount > 0 && (
          <span className="orch-mode-badge" title="画像を渡しています">🖼️ {orch.imageCount}枚</span>
        )}
        <span className="orch-panel-count">{doneCount}/{total}</span>
      </div>
      {orch.reason && (
        <div className={`orch-panel-reason ${orch.shortageVramMB > 0 ? 'short' : ''}`}>
          {orch.shortageVramMB > 0 && <span className="orch-short-badge">VRAM不足</span>}
          {orch.reason}
        </div>
      )}
      {/* VRAMの内訳。「なぜ足りないのか」をモデル単位で示す */}
      {orch.vramBreakdown && orch.vramBreakdown.length > 0 && (
        <div className="orch-vram-box">
          <button className="orch-vram-toggle" onClick={() => setShowVram(v => !v)}>
            <span className={`orch-node-caret ${showVram ? 'open' : ''}`}>▶</span>
            VRAM内訳（必要 {gb(orch.requiredVramMB)}GB ／ 空き {gb(orch.freeVramMB)}GB）
          </button>
          {showVram && (
            <div className="orch-vram-list">
              {orch.vramBreakdown.map(m => (
                <div key={m.name} className={`orch-vram-row ${m.alreadyLoaded ? 'loaded' : ''}`}>
                  <div className="orch-vram-name">
                    {m.name}
                    <span className="orch-vram-ctx">ctx {Math.round(m.ctx / 1024)}k</span>
                    {m.alreadyLoaded && <span className="orch-vram-tag">ロード済み・追加消費なし</span>}
                    {m.source === 'measured' && <span className="orch-vram-tag measured">実測値</span>}
                    {!m.exact && <span className="orch-vram-tag approx">概算</span>}
                  </div>
                  <div className="orch-vram-detail">
                    重み {gb(m.weightsMB)} ＋ KVキャッシュ {gb(m.kvMB)} ＋ 予備 {gb(m.overheadMB)}
                    <strong className="orch-vram-total">= {gb(m.totalMB)}GB</strong>
                  </div>
                  {/* KVの算出根拠。数値がおかしいときに何を読んだか分かるように出す */}
                  <div className="orch-vram-meta">
                    {m.source === 'measured'
                      ? 'KV算出: llama-server が報告した実測値'
                      : m.layers
                        ? `KV算出: ${m.arch || 'unknown'} / ${m.layers}層 × KV${m.kvHeads}ヘッド × ${m.headDim}次元`
                          + (m.swa > 0 ? ` / 窓${m.swa}` : '')
                        : 'KV算出: GGUFを読めず概算（初回ロード後に実測値へ置き換わります）'}
                  </div>
                </div>
              ))}
              <div className="orch-vram-sum">
                ワークフロー全体 {gb(orch.footprintVramMB ?? orch.requiredVramMB)}GB
                {orch.loadedVramMB > 0 && `（うち ${gb(orch.loadedVramMB)}GB はロード済み）`}
                <br />
                追加で必要 {gb(orch.requiredVramMB)}GB ＋ 安全余裕 {gb(orch.marginVramMB)}GB
                {' '}{orch.shortageVramMB > 0 ? '＞' : '≦'} 空きVRAM {gb(orch.freeVramMB)}GB
                {orch.shortageVramMB > 0 && (
                  <span className="orch-vram-short">（{gb(orch.shortageVramMB)}GB 不足）</span>
                )}
              </div>
              {orch.shortageVramMB > 0 && (
                <div className="orch-vram-tips">
                  VRAMを減らすには: モデルの <code>ctx</code> を小さくする（KVキャッシュが比例して減ります）／
                  ワークフローで使うモデルを減らす／小さいモデルに置き換える
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {orch.degradedReason && (
        <div className="orch-panel-degraded">⚠️ {orch.degradedReason}</div>
      )}
      <div className="orch-node-list">
        {(orch.nodes || []).filter(n => n.type !== 'output').map(n => {
          const meta = orchNodeMeta(n.type);
          const isOpen = !!openNodes[n.id];
          const statusIcon = n.status === 'done' ? '✅'
            : n.status === 'error' ? '❌'
            : n.status === 'skipped' ? '⏭️'
            : n.status === 'running' ? '⏳' : '⚪';
          return (
            <div key={n.id} className={`orch-node ${n.status || 'pending'}`}>
              <div className="orch-node-head" onClick={() => setOpenNodes(p => ({ ...p, [n.id]: !p[n.id] }))}>
                <span className="orch-node-status">{statusIcon}</span>
                <span className="orch-node-icon">{meta.icon}</span>
                <span className="orch-node-label">{n.label}</span>
                {n.model && <span className="orch-node-model">{n.model}</span>}
                {n.speaker && n.status === 'running' && (
                  <span className="orch-node-speaker">{n.speaker}（{n.round}巡目）</span>
                )}
                {n.ms > 0 && <span className="orch-node-ms">{(n.ms / 1000).toFixed(1)}s</span>}
                {(n.text || n.error) && (
                  <span className={`orch-node-caret ${isOpen ? 'open' : ''}`}>▶</span>
                )}
              </div>
              {n.status === 'skipped' && n.skipReason && (
                <div className="orch-node-skip">スキップ: {n.skipReason}</div>
              )}
              {n.error && <div className="orch-node-error">{n.error}</div>}
              {isOpen && n.text && (
                <div className="orch-node-body">{n.text}</div>
              )}
            </div>
          );
        })}
      </div>
      {orch.error && <div className="orch-panel-error">⚠️ {orch.error}</div>}
    </div>
  );
}

// ─── チャット生成CSVの学習登録ダイアログ ───
// コードブロックの「📊 学習に登録」から開き、CSV/TSV を
//   ① ML データテーブル (POST /ml/datasets/import/csv … ml.html のインポートと同じAPI)
//   ② ファインチューニング教師データ (POST /tuning/samples/import … tuning.html と同じAPI)
// のどちらかへ登録する。

// クォート対応の簡易1行パーサー (プレビューとヘッダー判定用。サーバー側 parseCsvLine と同じ規則)
function splitDelimLine(line, delim) {
  const result = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuote) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') { inQuote = false; }
      else { cur += c; }
    } else {
      if (c === '"') inQuote = true;
      else if (c === delim) { result.push(cur); cur = ''; }
      else cur += c;
    }
  }
  result.push(cur);
  return result;
}

// TSV → CSV 変換 (ファインチューニングの import API はカンマ区切りのみ対応のため)
function tsvToCsv(content) {
  const esc = (v) => /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  return content.split(/\r?\n/).map(l => l.split('\t').map(esc).join(',')).join('\n');
}

// 会話メッセージから「最後に現れた ```csv / ```tsv コードブロック」を探す。
// ml_import_csv / tuning_import_samples ツールの csvContent 省略時の参照解決に使う。
// ── なぜ参照方式か ──
// ツール判断のLLM呼び出しは分類用の小さい max_tokens で走るため、LLM にCSV全文を
// ツール引数へ再掲させると途中で打ち切られ、llama-server 側のツール呼び出しJSON
// パースが「missing closing quote」の 500 で落ちる。会話に既にあるCSVはクライアント
// 側で拾い、引数は tableName 程度の小ささに保つ。
// messageLists: メッセージ配列の配列 (先のリスト優先)。各リストは末尾 (新しい方) から探す。
function findLastCsvFence(messageLists) {
  const fenceRe = /```[ \t]*(csv|tsv)[^\S\r\n]*\r?\n([\s\S]*?)```/gi;
  for (const list of messageLists) {
    if (!Array.isArray(list)) continue;
    for (let i = list.length - 1; i >= 0; i--) {
      const content = list[i]?.content;
      if (typeof content !== 'string' || content.indexOf('```') === -1) continue;
      let m, last = null;
      fenceRe.lastIndex = 0;
      while ((m = fenceRe.exec(content)) !== null) {
        last = { lang: m[1].toLowerCase(), content: m[2].trim() };
      }
      if (last && last.content) return last;
    }
  }
  return null;
}

// ─── チャットの会話 → ファインチューニング教師データ登録 ───
// 回答の「🧠 学習データに登録」から開く。
//
// なぜダイアログ (ワンクリック登録ではない) か
//   実際の会話をそのまま教師データにすると、たいてい使い物にならない:
//     ・質問が「さっきのやつをもう少し詳しく」のような指示語で、単体では意味を成さない
//     ・回答に出典キー【S1】や画像マーカー、思考の残骸が混ざっている
//     ・そのターンだけ脱線している / 回答が間違っている
//   これらは人が見れば一目で分かるが、機械には判別できない。
//   そこで「取り込む前に人が直す」前提のUIにして、警告だけ機械が出す。
//
// 登録先は既存の学習サンプルDB (tuning/samples.jsonl)。APIも tuning.html と同じ
//   単一ターン  → POST /tuning/samples
//   複数/会話   → POST /tuning/samples/import (format: jsonl)

// 単体で意味が通らない質問によく出る語。学習時は質問文しか残らないので、
// 指す先が会話の中にある質問はそのままでは教師データにできない
const CHAT_DEICTIC_RE = /(さっき|先ほど|先程|前の(回答|質問|やつ)|上記|さきほど|これ(を|は|の)|それ(を|は|の)|その(件|話|コード)|あの|続き)/;
// 回答に残ると「RAGを使っていない場面でも資料の話をする」癖になる表現
const CHAT_META_RE = /(資料|文書|本文|検索結果|コンテキスト)(に|には|では|によ)/;
// 永続RAGの出典キー (【S1】)。closed形式で学習するなら消す。
// test() 用は非グローバルにする (/g の test は lastIndex が進み、呼ぶたび結果が変わる)
const CHAT_CITATION_RE = /【[A-Za-z]\d+】/g;
const CHAT_CITATION_TEST_RE = /【[A-Za-z]\d+】/;

/** 教師データに入れたくない装飾を落とす (元の会話は触らない) */
function cleanSampleText(text, { citations = true, markers = true } = {}) {
  let s = String(text || '');
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, '');     // 思考タグ (表示上は別欄だが念のため)
  if (markers) {
    // 画像/音声の埋め込みマーカーは画面描画用。学習データに入れても意味がない
    s = s.replace(/\[\[gen_image:[^\]]*\]\]/g, '').replace(/\[\[gen_audio:[^\]]*\]\]/g, '')
      .replace(/\[\[gen_model:[^\]]*\]\]/g, '');
  }
  if (citations) s = s.replace(CHAT_CITATION_RE, '');
  return s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 会話から user → assistant の組を拾う。
 * 画像だけのターンやエラー表示だけの応答は教師データにならないので落とす。
 */
function buildTurnPairs(messages) {
  const pairs = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'assistant' || !String(m.content || '').trim()) continue;
    // 直前の user 発言を探す (間に system 注入が入ることがある)
    let q = null;
    for (let j = i - 1; j >= 0; j--) {
      if (messages[j].role === 'user') { q = messages[j]; break; }
      if (messages[j].role === 'assistant') break;   // 連続assistantなら対応する質問なし
    }
    if (!q || !String(q.content || '').trim()) continue;
    pairs.push({
      index: i,
      question: String(q.content),
      answer: String(m.content),
      hasImages: !!(q.images && q.images.length),
      ragSources: m.ragSources || null,
    });
  }
  return pairs;
}

/** 登録前の注意書き。止めはしない (最終判断はユーザー) */
function checkSampleQuality(instruction, response, { open = false } = {}) {
  const warns = [];
  const q = String(instruction || '');
  const a = String(response || '');
  if (!q.trim()) warns.push('質問が空です');
  if (!a.trim()) warns.push('回答が空です');
  if (!open && CHAT_DEICTIC_RE.test(q)) {
    warns.push('質問に指示語があります（「さっきの」「これ」等）。学習時は質問文しか残らないので、単体で意味が通る形に書き直してください');
  }
  if (q.length > 400) warns.push(`質問が長め（${q.length}文字）。回答の条件が質問に埋もれていないか確認してください`);
  if (a.length < 10) warns.push('回答が短すぎます');
  if (a.length > 2000) warns.push(`回答が長め（${a.length}文字）。1問1答に切り分けた方が学習は安定します`);
  if (!open && CHAT_CITATION_TEST_RE.test(a)) {
    warns.push('回答に出典キー【S1】が残っています。資料を渡さない形（知識注入型）で学習するなら消してください');
  }
  if (!open && CHAT_META_RE.test(a)) {
    warns.push('回答に「資料によると」等のメタ表現があります。RAGを使わない場面でも言い出す癖になります');
  }
  if (/申し訳|できません|分かりません/.test(a) && a.length < 120) {
    warns.push('断り・失敗の応答のようです。意図的な拒否例でなければ登録しないでください');
  }
  return warns;
}

/**
 * RAG運用型 (open) の入力を組み立てる。
 * チャットが検索結果をLLMへ渡す体裁 (── 資料 S1 ── / 出典キー) に合わせる。
 * 体裁が推論時とズレると、学習した「資料を読んで答える型」が本番で発火しない。
 * 1資料のときは config の contextTemplate をそのまま使い、複数資料はここで組む。
 */
function renderRagContext(ragSources, question, cfg = {}) {
  const sources = (ragSources || []).filter(s => s && String(s.text || '').trim());
  if (sources.length === 0) return null;
  const label = (s) => `${s.label || s.filename}${s.pageText ? ' p.' + s.pageText : ''}`;
  if (sources.length === 1 && cfg.contextTemplate && cfg.contextTemplate.includes('{context}')) {
    const s = sources[0];
    return String(cfg.contextTemplate).replace(/\{(\w+)\}/g, (all, k) => ({
      key: s.key || cfg.citationKey || 'S1',
      context: s.text,
      question,
      source: label(s),
    })[k] ?? all);
  }
  const blocks = sources.map(s => {
    const k = s.key || 'S1';
    return `── 資料 ${k} ──\n出典キー: ${k}   (${label(s)})\n${s.text}\n── ここまでが ${k} の内容 ──`;
  }).join('\n\n');
  const keys = sources.map(s => `【${s.key || 'S1'}】`).join(' / ');
  return `${blocks}\n\n上記の資料だけを根拠に、次の質問へ答えてください。`
    + `使った記述の末尾には出典キー (${keys}) を書いてください。\n\n【質問】\n${question}`;
}

function ChatSampleDialog({ data, onClose }) {
  // data: { messages, index, chatTitle, chatRole, ragDataset }
  const rag = data.ragDataset || {};
  const pairs = buildTurnPairs(data.messages);
  const targetPos = Math.max(0, pairs.findIndex(p => p.index === data.index));

  const [mode, setMode] = useState('single');          // 'single' | 'multi' | 'batch'
  const [cur, setCur] = useState(targetPos < 0 ? 0 : targetPos);
  const [stripCitations, setStripCitations] = useState(true);
  const [openMode, setOpenMode] = useState(false);      // 参考資料を入力に含める (RAG運用型)
  const [system, setSystem] = useState('');
  // 初期値はマウント前に決める (useEffect 任せだと一瞬空欄が見える)
  const first = pairs[targetPos] || null;
  const [instruction, setInstruction] = useState(() => (first ? cleanSampleText(first.question, { citations: false, markers: true }) : ''));
  const [response, setResponse] = useState(() => (first ? cleanSampleText(first.answer, { citations: true, markers: true }) : ''));
  const [turnCount, setTurnCount] = useState(2);        // マルチターンで残す往復数
  const [picked, setPicked] = useState(() => {          // 一括モードの選択状態
    const init = {};
    pairs.forEach((p, i) => { init[i] = (i === targetPos); });
    return init;
  });
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState('');
  const [error, setError] = useState('');

  const pair = pairs[cur] || null;
  const canOpen = !!(pair && pair.ragSources && pair.ragSources.length);

  // 対象ターンが変わったら編集欄を作り直す (ユーザーの編集は破棄される: 切替時に確認する)
  useEffect(() => {
    if (!pair) return;
    setInstruction(cleanSampleText(pair.question, { citations: false, markers: true }));
    setResponse(cleanSampleText(pair.answer, { citations: stripCitations && !openMode, markers: true }));
  }, [cur, stripCitations, openMode]);

  // openMode は資料がある回答でだけ有効
  useEffect(() => { if (!canOpen && openMode) setOpenMode(false); }, [canOpen, openMode]);

  const finalSystem = (() => {
    if (system.trim()) return system.trim();
    if (openMode) return String(rag.openSystemPrompt || '');
    return '';
  })();

  const finalInstruction = openMode && pair
    ? (renderRagContext(pair.ragSources, instruction, rag) || instruction)
    : instruction;

  const warnings = mode === 'single' ? checkSampleQuality(instruction, response, { open: openMode }) : [];

  function switchPair(i) {
    if (i === cur) return;
    // 編集済みのまま切り替えると黙って消える。直した内容は戻せないので確認する
    if (pair) {
      const pristineQ = cleanSampleText(pair.question, { citations: false, markers: true });
      const pristineA = cleanSampleText(pair.answer, { citations: stripCitations && !openMode, markers: true });
      if ((instruction !== pristineQ || response !== pristineA)
          && !confirm('編集内容は保存されません。別のターンへ移動しますか?')) return;
    }
    setCur(i);
    setError(''); setDone('');
  }

  /** マルチターン登録用の messages を組む (末尾は必ず assistant) */
  function buildMultiMessages() {
    if (!pair) return [];
    const upto = pair.index;
    const picks = [];
    for (let i = upto; i >= 0 && picks.length < turnCount * 2; i--) {
      const m = data.messages[i];
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
      const content = cleanSampleText(m.content, { citations: stripCitations, markers: true });
      if (!content) continue;
      picks.unshift({ role: m.role, content });
    }
    while (picks.length && picks[0].role !== 'user') picks.shift();      // user 始まりに揃える
    while (picks.length && picks[picks.length - 1].role !== 'assistant') picks.pop();
    const msgs = [];
    if (finalSystem) msgs.push({ role: 'system', content: finalSystem });
    return msgs.concat(picks);
  }

  const multiMessages = mode === 'multi' ? buildMultiMessages() : [];
  const pickedCount = Object.values(picked).filter(Boolean).length;

  async function submit() {
    setBusy(true); setError(''); setDone('');
    const tags = ['chat'];
    if (openMode) tags.push('open'); else if (mode !== 'multi') tags.push('closed');
    try {
      if (mode === 'single') {
        if (!finalInstruction.trim() || !response.trim()) throw new Error('質問と回答は必須です');
        const r = await fetch('/tuning/samples', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ instruction: finalInstruction, response, system: finalSystem, tags }),
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        setDone(`1 件を登録しました (合計 ${d.total} 件)`);
      } else if (mode === 'multi') {
        if (multiMessages.filter(m => m.role !== 'system').length < 2) throw new Error('登録できる往復がありません');
        const line = JSON.stringify({ messages: multiMessages, tags: tags.concat('multiturn') });
        const r = await fetch('/tuning/samples/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ format: 'jsonl', content: line }),
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        if (!d.added) throw new Error('登録されませんでした (末尾が assistant の応答になっているか確認してください)');
        setDone(`マルチターン 1 件を登録しました (合計 ${d.total} 件)`);
      } else {
        const lines = pairs.map((p, i) => {
          if (!picked[i]) return null;
          const q = cleanSampleText(p.question, { citations: false, markers: true });
          const a = cleanSampleText(p.answer, { citations: stripCitations, markers: true });
          if (!q.trim() || !a.trim()) return null;
          return JSON.stringify({ instruction: q, response: a, system: finalSystem || undefined, tags });
        }).filter(Boolean);
        if (lines.length === 0) throw new Error('登録するターンを選んでください');
        const r = await fetch('/tuning/samples/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ format: 'jsonl', content: lines.join('\n') }),
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        setDone(`${d.added} 件を登録しました (合計 ${d.total} 件)`);
      }
    } catch (e) {
      setError(e.message);
    } finally { setBusy(false); }
  }

  return (
    <div className="role-modal-overlay" onClick={onClose}>
      <div className="role-modal chatsample-modal" onClick={e => e.stopPropagation()}>
        <div className="role-modal-header">
          <span>🧠 会話を学習データに登録</span>
          <button className="role-modal-close" onClick={onClose}>×</button>
        </div>

        <div className="chatsample-tabs">
          {[
            { v: 'single', label: '✏️ この1往復（編集して登録）' },
            { v: 'multi', label: '🔁 マルチターン' },
            { v: 'batch', label: `☑️ 会話から選ぶ (${pickedCount})` },
          ].map(t => (
            <button key={t.v} className={`chatsample-tab ${mode === t.v ? 'active' : ''}`}
              onClick={() => { setMode(t.v); setError(''); setDone(''); }}>{t.label}</button>
          ))}
        </div>

        {pairs.length === 0 ? (
          <div className="chatsample-empty">登録できる往復がありません（質問と回答が揃ったターンが必要です）</div>
        ) : (
          <>
            {/* ── 対象ターンの切り替え ── */}
            {mode !== 'batch' && (
              <div className="chatsample-nav">
                <button className="chatsample-navbtn" disabled={cur <= 0} onClick={() => switchPair(cur - 1)}>← 前のターン</button>
                <span className="chatsample-navpos">{cur + 1} / {pairs.length} 往復目</span>
                <button className="chatsample-navbtn" disabled={cur >= pairs.length - 1} onClick={() => switchPair(cur + 1)}>次のターン →</button>
              </div>
            )}

            {/* ── 単一ターン: 編集して登録 ── */}
            {mode === 'single' && (
              <div className="chatsample-form">
                <div className="chatsample-field">
                  <label>System（任意・全サンプル共通の役割）</label>
                  <textarea rows="2" value={system} onChange={e => setSystem(e.target.value)}
                    placeholder={openMode ? (rag.openSystemPrompt || '') : '例: あなたは社内システムに詳しいサポート担当です。'} />
                </div>
                <div className="chatsample-field">
                  <label>
                    User（質問）
                    <span className="chatsample-hint-inline">単体で意味が通る形に直す（指示語を具体名へ）</span>
                  </label>
                  <textarea rows="3" value={instruction} onChange={e => setInstruction(e.target.value)} />
                </div>
                <div className="chatsample-field">
                  <label>
                    Assistant（回答）
                    <span className="chatsample-hint-inline">間違い・余計な前置き・言い訳はここで削る</span>
                  </label>
                  <textarea rows="8" value={response} onChange={e => setResponse(e.target.value)} />
                </div>
                {openMode && (
                  <div className="chatsample-preview">
                    <div className="chatsample-preview-title">実際に登録される入力（RAG運用型）</div>
                    <pre>{finalInstruction}</pre>
                  </div>
                )}
              </div>
            )}

            {/* ── マルチターン ── */}
            {mode === 'multi' && (
              <div className="chatsample-form">
                <div className="chatsample-field chatsample-row">
                  <label>残す往復数</label>
                  <input type="number" min="1" max="10" value={turnCount}
                    onChange={e => setTurnCount(Math.max(1, Math.min(10, Number(e.target.value) || 1)))} />
                  <span className="chatsample-hint-inline">このターンから遡って何往復ぶんを1サンプルにするか</span>
                </div>
                <div className="chatsample-preview">
                  <div className="chatsample-preview-title">登録内容（messages 形式）</div>
                  {multiMessages.map((m, i) => (
                    <div key={i} className="chatsample-turn">
                      <span className={`chatsample-role ${m.role}`}>{m.role}</span>
                      <span className="chatsample-turn-text">{m.content.slice(0, 300)}{m.content.length > 300 ? ' …' : ''}</span>
                    </div>
                  ))}
                </div>
                <div className="chatsample-note">
                  会話の流れごと覚えさせたいとき用。文面の手直しが要るなら「この1往復」で1件ずつ登録してください
                </div>
              </div>
            )}

            {/* ── 一括選択 ── */}
            {mode === 'batch' && (
              <div className="chatsample-list">
                <div className="chatsample-listhead">
                  <button className="chatsample-navbtn" onClick={() => {
                    const all = {}; pairs.forEach((_, i) => { all[i] = true; }); setPicked(all);
                  }}>全選択</button>
                  <button className="chatsample-navbtn" onClick={() => setPicked({})}>全解除</button>
                  <span className="chatsample-hint-inline">チェックしたターンをそのまま登録します（文面を直すなら ✏️）</span>
                </div>
                {pairs.map((p, i) => {
                  const w = checkSampleQuality(p.question, p.answer, { open: false });
                  return (
                    <label key={i} className={`chatsample-item ${picked[i] ? 'selected' : ''}`}>
                      <input type="checkbox" checked={!!picked[i]}
                        onChange={() => setPicked(prev => ({ ...prev, [i]: !prev[i] }))} />
                      <div className="chatsample-item-body">
                        <div className="chatsample-item-q">Q: {p.question.slice(0, 90)}{p.question.length > 90 ? '…' : ''}</div>
                        <div className="chatsample-item-a">A: {p.answer.slice(0, 120)}{p.answer.length > 120 ? '…' : ''}</div>
                        {w.length > 0 && <div className="chatsample-item-warn">⚠️ {w[0]}</div>}
                      </div>
                      <button className="chatsample-navbtn" title="編集して1件だけ登録"
                        onClick={(e) => { e.preventDefault(); setCur(i); setMode('single'); }}>✏️</button>
                    </label>
                  );
                })}
              </div>
            )}

            {/* ── 共通オプション ── */}
            <div className="chatsample-opts">
              <label className="chatsample-check">
                <input type="checkbox" checked={stripCitations} disabled={openMode}
                  onChange={e => setStripCitations(e.target.checked)} />
                出典キー【S1】を取り除く
              </label>
              <label className={`chatsample-check ${canOpen ? '' : 'disabled'}`} title={canOpen ? '' : 'このターンは永続RAGの資料を使っていません'}>
                <input type="checkbox" checked={openMode} disabled={!canOpen || mode !== 'single'}
                  onChange={e => setOpenMode(e.target.checked)} />
                参考資料を入力に含める（RAG運用型 / open）
              </label>
            </div>

            {mode === 'single' && warnings.length > 0 && (
              <div className="chatsample-warns">
                {warnings.map((w, i) => <div key={i}>⚠️ {w}</div>)}
              </div>
            )}
          </>
        )}

        {error && <div className="csvreg-error">❌ {error}</div>}
        {done && (
          <div className="csvreg-done">
            ✅ {done}{' '}
            <a href="/tuning.html" target="_blank" rel="noreferrer noopener">🧠 ファインチューニングページで確認 →</a>
          </div>
        )}

        <div className="role-editor-actions">
          <button className="role-btn-cancel" onClick={onClose}>{done ? '閉じる' : 'キャンセル'}</button>
          <button className="role-btn-save" onClick={submit}
            disabled={busy || pairs.length === 0 || (mode === 'batch' && pickedCount === 0)}>
            {busy ? '登録中...' : mode === 'batch' ? `選択した ${pickedCount} 件を登録` : '登録'}
          </button>
        </div>
        <div className="role-editor-hint">
          💡 登録先は 🧠 ファインチューニングの「学習データ」タブ（tuning/samples.jsonl）。
          同じ事実でも聞き方を変えて何度か登録すると、学習後に効きやすくなります
        </div>
      </div>
    </div>
  );
}

function CsvRegisterDialog({ data, onClose }) {
  // data: { content, lang: 'csv'|'tsv' }
  const delim = data.lang === 'tsv' ? '\t' : ',';
  const [dest, setDest] = useState('ml');  // 'ml' | 'tuning'
  const [tableName, setTableName] = useState(() => {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `chat_csv_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  });
  const [description, setDescription] = useState('チャットで生成したCSVから登録');
  const [mode, setMode] = useState('replace');  // ml.html のインポートと同じ既定
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(null);   // 成功メッセージ { text, link, linkLabel }
  const [error, setError] = useState('');

  // プレビュー用パース (先頭数行のみ。引用符内改行のセルは行単位プレビューでは崩れるが登録には影響しない)
  const lines = data.content.split(/\r?\n/).filter(l => l.trim() !== '');
  const headers = lines.length > 0 ? splitDelimLine(lines[0], delim).map(h => h.trim()) : [];
  const previewRows = lines.slice(1, 6).map(l => splitDelimLine(l, delim));
  const dataRowCount = Math.max(0, lines.length - 1);

  // ファインチューニング登録には instruction / response 列が必須 (system は任意)
  const lowerHeaders = headers.map(h => h.toLowerCase());
  const tuningReady = lowerHeaders.includes('instruction') && lowerHeaders.includes('response');

  const tableNameValid = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(tableName);

  async function submit() {
    setError('');
    setBusy(true);
    try {
      if (dest === 'ml') {
        if (!tableNameValid) throw new Error('テーブル名は英数字とアンダースコアで先頭は英字、64文字以内です');
        const r = await fetch('/ml/datasets/import/csv', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tableName, csvContent: data.content, mode, description }),
        });
        const res = await r.json();
        if (!r.ok) throw new Error(res.error || `HTTP ${r.status}`);
        setDone({
          text: `テーブル「${res.tableName}」に登録しました (現在 ${Number(res.rowCount).toLocaleString()} 行)`,
          link: '/ml.html', linkLabel: '🤖 機械学習ページで確認',
        });
      } else {
        const content = data.lang === 'tsv' ? tsvToCsv(data.content) : data.content;
        const r = await fetch('/tuning/samples/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ format: 'csv', content }),
        });
        const res = await r.json();
        if (!r.ok) throw new Error(res.error || `HTTP ${r.status}`);
        setDone({
          text: `教師データを ${res.added} 件追加しました (合計 ${res.total} 件)`,
          link: '/tuning.html', linkLabel: '🧠 ファインチューニングページで確認',
        });
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="role-modal-overlay" onClick={onClose}>
      <div className="role-modal csvreg-modal" onClick={e => e.stopPropagation()}>
        <div className="role-modal-header">
          <span>📊 生成{data.lang === 'tsv' ? 'TSV' : 'CSV'}を学習に登録</span>
          <button className="role-modal-close" onClick={onClose}>×</button>
        </div>

        {/* データのプレビュー */}
        <div className="csvreg-preview">
          <div className="csvreg-preview-meta">
            {headers.length} 列 × {dataRowCount.toLocaleString()} 行 (ヘッダー除く) / プレビューは先頭5行
          </div>
          <div className="csvreg-preview-scroll">
            <table className="csvreg-preview-table">
              <thead>
                <tr>{headers.map((h, i) => <th key={i}>{h}</th>)}</tr>
              </thead>
              <tbody>
                {previewRows.map((row, i) => (
                  <tr key={i}>{headers.map((_, j) => <td key={j}>{row[j] ?? ''}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* 登録先の選択 */}
        <div className="csvreg-dest-row">
          <label className={`csvreg-dest ${dest === 'ml' ? 'selected' : ''}`}>
            <input type="radio" name="csvreg-dest" checked={dest === 'ml'} onChange={() => setDest('ml')} />
            <div>
              <div className="csvreg-dest-title">🗂️ MLデータテーブル (機械学習)</div>
              <div className="csvreg-dest-desc">DuckDB のデータテーブルに取り込み、モデル学習・SQL分析に使う</div>
            </div>
          </label>
          <label className={`csvreg-dest ${dest === 'tuning' ? 'selected' : ''} ${!tuningReady ? 'disabled' : ''}`}>
            <input type="radio" name="csvreg-dest" checked={dest === 'tuning'} disabled={!tuningReady} onChange={() => setDest('tuning')} />
            <div>
              <div className="csvreg-dest-title">🧠 ファインチューニング教師データ</div>
              <div className="csvreg-dest-desc">
                {tuningReady
                  ? 'instruction / response 列を教師データとして追加 (既存データは消えません)'
                  : '⚠️ ヘッダーに instruction と response 列が必要です (このデータには不足)'}
              </div>
            </div>
          </label>
        </div>

        {/* ML 登録フォーム */}
        {dest === 'ml' && (
          <div className="csvreg-form">
            <div className="csvreg-field">
              <label>テーブル名</label>
              <input
                type="text" value={tableName}
                onChange={e => setTableName(e.target.value)}
                className={tableNameValid ? '' : 'invalid'}
                placeholder="例: sales_data"
              />
              {!tableNameValid && <div className="csvreg-field-error">英数字とアンダースコアで先頭は英字、64文字以内</div>}
            </div>
            <div className="csvreg-field">
              <label>説明 (任意)</label>
              <input type="text" value={description} onChange={e => setDescription(e.target.value)} />
            </div>
            <div className="csvreg-field">
              <label>モード</label>
              <select value={mode} onChange={e => setMode(e.target.value)}>
                <option value="replace">置換 (新規作成 / 同名テーブルを置き換え)</option>
                <option value="append">追記 (既存テーブルの末尾に追加)</option>
              </select>
            </div>
          </div>
        )}

        {/* ファインチューニング登録の説明 */}
        {dest === 'tuning' && tuningReady && (
          <div className="csvreg-form">
            <div className="csvreg-tuning-cols">
              検出した列: <span className="ok">instruction ✓</span> <span className="ok">response ✓</span>{' '}
              {lowerHeaders.includes('system')
                ? <span className="ok">system ✓</span>
                : <span className="opt">system (任意・なし)</span>}
            </div>
          </div>
        )}

        {error && <div className="csvreg-error">❌ {error}</div>}
        {done && (
          <div className="csvreg-done">
            ✅ {done.text}{' '}
            <a href={done.link} target="_blank" rel="noreferrer noopener">{done.linkLabel} →</a>
          </div>
        )}

        <div className="role-editor-actions">
          <button className="role-btn-cancel" onClick={onClose}>{done ? '閉じる' : 'キャンセル'}</button>
          {!done && (
            <button
              className="role-btn-save"
              onClick={submit}
              disabled={busy || dataRowCount === 0 || (dest === 'ml' && !tableNameValid)}
            >
              {busy ? '登録中...' : '登録'}
            </button>
          )}
        </div>
        <div className="role-editor-hint">
          💡 チャットの ```csv / ```tsv コードブロックから登録できます。ML登録後は 🤖 機械学習ページの「モデル学習 &gt; データテーブル」に表示されます。
        </div>
      </div>
    </div>
  );
}

// ─── チャットの保存まわりの純粋関数 ───

// 新しいチャットID (時刻 + 乱数。URL /chat/<id> とファイル名に使う)
function newChatId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// 最初のユーザーメッセージからタイトルを作る (無ければ空文字)。
// 先頭30文字、改行は空白に、複数空白は1つに。途中で切った時は省略記号を付ける
function deriveChatTitle(msgs) {
  const firstUser = (msgs || []).find(m => m.role === 'user');
  const raw = (typeof firstUser?.content === 'string' ? firstUser.content : '').trim();
  if (!raw || raw === '(画像を送信)') return '';
  const flat = raw.replace(/\s+/g, ' ');
  return flat.slice(0, 30) + (flat.length > 30 ? '…' : '');
}

// 生成を途中で止めた時、最後の assistant メッセージを「そのまま保存・再表示できる形」に
// 整える。進行表示 (「ツール判断中...」・実行中のワークフロー・外部LLM待ち) を残すと、
// 保存したチャットを開き直した時に、動いていない処理が動いているように見える。
// 通常チャットの応答には interrupted の印を付け、「続きを生成」で再開できるようにする
function settleInterruptedMessages(msgs) {
  if (!Array.isArray(msgs) || msgs.length === 0) return msgs;
  const last = msgs[msgs.length - 1];
  if (!last || last.role !== 'assistant') return msgs;
  const fixed = { ...last, agentStatus: null };
  if (last.orchestra) {
    if (last.orchestra.status === 'running') {
      fixed.orchestra = { ...last.orchestra, status: 'done', error: last.orchestra.error || '生成を停止しました。' };
    }
  } else {
    fixed.interrupted = true;
  }
  if (last.cloudLlm?.pending) fixed.cloudLlm = { ...last.cloudLlm, pending: false };
  const copy = msgs.slice();
  copy[copy.length - 1] = fixed;
  return copy;
}

function App() {
  // ─── 認証 ───
  const [authenticated, setAuthenticated] = useState(false);
  const [hasPassword, setHasPassword] = useState(null); // null=確認中, true/false

  // ─── アプリ設定 (config.json) ───
  const [appConfig, setAppConfig] = useState({
    appName: 'OpenGeekLLMChat',
    logoMain: 'OpenGeekLLM',
    logoSub: 'Chat',
    welcomeMessage: 'ドキュメントをアップロードしてRAGベースの質問応答を行うか、自由にチャットを開始できます。',
    welcomeHints: ['ドキュメントを要約して', 'この資料の要点は？', '〇〇について教えて'],
    accentColor: '#34d399',
    defaultModel: '',
    webSearch: true,
    ragTopK: 10,
    ragMode: 'agentic',
    agentContext: {
      smallPredict: 512,
      largePredict: 8192,
      judgeHistoryCount: 3,
    },
    tokenAvgWindow: 2000,
    topK: 40,
    topP: 0.9,
    temperature: 0.7,
    // 繰り返し/思考ループ対策 (サーバーの /config 値で上書きされる)
    repeatPenalty: 1.1,
    repeatLastN: 320,
    presencePenalty: 0,
    frequencyPenalty: 0,
    dryMultiplier: 0.8,
    dryBase: 1.75,
    dryAllowedLength: 2,
    dryPenaltyLastN: -1,
    chatMaxTokens: 8192,
    transcribe: { enabled: false },
  });

  // チャット用モデル選択（chatModelsから選ぶ）
  const [chatModel, setChatModel] = useState('');
  const [availableModels, setAvailableModels] = useState([]);
  const [availableModelsInfo, setAvailableModelsInfo] = useState([]); // [{name, ctx, ngl, loaded}]
  const [connected, setConnected] = useState(false);
  const [modelReady, setModelReady] = useState(false);  // チャットモデルが利用可能か（current && !starting）
  const [modelStarting, setModelStarting] = useState(false);  // モデル起動中
  const [autoUnloadedName, setAutoUnloadedName] = useState(null);  // アイドルアンロード中のモデル名
  const [firstLoadPending, setFirstLoadPending] = useState(false);  // 起動後の初回ロード待ち
  // 直近のチャットモデル起動失敗 (メモリ不足等。サーバーの /models の startError)
  // { model, oom, summary, hint, others, gpu, detail, at } / null
  const [modelStartError, setModelStartError] = useState(null);
  // ✕ で閉じた起動失敗の at (同じ失敗は再表示しない。新しい失敗が起きればまた出す)
  const [dismissedStartErrorAt, setDismissedStartErrorAt] = useState(null);
  // 外部APIがチャットのモデルを共用中なら { model, servers: [{ id, port, mode }], blocked: { モデル名: 理由 } }
  // (サーバーの /models の chatLock)。別のモデルへ切り替えると外部APIは LLM プールのワーカーへ移る。
  // VRAM が足りない等で移せないモデル (blocked) には切り替えられない
  const [chatModelLock, setChatModelLock] = useState(null);
  // サーバーのチャットに載っている (またはアイドルで降りている) モデル。外部API起動時に共用されるかの表示に使う
  const [serverChatModel, setServerChatModel] = useState(null);

  const [documents, setDocuments] = useState([]); // { name, text, chunks, embeddings }
  const ragEnabled = true; // RAGはドキュメントがあれば常に有効
  // 現在ロード中のチャットモデルのコンテキストサイズ（/props実測値。未ロード時は0）
  const [currentModelCtx, setCurrentModelCtx] = useState(0);
  // numCtxはトークン使用率(◯/32K)の表示とコンパクション判定に使う。
  // 「現在選択中のモデル」のコンテキストサイズを表す:
  //   1) 選択中モデルがロード済み → /props の実測値 (currentModelCtx)
  //   2) 未ロード → config 定義の ctx（送信時にこのサイズでロードされる）
  //   3) モデル情報が取れない → 実測値があればそれ、無ければ32K仮定
  const numCtx = (() => {
    const selInfo = availableModelsInfo.find(x => x.name === chatModel);
    if (selInfo?.loaded && currentModelCtx > 0) return currentModelCtx;
    if (selInfo?.ctx > 0) return selInfo.ctx;
    return currentModelCtx || 32768;
  })();

  const [messages, setMessagesRaw] = useState([]);
  // ─── チャットの世代ガード ───
  // 生成処理 (sendMessage など) は await をまたいで何十回も setMessages を呼ぶ。
  // その途中でチャットを切り替えると、止めきれなかった処理 (中断できないツール実行の
  // 後始末など) が「切り替えた後のチャット」の messages に書き込み、別のチャットの
  // 続きとして保存されてしまう。
  // そこで、チャットを入れ替える (loadChat / newChat) たびに世代を進め、古い世代の
  // 描画で作られた setMessages は state に反映しないようにする。生成処理は開始時の
  // 描画の setMessages を握り続けるので、呼び出し側は何も意識しなくてよい。
  //   chatGenRef       … 現在の世代
  //   detachedMsgsRef  … 直前に離れたチャットの最終 messages (古い処理が「今の内容」を
  //                       読みに来た時に返す。空配列を返すと prev[idx] 参照で落ちるため)
  const chatGenRef = useRef(0);
  const detachedMsgsRef = useRef([]);
  const renderChatGen = chatGenRef.current;
  const isCurrentChatGen = () => chatGenRef.current === renderChatGen;
  const setMessages = (updater) => {
    if (isCurrentChatGen()) { setMessagesRaw(updater); return; }
    // 離れたチャットからの書き込み。読み取り目的の呼び出し
    // (peekMessages) が待ち続けないよう、関数だけは評価して結果を捨てる
    if (typeof updater === 'function') {
      try { updater(detachedMsgsRef.current); } catch {}
    }
  };
  // 描画待ちの更新も反映した「最新の messages」を読む。
  // (state の messages は、この関数を呼んだ描画時点の値で止まっているため)
  const peekMessages = () => new Promise(resolve => {
    setMessages(prev => { resolve(prev); return prev; });
  });
  const peekLastMessage = async () => {
    const cur = await peekMessages();
    return cur[cur.length - 1];
  };
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');
  const [loadingMessage, setLoadingMessage] = useState('');  // モデルロード等の進行表示（オレンジ）
  const [dragActive, setDragActive] = useState(false);  // ドキュメントリストD&D
  const [chatDragActive, setChatDragActive] = useState(false);  // チャット欄D&D
  const [serverDragActive, setServerDragActive] = useState(false);  // サーバーファイルD&D
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // チャット履歴パネルの高さ（ドラッグでリサイズ可能、localStorageに永続化）
  const [chatHistoryHeight, setChatHistoryHeight] = useState(() => {
    if (typeof window === 'undefined') return 220;
    const saved = parseInt(window.localStorage.getItem('chatHistoryHeight'), 10);
    return Number.isFinite(saved) && saved > 0 ? saved : 220;
  });
  const [embeddingJobs, setEmbeddingJobs] = useState([]); // { name, current, total }
  const [gpuData, setGpuData] = useState([]);
  const [gpuPanelOpen, setGpuPanelOpen] = useState(false);
  const [rightPanelTab, setRightPanelTab] = useState('gpu'); // 'gpu' | 'files' | 'api'
  // 外部APIサーバー管理（Chat Completionsのみ対応）
  const [externalServers, setExternalServers] = useState([]);
  const [apiFormModel, setApiFormModel] = useState('');
  const [apiFormHost, setApiFormHost] = useState('0.0.0.0');
  const [apiFormPort, setApiFormPort] = useState(11434);
  const [apiFormKey, setApiFormKey] = useState('');
  // ツール対応モード (agent_proxy 経由でツール群を使えるようにする)
  const [apiFormAgentMode, setApiFormAgentMode] = useState(false);
  const [apiFormTools, setApiFormTools] = useState(['ml', 'web_search', 'file']);
  // ツール対応モードで Webチャットのシステムプロンプトを自動で付けるか
  const [apiFormChatPrompt, setApiFormChatPrompt] = useState(true);
  // HTTPSデフォルト: 現在ブラウザでHTTPSアクセス中ならtrue（同じ証明書を使う想定）
  const [apiFormHttps, setApiFormHttps] = useState(typeof window !== 'undefined' && window.location.protocol === 'https:');
  const [apiHttpsAvailable, setApiHttpsAvailable] = useState(false);
  // embedding (RAG用) が利用可能か
  const [apiEmbeddingAvailable, setApiEmbeddingAvailable] = useState(true);
  const [apiEmbeddingReason, setApiEmbeddingReason] = useState('');
  // 永続RAG (サーバー側 ml/rag/) の状態
  // embedding 利用可能 + 登録ドキュメント数 > 0 のとき、通常チャットでも自動的に
  // search_persistent_documents ツールが追加される
  // 出典ビューア (【S1】をクリックすると、渡された本文と元PDFの該当ページを表示)
  const [sourceViewer, setSourceViewer] = useState(null);
  // 生成CSVの学習登録ダイアログ ({content, lang} / null)。コードブロックの
  // 「📊 学習に登録」ボタン (グローバル関数) から CustomEvent 経由で開く
  const [csvRegisterData, setCsvRegisterData] = useState(null);
  // チャットの往復を学習データにするダイアログ { messages, index } (null で閉じる)
  const [sampleDialog, setSampleDialog] = useState(null);
  useEffect(() => {
    const handler = (e) => setCsvRegisterData(e.detail);
    window.addEventListener('ogc:register-csv', handler);
    return () => window.removeEventListener('ogc:register-csv', handler);
  }, []);
  const [persistentRagAvailable, setPersistentRagAvailable] = useState(false);
  // 登録ドキュメント全件 [{docId, filename, category, ...}] とカテゴリ一覧 [{name, docCount}]
  const [persistentRagDocs, setPersistentRagDocs] = useState([]);
  const [persistentRagCategories, setPersistentRagCategories] = useState([]);
  // チャット欄の📚プルダウン。資料が登録されていても、ユーザーが選ぶまで
  // 検索ツールを出さない（雑談まで毎回ベクトル検索が走るのを防ぐ）。
  //   'off' = 使用しない (既定。config.ragEnabledByDefault: true で初期値が 'all' になる)
  //   'all' = すべての資料 / '' = 未分類のみ / その他 = カテゴリ名
  const [persistentRagCategory, setPersistentRagCategory] = useState('off');
  const persistentRagEnabled = persistentRagCategory !== 'off';
  // チャット欄トグル (🌐 Web検索 / 📚 登録資料カテゴリ / Drive) の「最後に使った状態」。
  // チャットモデルと同じく settings.json (グローバル設定) に保存し、
  // ブラウザ再読込・サーバー再起動・新規チャットでも前回の状態から始められるようにする。
  //   null = settings.json に未保存 (初回起動や旧バージョンからの移行) → config の既定値を使う
  // トグル状態はチャットごと (chats/<id>.json の toggles) にも保存されており、
  // そちらが有る場合はチャット側が優先される (この値は「保存が無い時の初期値」)。
  // 🌩️ 外部LLM (課金) は誤課金防止のため対象外で、新規チャットでは常に OFF から始める。
  const savedTogglesRef = useRef(null);
  // 新規チャット・トグル未保存チャットの初期トグル値を返す
  //   優先順位: settings.json の前回状態 → config.json の既定値
  const getDefaultToggles = (cfg = appConfig) => {
    const t = savedTogglesRef.current || {};
    return {
      webSearch: t.webSearch !== undefined ? !!t.webSearch : (cfg.webSearch !== false),
      persistentRagCategory: t.persistentRagCategory !== undefined
        ? String(t.persistentRagCategory)
        : (cfg.ragEnabledByDefault === true ? 'all' : 'off'),
      gdrive: t.gdrive !== undefined ? !!t.gdrive : true,
      git: t.git !== undefined ? !!t.git : true,
    };
  };
  // 選択中カテゴリの範囲に入るドキュメント。ツール定義・判断プロンプト・件数表示は
  // この範囲で数える (カテゴリを絞っているのに全資料名を並べるとモデルが混乱する)
  const ragDocsInScope = (persistentRagCategory === 'all' || persistentRagCategory === 'off')
    ? persistentRagDocs
    : persistentRagDocs.filter(d => (d.category || '') === persistentRagCategory);
  const persistentRagDocCount = ragDocsInScope.length;
  const persistentRagDocNames = ragDocsInScope.map(d => d.filename);
  const persistentRagUncategorized = persistentRagDocs.filter(d => !d.category).length;
  // Google Drive が外部APIのツール対応モードで使えるか
  const [apiGdriveAvailable, setApiGdriveAvailable] = useState(false);
  const [apiGdriveReason, setApiGdriveReason] = useState('');
  // Git が外部APIのツール対応モードで使えるか
  const [apiGitAvailable, setApiGitAvailable] = useState(false);
  const [apiGitReason, setApiGitReason] = useState('');
  const [apiBusy, setApiBusy] = useState(false);
  const [tokenSpeed, setTokenSpeed] = useState(null); // { tokPerSec, totalTokens }
  const tokenHistoryRef = useRef([]); // [{ tokens, durationNs }]

  // 永続RAGの登録ドキュメント名を「a, b, c など N件」形式に要約する共通ヘルパー
  // ツール定義の description と、ツール判断プロンプトの toolList で共用
  function summarizePersistentRagDocs(maxShow = 10) {
    const shown = persistentRagDocNames.slice(0, maxShow).join(', ');
    return persistentRagDocNames.length > maxShow
      ? `${shown} など${persistentRagDocCount}件`
      : shown;
  }

  // 永続RAGの出典に使う「短い呼び名」を作る。
  // 長い日本語ファイル名 (テラメカニックス-走行力学-.md) をモデルに何度も
  // 書き写させると毎回違う形に崩れる (テラメカニクックス / テラメカノックス 等) ため、
  // 拡張子を落とし、最初の区切り記号までを呼び名として使う。
  //   テラメカニックス-走行力学-.md            → テラメカニックス
  //   入門シリーズ32 斜面の安定・変形…-.md      → 入門シリーズ32
  //   S.P.Cウォール工法.md                     → S.P.Cウォール工法
  function shortSourceLabel(filename) {
    // カテゴリ付きの資料は "カテゴリ/名前.md" なので、フォルダ部分を落として名前だけ使う
    let s = String(filename || '').split('/').pop().replace(/\.[^.]+$/, '');
    const cut = s.split(/[-–—―~〜_\s　]/).filter(Boolean)[0];
    if (cut) s = cut;
    if (s.length > 14) s = s.slice(0, 14);
    return s.trim() || String(filename || '資料');
  }

  // ─── 出典の捏造対策 ─────────────────────────────────────
  // ツール結果は次のターンの履歴に載らない。にもかかわらず履歴の中の
  // 回答本文には【S3】のような出典キーが残るので、モデルは手元に無い
  // 資料をキーだけ見て思い出そうとし、「S9 は Bekker の文献」のように
  // 意味を作り出してしまう。履歴に渡す時点でキーを実際の資料名に開き、
  // 対応表に無い（＝捏造された）キーは落としておく。
  function resolveStaleSourceKeys(m) {
    const content = String(m.content || '');
    if (m.role !== 'assistant' || !/【\s*S\d+\s*】/.test(content)) return content;
    const map = new Map((m.ragSources || []).map(s => [s.key, s]));
    return content.replace(/【\s*(S\d+)\s*】/g, (_whole, key) => {
      const s = map.get(key);
      return s ? `（出典: ${s.label}${s.pageText ? ' p.' + s.pageText : ''}）` : '';
    });
  }

  // 「ソースは?」「どこに書いてある?」のような問い直しは、判断モデルに
  // 任せると「さっき答えたばかり」と見なして検索を省く。だが手元に資料は
  // 残っていないので、省いた瞬間に出典は作文になる。この形の発話では
  // 検索を強制する。
  // 取りこぼしと空振りでは重さが違う（空振りは検索1回ぶんの待ち時間だが、
  // 取りこぼしは出典の捏造になる）ので、広めに拾う。
  // 「エラーはどこで出てますか」のような無関係な質問も引っかかるが許容する。
  const SOURCE_QUESTION_RE = new RegExp([
    '出典', '引用元', '原典', '根拠', '裏付け', 'エビデンス', '参考文献',
    // 「ソースコード」「リソース」を巻き込まないよう助詞まで見る
    'ソース\\s*(は|を|が|って|教え|示し|出し|[?？])',
    'どこ(に|で)?(書|載|出て|ありま|でしょ)', 'どこから', 'どこですか', 'どこ\\s*[?？]',
    '何ページ', '何頁', 'どのページ', 'どの(章|節|項)', '何(章|節)',
    'どの資料', 'どのファイル', 'どの本', 'md\\s?ファイル',
    '該当(の|する)?(箇所|部分|ページ|ファイル|記述)', '箇所を?\\s*(教え|示し|知り)',
    '(載って|書いて|記載され)(ない|ません|いない|いません|ますか)',
    '(存在し|実在し)(ない|ません)',
    '本当\\s*[?？]', '本当ですか', '確か(なの|ですか)',
    'S\\d+\\s*(って|とは|は何|は[?？])',
  ].join('|'));

  // 資料を引いたように読める書きぶり。検索していないのにこれが出ていたら、
  // 出典そのものがモデルの作文である可能性が高い。
  // 「によると」のような一般的な言い回しは入れない（雑談で誤爆するため）
  const CITATION_SHAPE_RE = /【\s*S\d+\s*】|[^\s「」『』()（）]+\.md\b|出典|参考文献|原典|に記載され|に書かれて|p\.\s?\d+/;

  // 直前の検索で読んだ資料を、次のターンにも持ち越すための「出典台帳」。
  // ツール結果そのものを残せれば一番いいが、1回の検索で約19,000トークンあり
  // 64K のコンテキストでは2〜3ターンで溢れる。「どの資料の何ページを読んだか」
  // と短い抜粋だけなら数千トークンで収まり、これだけあれば
  // 「この式はどこに出てきますか」には再検索なしで答えられる。
  // 本文の続きが要る質問は、従来どおり検索し直させる。
  function buildSourceLedger(msgs) {
    // parseInt(undefined) は NaN。NaN は ?? をすり抜けるので Number.isFinite で見る
    // (?? が拾うのは null/undefined だけ)。設定が無いと台帳ごと消えていた
    const num = (v, dflt) => { const n = parseInt(v); return Number.isFinite(n) ? Math.max(0, n) : dflt; };
    const turns = num(appConfig.ragLedgerTurns, 1);
    if (!turns) return null;
    const excerpt = num(appConfig.ragLedgerChars, 400);
    // 新しい順に、出典対応表を持つアシスタント発言を turns 件ぶん拾う
    const picked = [];
    for (let i = msgs.length - 1; i >= 0 && picked.length < turns; i--) {
      if (msgs[i].role === 'assistant' && msgs[i].ragSources?.length) picked.push(msgs[i]);
    }
    if (!picked.length) return null;
    const seen = new Set();
    const lines = [];
    for (const m of picked) {
      for (const s of m.ragSources) {
        const id = `${s.filename}#${s.pageText}`;
        if (seen.has(id)) continue;
        seen.add(id);
        // 本文中では短い呼び名で書かれているので、実ファイル名との対応も出す
        const head = `── ${s.label}（${s.filename}）${s.pageText ? ` p.${s.pageText}` : ''} ──`;
        const full = String(s.text || '');
        const body = excerpt ? full.replace(/\s+/g, ' ').slice(0, excerpt) : '';
        lines.push(body ? `${head}\n${body}${full.length > excerpt ? ' …(以下略)' : ''}` : head);
      }
    }
    if (!lines.length) return null;
    return {
      role: 'system',
      content: '【前のターンで実際に読んだ資料】\n'
        + 'これは直前の検索で取得した範囲です。「どの資料の何ページか」を問われたら、この一覧に基づいて答えてください。\n'
        + '本文は抜粋です。続きや細部が要る場合は search_persistent_documents で取り直してください。\n'
        + 'ここに無い資料名・ページ・人名・ファイル名を、読んだかのように書いてはいけません。\n\n'
        + lines.join('\n\n'),
    };
  }

  // 本文に出てくる .md ファイル名を拾う（登録済みかどうかの照合用）
  function mdNamesIn(text) {
    return [...new Set((String(text || '').match(/[^\s「」『』()（）\[\]【】、,]+\.md\b/g) || []))];
  }

  // URLパスからチャットIDを取得（例: /chat/abc123 → "abc123"）
  function getChatIdFromUrl() {
    const m = window.location.pathname.match(/^\/chat\/([a-z0-9]+)$/i);
    return m ? m[1] : null;
  }
  const [chatId, setChatId] = useState(() => {
    const urlId = getChatIdFromUrl();
    return urlId || newChatId();
  });
  const [chatList, setChatList] = useState([]);
  const [fileList, setFileList] = useState([]);
  const [chatTitle, setChatTitle] = useState('');
  const [chatRole, setChatRole] = useState('');  // ユーザーがチャット開始時に設定したLLMの役割

  // ─── マルチLLMオーケストレーション ───
  const [orchInfo, setOrchInfo] = useState({ enabled: false, workflows: [], models: [] });
  const [orchWorkflowId, setOrchWorkflowId] = useState('');   // '' = OFF（通常チャット）
  // ─── VRAM強制解放（GPUモニター） ───
  const [releaseTargets, setReleaseTargets] = useState(null);  // 解放できる対象
  const [releasing, setReleasing] = useState(false);
  const [releaseResult, setReleaseResult] = useState(null);
  const [showRoleEditor, setShowRoleEditor] = useState(false);  // 役割エディタの表示状態
  const [chatLoading, setChatLoading] = useState(false);
  const saveTimerRef = useRef(null);
  // チャットの保存・切替で使う ref (詳細は saveChatSnapshot / loadChat のコメント)
  const latestChatRef = useRef(null);                  // 画面の今の状態 (保存用スナップショット)
  const saveQueueRef = useRef(Promise.resolve(true));  // 保存の直列キュー
  const chatLoadSeqRef = useRef(0);                    // チャット切替の通し番号 (後勝ち)
  const chatIdRef = useRef(chatId);                    // chatId の同期ミラー
  chatIdRef.current = chatId;
  // チャット内でユーザー操作（メッセージ送信・ドキュメント追加等）があったかを追跡
  // 単に履歴を「開いた」だけでは true にならない。これにより updatedAt が無駄に更新されて
  // 順序が変わってしまうのを防ぐ
  const messagesDirtyRef = useRef(false);
  // 未保存の変更あり、の印を立てる。離れたチャットの処理 (世代が古い) からは立てない
  // (立てると、開いただけの切替先チャットが保存し直されて並び順が変わる)
  const markChatDirty = () => { if (isCurrentChatGen()) messagesDirtyRef.current = true; };
  // isLoading の同期ミラー。beforeunload はイベントハンドラの中で「今生成中か」を
  // 即座に判定する必要があり、state のクロージャでは1テンポ古い値を見てしまう。
  // stopGeneration が同期で false にするので、こちらの確認ダイアログでOKした直後に
  // ブラウザ標準のダイアログが二重で出ることもない
  const isLoadingRef = useRef(false);
  isLoadingRef.current = isLoading;
  const sendPreparingRef = useRef(false);   // sendMessage が送信前の確認 (モデルのロード待ち) 中か

  const messagesEndRef = useRef(null);
  const inputRef = useRef(null);
  const fileInputRef = useRef(null);
  const serverFileInputRef = useRef(null);
  const [isRecording, setIsRecording] = useState(false);
  const [webSearchEnabled, setWebSearchEnabled] = useState(true);  // チャット欄でのON/OFFトグル（初期値はconfigを後で反映）
  // ─── Google Drive ───
  // gdriveStatus は /gdrive/status の結果 (enabled / connected / allowWrite 等)。
  // gdriveEnabled はチャット欄のトグル。接続済みでもユーザーがOFFにすればツールを出さない。
  const [gdriveStatus, setGdriveStatus] = useState(null);
  const [gdriveEnabled, setGdriveEnabled] = useState(true);
  // ─── Git (GitHub / Gitea / ローカル git) ───
  // gitStatus は /git/status の結果 (enabled / available / repos / allowWrite 等。トークンは含まない)。
  // gitEnabled はチャット欄の 🐙 トグル。OFF なら git_* ツールを LLM に見せない。
  const [gitStatus, setGitStatus] = useState(null);
  const [gitEnabled, setGitEnabled] = useState(true);
  // 右パネル「🐙 Git」の表示状態
  const [gitRepo, setGitRepo] = useState('');            // 選択中のリポジトリ名
  const [gitRepoInfo, setGitRepoInfo] = useState(null);  // /git/repos/:name/status
  const [gitBranches, setGitBranches] = useState(null);  // /git/repos/:name/branches
  const [gitRef, setGitRef] = useState('');              // 閲覧中の ref ('' = 作業コピー)
  const [gitPath, setGitPath] = useState('');            // 閲覧中のディレクトリ
  const [gitEntries, setGitEntries] = useState([]);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitBusy, setGitBusy] = useState(false);
  const [gitError, setGitError] = useState('');
  const [gitNotice, setGitNotice] = useState('');
  const [gitFileView, setGitFileView] = useState(null);  // { title, path, content, binary, ... }
  const [gitSearchQuery, setGitSearchQuery] = useState('');
  const [gitSearchResults, setGitSearchResults] = useState(null);
  const [gitLog, setGitLog] = useState(null);
  const [gitCommitMsg, setGitCommitMsg] = useState('');
  const [gitNewBranch, setGitNewBranch] = useState('');
  const [gitAddOpen, setGitAddOpen] = useState(false);
  const [gitAddForm, setGitAddForm] = useState({ name: '', url: '', path: '', provider: '', branch: '', username: '', token: '' });
  // ─── 外部LLM (有料API) フォールバック ───
  // cloudLlmStatus: サーバーの /cloud-llm/status (設定の有無・プロバイダ・自動エスカレーション条件・利用回数)。
  //   キーや URL は含まれない (サーバーが返さない)。
  // cloudLlmEnabled: チャット欄の 🌩️ トグル。ON の間は「ツール実行はローカル、最終回答は外部LLM」。
  //   OFF でも、ローカルが限界の時に「外部LLMに聞き直す」ボタンや自動エスカレーションで使える。
  //   課金が絡むので新規チャットでは常に OFF から始める (チャット毎に保存はする)
  const [cloudLlmStatus, setCloudLlmStatus] = useState(null);
  const [cloudLlmEnabled, setCloudLlmEnabled] = useState(false);
  const cloudConfirmedRef = useRef(false);   // 送信前の確認ダイアログはセッション中1回
  const [gdriveFiles, setGdriveFiles] = useState([]);
  const [gdriveFolderId, setGdriveFolderId] = useState('');
  // パンくず: [{ id, name }]。先頭は常にルート
  const [gdriveBreadcrumb, setGdriveBreadcrumb] = useState([{ id: '', name: 'マイドライブ' }]);
  const [gdriveQuery, setGdriveQuery] = useState('');
  const [gdriveLoading, setGdriveLoading] = useState(false);
  const [gdriveError, setGdriveError] = useState('');
  const [gdriveBusy, setGdriveBusy] = useState(false);
  // 直近の GDrive 検索/一覧の結果。LLM が渡してくる「番号・ファイル名・崩れたID」を
  // 実IDに解決するために使う (resolveGdriveFileRef)。チャットをまたいで保持する。
  const gdriveRecentRef = useRef({ list: [], seen: new Map() });
  const [speakingIndex, setSpeakingIndex] = useState(-1);
  const abortRef = useRef(null);
  // 直近のユーザー入力。streamResponse から「日本語で聞かれたか」を見るために持つ
  const lastUserTextRef = useRef('');
  const sendMessageRef = useRef(null);
  const setChatImagesRef = useRef(null);
  const [chatImages, setChatImages] = useState([]); // [{ name, base64, preview }]
  // 小さいテキストファイルのチャット直接添付 (RAG登録せず本文へ全文を埋め込む)
  const [chatTextFiles, setChatTextFiles] = useState([]); // [{ name, text }]
  // FileReader の onload コールバックから最新の合計サイズを参照するためのミラー
  const chatTextFilesRef = useRef([]);
  useEffect(() => { chatTextFilesRef.current = chatTextFiles; }, [chatTextFiles]);
  const [lightboxSrc, setLightboxSrc] = useState(null);

  // ─── モデル一覧取得 ───
  const fetchModels = useCallback(async () => {
    try {
      // llama.cppバックエンド: 独自エンドポイント /models から取得
      const res = await fetch('/models');
      if (!res.ok) throw new Error();
      const data = await res.json();
      const names = (data.models || []).map(m => m.name);
      setAvailableModels(names);
      setAvailableModelsInfo(data.models || []);
      setConnected(true);
      // モデル起動状態を更新
      // modelStarting: 実際にllama-server起動中（chatProcStarting=true）
      // modelReady: ロード完了（current あり、起動中でない、アンロード状態でない）
      setModelStarting(!!data.starting);
      setModelReady(!!data.current && !data.starting && !data.autoUnloaded);
      setAutoUnloadedName(data.autoUnloaded || null);
      setFirstLoadPending(!!data.firstLoadPending);
      setModelStartError(data.startError || null);
      setChatModelLock(data.chatLock || null);
      setServerChatModel(data.current || data.autoUnloaded || null);
      // 現在ロード中モデルのctxを反映（読み取り専用）。
      // currentCtx はロード完了時にサーバーが llama-server の /props から実測した
      // スロットあたりの n_ctx。-np 分割やモデル側の上限調整を反映した実値なので最優先。
      // 取得できない場合のみ config 定義値へフォールバックする
      if (data.currentCtx > 0) {
        setCurrentModelCtx(data.currentCtx);
      } else {
        const loaded = (data.models || []).find(m => m.loaded);
        if (loaded && loaded.ctx) {
          setCurrentModelCtx(loaded.ctx);
        } else if (data.current) {
          // currentがあるがloadedフラグが立っていないケース
          const m = (data.models || []).find(mm => mm.name === data.current);
          if (m && m.ctx) setCurrentModelCtx(m.ctx);
        }
      }
      // 現在ロード中モデルを自動選択（指定がなければ）
      // 優先: 1) ロード中(current), 2) 自動アンロード状態(autoUnloaded=前回モデル),
      //       3) 起動に失敗したモデル, 4) 一覧先頭
      // 3) が無いと、メモリ不足で起動できなかった時に一覧先頭の別モデルへ黙って切り替わり、
      // 失敗の表示も消えてしまう (どのモデルを使っているのか分からなくなる)
      if (!chatModel) {
        if (data.current) setChatModel(data.current);
        else if (data.autoUnloaded) setChatModel(data.autoUnloaded);
        else if (data.chatLock) setChatModel(data.chatLock.model);
        else if (data.startError) setChatModel(data.startError.model);
        else if (names.length > 0) setChatModel(names[0]);
      }
    } catch {
      setConnected(false);
      setAvailableModels([]);
      setModelReady(false);
      setModelStarting(false);
    }
  }, []);

  useEffect(() => {
    if (!authenticated) return;
    fetchModels();
    // 高頻度ポーリング: 接続不良 or 実際のモデル起動中なら3秒ごと
    // 低頻度ポーリング: 通常時も状態変化検出のため15秒ごと
    const intervalId = setInterval(() => {
      if (!connected || modelStarting) fetchModels();
    }, 3000);
    const slowIntervalId = setInterval(() => {
      if (connected && !modelStarting) fetchModels();
    }, 15000);
    return () => {
      clearInterval(intervalId);
      clearInterval(slowIntervalId);
    };
  }, [authenticated, fetchModels, connected, modelStarting]);

  // ─── オーケストレーション情報の取得 ───
  const fetchOrchInfo = useCallback(async () => {
    try {
      const res = await fetch('/orchestra/info');
      if (!res.ok) return;
      const d = await res.json();
      setOrchInfo(d);
      setOrchWorkflowId(prev => {
        // 機能が無効化された / editconfig でワークフローが消された場合は選択を解除し、
        // 通常のモデル選択に戻す（存在しないIDのまま送信できてしまうのを防ぐ）
        if (!d.enabled) return '';
        if (prev) return (d.workflows || []).some(w => w.id === prev) ? prev : '';
        // 既定ワークフローが設定されていれば初期選択する
        if (d.defaultWorkflow && (d.workflows || []).some(w => w.id === d.defaultWorkflow)) {
          return d.defaultWorkflow;
        }
        return prev;
      });
    } catch { /* 未対応サーバーでは無視 */ }
  }, []);

  // 起動時に加え、editconfig 側でワークフローを編集した場合に追従するため定期取得する
  useEffect(() => {
    if (!authenticated) return;
    fetchOrchInfo();
    const id = setInterval(fetchOrchInfo, 30000);
    return () => clearInterval(id);
  }, [authenticated, fetchOrchInfo]);

  // ─── VRAM強制解放 ───
  // GPUパネルを開いている間だけ、解放できる対象を定期取得する
  const fetchReleaseTargets = useCallback(async () => {
    try {
      const r = await fetch('/gpu/release/targets');
      if (r.ok) setReleaseTargets(await r.json());
    } catch { /* 取得できなくてもボタンは押せる */ }
  }, []);

  useEffect(() => {
    if (!authenticated || !gpuPanelOpen || rightPanelTab !== 'gpu') return;
    fetchReleaseTargets();
    const id = setInterval(fetchReleaseTargets, 5000);
    return () => clearInterval(id);
  }, [authenticated, gpuPanelOpen, rightPanelTab, fetchReleaseTargets]);

  async function releaseVram() {
    const t = releaseTargets || {};
    const items = [];
    if (t.chat) items.push(`チャットモデル「${t.chat}」`);
    if (t.embedding) items.push('Embedding');
    if ((t.pool || []).length) items.push(`マルチLLMワーカー ${t.pool.length}台（${t.pool.join(', ')}）`);
    if (t.image) items.push(`画像生成${typeof t.image === 'string' ? `「${t.image}」` : ''}`);
    if (t.tts) items.push('音声合成(TTS)');
    if (t.model3d) items.push('3Dモデル生成');
    if (items.length === 0) {
      setError('解放できるモデルがありません（すでに全てアンロード済みです）');
      return;
    }
    const extNote = t.external > 0
      ? `\n\n※ 外部APIサーバー ${t.external}台は停止しません（意図して公開しているため）`
      : '';
    if (!confirm(`以下をアンロードしてVRAMを解放します。\n\n・${items.join('\n・')}\n\n`
      + `- 進行中の生成があれば中断されます\n`
      + `- チャットモデルは次回の送信時に自動で再ロードされます${extNote}\n\n続行しますか？`)) return;

    setReleasing(true); setError(''); setReleaseResult(null);
    try {
      const r = await fetch('/gpu/release', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),   // 既定: 外部APIサーバー以外を全て解放
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      setReleaseResult(d);
      await fetchReleaseTargets();
      fetchModels();   // モデルのロード状態表示を更新する
    } catch (e) {
      setError(`VRAM解放に失敗しました: ${e.message}`);
    } finally {
      setReleasing(false);
    }
  }

  // ─── GPU 監視 (SSE) ───
  useEffect(() => {
    if (!authenticated) return;
    const evtSource = new EventSource('/sse/gpu');
    evtSource.onmessage = (e) => {
      try { setGpuData(JSON.parse(e.data)); } catch {}
    };
    evtSource.onerror = () => { setGpuData([]); };
    return () => evtSource.close();
  }, [authenticated]);

  // ─── Embedding取得（llama-server OpenAI互換 /v1/embeddings） ───
  async function getEmbedding(text) {
    const res = await fetch('/embed/v1/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'embedding', input: text }),
    });
    if (!res.ok) throw new Error('Embedding取得に失敗しました（embeddingサーバー未起動の可能性）');
    const data = await res.json();
    // OpenAI互換: { data: [{ embedding: [...] }] }
    return data.data?.[0]?.embedding;
  }

  // ─── Embeddingサーバー起動を待つ（ロード中・未起動時に対応） ───
  async function waitForEmbedding() {
    // /models APIで状態確認
    let embedReady = false;
    try {
      const mres = await fetch('/models');
      if (mres.ok) {
        const mdata = await mres.json();
        embedReady = !!mdata.embeddingReady;
      }
    } catch {}
    if (embedReady) return true;

    // 未起動: ダミーEmbeddingリクエストで起動トリガー
    setLoadingMessage('Embeddingモデルをロード中');
    try {
      // 起動を待機しつつトリガー（プロキシ側で自動ロード処理）
      await fetch('/embed/v1/embeddings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'embedding', input: 'ping' }),
      });
    } catch {}

    // 起動完了をポーリング(最大1分、2秒間隔)
    const startWait = Date.now();
    while (Date.now() - startWait < 60000) {
      try {
        const pres = await fetch('/models');
        if (pres.ok) {
          const pdata = await pres.json();
          if (pdata.embeddingReady) {
            setLoadingMessage('');
            return true;
          }
        }
      } catch {}
      await new Promise(r => setTimeout(r, 2000));
    }
    setLoadingMessage('');
    return false;
  }

  // ─── ドキュメント追加 ───
  async function addDocument(name, text) {
    const chunks = chunkText(text);
    const jobId = Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    setError('');

    // Embeddingサーバーが起動していない場合は待機
    const embReady = await waitForEmbedding();
    if (!embReady) {
      setError(`Embeddingモデルの起動に失敗しました。「${name}」をアップロードできません。`);
      return;
    }

    setEmbeddingJobs(prev => [...prev, { id: jobId, name, current: 0, total: chunks.length }]);
    try {
      const embeddings = [];
      for (let i = 0; i < chunks.length; i++) {
        const emb = await getEmbedding(chunks[i]);
        embeddings.push(emb);
        setEmbeddingJobs(prev => prev.map(j => j.id === jobId ? { ...j, current: i + 1 } : j));
      }
      // Embedding の計算中に別のチャットへ移っていたら、移動先には追加しない
      if (!isCurrentChatGen()) {
        setError(`チャットを切り替えたため、ドキュメント「${name}」の追加を中止しました。`);
        return;
      }
      setDocuments(prev => [...prev, { name, text, chunks, embeddings }]);
      markChatDirty();
    } catch (e) {
      setError(`ドキュメント「${name}」のEmbedding生成に失敗: ${e.message}`);
    } finally {
      setEmbeddingJobs(prev => prev.filter(j => j.id !== jobId));
    }
  }

  // ─── RAG検索 ───
  async function retrieveContext(query) {
    if (!ragEnabled || documents.length === 0) return [];
    // Embedding未起動なら起動を待つ
    const embReady = await waitForEmbedding();
    if (!embReady) return [];
    try {
      const qEmb = await getEmbedding(query);
      const scored = [];
      for (const doc of documents) {
        for (let i = 0; i < doc.chunks.length; i++) {
          scored.push({
            chunk: doc.chunks[i],
            docName: doc.name,
            chunkIndex: i,
            doc,
            score: cosineSim(qEmb, doc.embeddings[i]),
          });
        }
      }
      scored.sort((a, b) => b.score - a.score);
      // 行範囲は上位だけ計算する (doc は行範囲の計算にだけ使い、結果には残さない)
      return scored.slice(0, appConfig.ragTopK).map(({ doc, ...h }) => ({
        ...h, lineRange: docChunkLineRange(doc, h.chunkIndex),
      }));
    } catch {
      return [];
    }
  }

  // ─── 生成停止 ───
  function stopGeneration() {
    // コンテキスト圧縮の中断では、最後の応答は完成済みなので触らない
    const wasGenerating = (!!abortRef.current || isLoadingRef.current)
      && abortRef.current?.settleOnStop !== false;
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    // llama-server: HTTPストリーム切断でリクエストはキャンセルされる。
    // GPU使用率は生成中だったスロット分は次のサンプリング後に解放される。
    isLoadingRef.current = false;   // beforeunload 用に同期で落とす
    setIsLoading(false);
    // 「ツール判断中...」等の進行表示をここで確定させる。各処理の AbortError 側でも
    // 消しているが、中断できない待ち (ツール実行中など) の間は届かないため、
    // チャット切替時の保存に進行表示が残ってしまう
    if (wasGenerating) setMessages(settleInterruptedMessages);
  }

  // ─── 生成処理の後始末 (各処理の finally から呼ぶ) ───
  // 自分が始めた生成 (controller) がまだ現役の時だけ「生成中」を解除する。
  // 停止 → すぐ次を送信、チャット切替 → 切替先で送信、のように後続の生成が既に
  // 始まっている時は、遅れて終わった古い処理が後続の isLoading / abortRef を
  // 消さないようにする (停止ボタンが消え、生成中に二重送信できてしまう)。
  // 戻り値: 解除したら true
  function finishGeneration(controller) {
    if (abortRef.current && abortRef.current !== controller) return false;
    abortRef.current = null;
    setIsLoading(false);
    return true;
  }

  // ─── 生成中の離脱ガード ───
  // 生成はこの画面 (ブラウザ) が進めているので、チャットを離れると続けられない。
  // 移動の前に必ず確認し、続行するなら先に生成を中断してから移動する。
  // 質問と途中までの応答は、移動する側 (loadChat / newChat / pagehide) が保存する。
  // (以前は生成中の自動保存を止めたまま読み込み直していたため、最後のやり取りが
  //  丸ごと消えていた)
  //
  // 呼び出し側は「移動する = true」「やめる = false」で分岐する。
  function confirmLeaveWhileGenerating(action) {
    if (!isLoading && !isLoadingRef.current) return true;
    const ok = window.confirm(
      `⏳ まだ生成中です。\n`
      + `${action}すると生成は中断されます（質問と途中までの応答は保存され、`
      + `後から「続きを生成」で再開できます）。\n`
      + `${action}しますか？（キャンセルすると、そのまま生成を続けます）`);
    if (!ok) return false;
    stopGeneration();
    return true;
  }

  // ─── チャット送信 ───
  // 503 等のリトライ付き fetch ヘルパー
  // チャットモデルがロード中の場合、サーバーは503を返す前に待機するが
  // それでも初回ロード遅延等で503が来ることがある。最大5回リトライ。
  // 500/502/504 などサーバー側の一時的エラーも対象（一時的なクラッシュやプロキシ問題の自動復帰）
  async function fetchWithRetry(url, options, maxRetries = 5) {
    let lastError = null;
    for (let i = 0; i <= maxRetries; i++) {
      const res = await fetch(url, options);
      if (res.ok) return res;
      // リトライ対象のステータスコード
      const isRetryable = res.status === 503 || res.status === 500 || res.status === 502 || res.status === 504;
      if (!isRetryable) return res;  // 4xx 等は即エラー扱い（呼び出し側で処理）
      if (i === maxRetries) return res;  // 最後の試行
      // 一時的エラー: 少し待ってリトライ
      let info = '';
      try {
        const errData = await res.clone().json();
        info = errData.error || '';
      } catch {}
      console.log(`[fetch ${res.status}] ${info} → 5秒後にリトライ (${i + 1}/${maxRetries})`);
      await new Promise(r => setTimeout(r, 5000));
      // AbortController がトリガーされてたら中断
      if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    }
    return null;
  }

  // ─── マルチLLMオーケストレーション実行 ───
  // 通常チャット（フロント側でツール判断→llama-serverへ）とは別経路で、
  // サーバーの /orchestra/run にワークフロー実行を委譲し、SSEで進捗を受け取る。
  async function runOrchestration(text) {
    const wf = (orchInfo.workflows || []).find(w => w.id === orchWorkflowId);
    if (!wf) {
      setError('選択中のワークフローが見つかりません。設定を確認してください。');
      return;
    }

    // 進捗はミュータブルに更新し、一定間隔でだけ state に反映する（描画負荷対策）
    const orch = {
      workflowName: wf.name, status: 'running', mode: null, reason: '',
      nodes: [], freeVramMB: null, requiredVramMB: null, error: '',
    };

    const pendingImages = [...chatImages];
    const pendingTextFiles = [...chatTextFiles];
    const userMsg = {
      role: 'user', content: text,
      images: pendingImages.length
        ? pendingImages.map(img => ({ name: img.name, base64: img.base64, preview: img.preview }))
        : undefined,
      textFiles: pendingTextFiles.length
        ? pendingTextFiles.map(f => ({ name: f.name, text: f.text }))
        : undefined,
    };
    setMessages(prev => [...prev, userMsg, { role: 'assistant', content: '', orchestra: orch }]);
    markChatDirty();
    // 質問は実行を待たずに保存しておく (理由は sendMessage の同じ箇所を参照)
    saveChatSnapshot({ ...latestChatRef.current, messages: [...latestChatRef.current.messages, userMsg] });
    setInput('');
    setChatImages([]);
    setChatTextFiles([]);
    if (inputRef.current) inputRef.current.style.height = 'auto';
    setIsLoading(true);
    setError('');
    autoScrollRef.current = true;
    lastProgScrollRef.current = 0;

    const controller = new AbortController();
    abortRef.current = controller;

    // 直近履歴（履歴中の画像までは送らない。テキストのみ）
    const RECENT = appConfig.recentMessageCount || 6;
    // 出典キーは「そのターン限りの通し番号」なので、履歴に渡す前に実際の
    // 資料名へ開いておく（詳細は resolveStaleSourceKeys のコメント）
    const history = messages.slice(-RECENT)
      .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content)
      .map(m => ({ role: m.role, content: expandInlineTextFiles(m, resolveStaleSourceKeys(m)) }));

    // 参照ドキュメント: チャット添付分はブラウザ側に埋め込みがあるのでここで検索する。
    // サーバー側の永続RAGは /orchestra/run 内で検索され、両者が統合される。
    let docChunks = [];
    if ((wf.nodes || []).some(n => n.useRag) && documents.length > 0) {
      setLoadingMessage('ドキュメントを検索中');
      try {
        const hits = await retrieveContext(text);
        docChunks = hits.map(h => ({ text: h.chunk, source: h.docName, score: h.score }));
      } catch { /* 検索できなくても実行は続ける */ }
      setLoadingMessage('');
    }

    let finalText = '';
    let flushTimer = null;
    const flush = () => {
      flushTimer = null;
      // <think> は ThinkingBlock に分離して表示する（通常チャットと揃える）
      const thinkMatch = finalText.match(/<think>([\s\S]*?)(?:<\/think>|$)/i);
      const thinking = thinkMatch ? thinkMatch[1].trim() : '';
      const content = finalText.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '').trim();
      setMessages(prev => {
        const next = [...prev];
        const idx = next.length - 1;
        if (idx >= 0 && next[idx].role === 'assistant') {
          next[idx] = {
            ...next[idx],
            content,
            thinking: thinking || undefined,
            orchestra: { ...orch, nodes: orch.nodes.map(n => ({ ...n })) },
          };
        }
        return next;
      });
    };
    const scheduleFlush = () => { if (!flushTimer) flushTimer = setTimeout(flush, 80); };
    const findNode = (id) => orch.nodes.find(n => n.id === id);

    try {
      const res = await fetch('/orchestra/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workflowId: wf.id,
          // インライン添付ファイルはクエリ本文に展開して渡す (ワークフロー側の変更不要)
          query: expandInlineTextFiles({ textFiles: pendingTextFiles }, text),
          history, role: chatRole,
          docChunks,
          images: pendingImages.map(img => ({ name: img.name, base64: img.base64 })),
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try { msg = (await res.json()).error || msg; } catch {}
        throw new Error(msg);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          const line = chunk.split('\n').find(l => l.startsWith('data:'));
          if (!line) continue;
          let ev;
          try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }

          if (ev.type === 'plan') {
            orch.mode = ev.mode;
            orch.reason = ev.reason;
            orch.freeVramMB = ev.freeVramMB;
            orch.requiredVramMB = ev.requiredVramMB;
            orch.marginVramMB = ev.marginVramMB;
            orch.shortageVramMB = ev.shortageVramMB;
            orch.footprintVramMB = ev.footprintVramMB;
            orch.loadedVramMB = ev.loadedVramMB;
            orch.ragChunkCount = ev.ragChunkCount;
            orch.imageCount = ev.imageCount;
            orch.vramBreakdown = ev.vramBreakdown;
            orch.nodes = (ev.nodes || []).map(n => ({
              id: n.id, label: n.label, model: n.model, type: n.type,
              status: 'pending', text: '', ms: 0,
            }));
          } else if (ev.type === 'degraded') {
            // ワーカーが落ちて逐次スワップに切り替わった
            orch.mode = ev.mode;
            orch.degradedReason = ev.reason;
          } else if (ev.type === 'node_start') {
            const n = findNode(ev.id);
            if (n) { n.status = 'running'; n.text = ''; n.error = null; }
          } else if (ev.type === 'node_delta') {
            const n = findNode(ev.id);
            if (n) n.text += ev.delta;
          } else if (ev.type === 'node_speaker') {
            const n = findNode(ev.id);
            if (n) {
              n.speaker = ev.label;
              n.round = ev.round;
              n.text += `${n.text ? '\n\n' : ''}【${ev.label}・${ev.round}巡目】\n`;
            }
          } else if (ev.type === 'node_route') {
            const n = findNode(ev.id);
            if (n) { n.text = `→ ${ev.label}`; n.route = ev.label; }
          } else if (ev.type === 'node_done') {
            const n = findNode(ev.id);
            if (n) { n.status = 'done'; n.ms = ev.ms; if (ev.text) n.text = ev.text; n.speaker = null; }
          } else if (ev.type === 'node_condition') {
            const n = findNode(ev.id);
            if (n) n.condition = ev.reason;
          } else if (ev.type === 'node_skipped') {
            const n = findNode(ev.id);
            if (n) { n.status = 'skipped'; if (ev.reason) n.skipReason = ev.reason; }
          } else if (ev.type === 'node_error') {
            const n = findNode(ev.id);
            if (n) { n.status = 'error'; n.error = ev.error; }
          } else if (ev.type === 'final') {
            finalText = ev.text || '';
          } else if (ev.type === 'done') {
            orch.status = 'done';
          } else if (ev.type === 'error') {
            orch.status = 'error';
            orch.error = ev.error;
          }
          scheduleFlush();
        }
      }
      if (!finalText && orch.status !== 'error') {
        orch.error = '最終出力が得られませんでした。各ノードの結果を確認してください。';
      }
    } catch (e) {
      if (e.name === 'AbortError') {
        orch.status = 'done';
        orch.error = '生成を停止しました。';
      } else {
        orch.status = 'error';
        orch.error = e.message;
        setError(`オーケストレーション実行エラー: ${e.message}`);
      }
    } finally {
      if (flushTimer) clearTimeout(flushTimer);
      if (orch.status === 'running') orch.status = 'done';
      flush();
      finishGeneration(controller);
    }
  }

  async function sendMessage() {
    const text = input.trim();
    const hasImages = chatImages.length > 0;
    const hasTextFiles = chatTextFiles.length > 0;
    if ((!text && !hasImages && !hasTextFiles) || isLoading) return;

    // ─── エージェントハーネス: UserPromptSubmit フック ───
    // config.json の harness.hooks に宣言された入力検査 (deny) を送信前に評価する。
    // (/js/harness_client.js が window.HarnessClient を生やす。未読み込みなら素通し)
    if (window.HarnessClient) {
      const pv = window.HarnessClient.checkUserPrompt(appConfig.harness, text);
      if (!pv.allow) {
        setError(`ハーネスのフックによりこのリクエストは送信されません: ${pv.reason}`);
        return;
      }
    }

    // モデル選択でマルチLLMワークフローが選ばれている場合は、
    // 通常のツール判断・RAG経路ではなくサーバー側のオーケストレータに委譲する。
    // ワークフローは自前でワーカーを起動するため chatModel のロード状態は問わない
    if (orchInfo.enabled && orchWorkflowId) {
      const wf = (orchInfo.workflows || []).find(w => w.id === orchWorkflowId);
      // 画像を受け取るノードが1つも無いワークフローに画像を送っても無視されるだけなので知らせる
      if (hasImages && !(wf?.nodes || []).some(n => n.useImages)) {
        setError('このワークフローには画像を受け取るノードがありません。'
          + '設定 → 🎼 マルチLLM でノードの「画像を渡す」を有効にしてください。');
        return;
      }
      return runOrchestration(text);
    }

    if (!chatModel) return;

    // モデル未ロード時は送信できない（ただし firstLoadPending = 初回ロード待ち、または autoUnloadedName = アイドルアンロード状態 は送信時にロードするのでOK）
    if (!modelReady && !firstLoadPending && !autoUnloadedName) {
      if (modelStartError && !modelStarting) {
        // 起動失敗のバナーを閉じていても、送れない理由はもう一度見せる
        setDismissedStartErrorAt(null);
        setError(`モデルを起動できません: ${modelStartError.summary}`);
        return;
      }
      setError(modelStarting
        ? 'モデルを起動中です。完了までお待ちください...'
        : 'モデルがロードされていません。しばらくお待ちください...');
      return;
    }

    // Embedding処理中（ドキュメントの埋め込み生成中）は送信を待たせる
    // 並行リクエストでllama-serverが詰まるのを防ぐ
    if (embeddingJobs.length > 0) {
      setError('ドキュメントのEmbedding生成中です。完了までお待ちください...');
      return;
    }

    // 送信直前に /models で最新状態を確認（アイドルアンロード後の競合回避）
    // この確認 (モデルのロード待ちを含み最大2分) の間は isLoading がまだ立っていない
    // ので、Enter の連打で同じ質問が二重に送られないよう別の印で塞ぐ
    if (sendPreparingRef.current) return;
    sendPreparingRef.current = true;
    try {
      const mres = await fetch('/models');
      if (mres.ok) {
        const mdata = await mres.json();
        // アンロード状態 or 起動中なら、ロード完了を待ってから送信続行
        if (!mdata.current || mdata.starting || mdata.autoUnloaded) {
          setModelReady(false);

          // 自動アンロードからの復帰 or 初回ロード: ダミーリクエストで再ロード開始
          // (mdata.autoUnloaded がない場合でも、!mdata.current ならまだ一度もロードされていない初回状態)
          if (mdata.autoUnloaded || (!mdata.current && !mdata.starting)) {
            const targetModel = mdata.autoUnloaded || chatModel;
            const isFirst = mdata.firstLoadPending;
            console.log(`[${isFirst ? '初回ロード' : 'アイドル復帰'}] モデル「${targetModel}」のロードを開始`);
            setLoadingMessage(isFirst
              ? `モデル「${targetModel}」をロード中`
              : `モデル「${targetModel}」を再ロード中`);
            // 503を期待しつつヘルスチェック的に叩いて再ロードトリガー
            fetch('/v1/chat/completions', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ model: chatModel, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }),
            }).catch(() => {});
          } else if (mdata.starting) {
            setLoadingMessage(`モデルを起動中`);
          } else {
            setLoadingMessage(`モデルをロード中`);
          }

          // ロード完了をポーリングで待機（最大2分）
          const maxWaitMs = 120000;
          const startWait = Date.now();
          let ready = false;
          let startError = null;
          while (Date.now() - startWait < maxWaitMs) {
            await new Promise(r => setTimeout(r, 2000));
            try {
              const pres = await fetch('/models');
              if (!pres.ok) continue;
              const pdata = await pres.json();
              // 起動に失敗した (メモリ不足等) なら、タイムアウトまで待たずに理由を出す。
              // サーバーは失敗直後のモデルを自動では起動し直さないので、待っても変わらない
              if (pdata.startError && !pdata.starting && !pdata.current) {
                startError = pdata.startError;
                break;
              }
              if (pdata.current && !pdata.starting && !pdata.autoUnloaded) {
                ready = true;
                setModelReady(true);
                setModelStarting(false);
                setAutoUnloadedName(null);
                setLoadingMessage('');
                break;
              }
            } catch {}
          }
          if (startError) {
            setModelStartError(startError);
            setDismissedStartErrorAt(null);
            setModelStarting(false);
            setLoadingMessage('');
            return;
          }
          if (!ready) {
            setError('モデルのロードがタイムアウトしました。しばらくしてから再度送信してください。');
            setLoadingMessage('');
            return;
          }
          // ロード完了 → 続けて送信処理を実行
          console.log('[アイドル復帰] ロード完了、送信処理を続行');
        }
      }
    } catch (e) {
      console.warn('モデル状態確認エラー:', e);
    } finally {
      sendPreparingRef.current = false;
    }
    // ロード待ちの間に別のチャットへ移っていたら送らない
    // (入力欄の内容はそのまま残るので、移動先で送り直せる)
    if (!isCurrentChatGen()) return;

    // 録音中なら停止（送信テキストが確定したので）
    if (isRecording) stopRecording();

    const pendingImages = [...chatImages];
    const pendingTextFiles = [...chatTextFiles];
    // 漏れた思考ブロックの判定に使う（日本語で聞かれた時だけ英語ブロックを疑う）
    lastUserTextRef.current = text || '';
    const userMsg = {
      role: 'user',
      content: text || (hasImages ? '(画像を送信)' : '(ファイルを送信)'),
      images: hasImages ? pendingImages.map(img => ({ name: img.name, base64: img.base64, preview: img.preview })) : undefined,
      // インライン添付 (小さいテキストの直接添付)。画面には 📄 チップで出し、
      // モデルへ送る時に expandInlineTextFiles が本文へ全文を展開する
      textFiles: hasTextFiles ? pendingTextFiles.map(f => ({ name: f.name, text: f.text })) : undefined,
    };
    setMessages(prev => [...prev, userMsg]);
    markChatDirty();  // ユーザー送信があったので並び替え対象
    // 質問は生成を待たずに保存しておく。生成は数分かかることがあり、自動保存は
    // 生成が終わるまで走らないので、その間にタブが落ちると質問ごと消える
    saveChatSnapshot({ ...latestChatRef.current, messages: [...latestChatRef.current.messages, userMsg] });
    setInput('');
    setChatImages([]);
    setChatTextFiles([]);
    // textareaの高さを初期サイズにリセット（onInputで広がったままにならないように）
    if (inputRef.current) {
      inputRef.current.style.height = 'auto';
    }
    setIsLoading(true);
    setError('');
    autoScrollRef.current = true;
    lastProgScrollRef.current = 0;  // 差分チェックをリセット

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const today = new Date();
      const dateStr = `${today.getFullYear()}年${today.getMonth() + 1}月${today.getDate()}日`;
      // システムプロンプトを config.systemPrompts から組み立て（テンプレート変数 {date} を展開）
      const sp = appConfig.systemPrompts || {};
      const fillTemplate = (str, vars) => (str || '').replace(/\{(\w+)\}/g, (_, k) => vars[k] != null ? vars[k] : '');
      const systemPrompt = fillTemplate(sp.base || '', { date: dateStr });
      // ─── 会話履歴の構築 ───
      // historyMode:
      //   'compaction' (デフォルト): Claude風。履歴は無圧縮のまま送り、コンテキスト
      //     上限に近づいた時だけLLM自身に要約させて古い部分を1つの要約に置き換える。
      //     トークン使用率は圧縮が走るまで単調に増え、圧縮時に一段下がる。
      //   'weighted': 従来方式。直近N件以外を毎ターン500文字に切り詰めて送る。
      const historyMode = appConfig.historyMode || 'compaction';
      const allMessages = [...messages, userMsg];
      const history = [];

      // メッセージ列をそのままOpenAI互換形式でhistoryに積む（両モード共通）。
      // 最後のユーザー質問の強調は、小型ローカルモデルが古い話題に引きずられる
      // のを防ぐためのもので、コンテキスト管理方式とは独立に維持する
      const pushVerbatim = (list) => {
        list.forEach((m, i) => {
          const isLast = i === list.length - 1;
          const hasImages = m.images && m.images.length > 0;
          // 出典キーは「そのターン限りの通し番号」なので、履歴に渡す前に
          // 実際の資料名へ開いておく（詳細は resolveStaleSourceKeys のコメント）
          let textContent = resolveStaleSourceKeys(m);
          // インライン添付ファイルは表示用 content に含まれないので、ここで全文を展開する
          textContent = expandInlineTextFiles(m, textContent);
          if (isLast && m.role === 'user' && textContent) {
            textContent = `【今この質問に回答してください】\n${textContent}`;
          }

          const h = { role: m.role };
          if (hasImages) {
            // OpenAI互換 (llama-server): content配列で text + image_url を送る
            h.content = [];
            if (textContent) h.content.push({ type: 'text', text: textContent });
            for (const img of m.images) {
              // base64がdata URI形式(data:image/png;base64,...)を含むかチェックして整形
              const dataUrl = img.base64.startsWith('data:')
                ? img.base64
                : `data:image/png;base64,${img.base64}`;
              h.content.push({ type: 'image_url', image_url: { url: dataUrl } });
            }
          } else {
            h.content = textContent;
          }
          history.push(h);
        });
      };

      if (historyMode === 'weighted') {
        // ─── 従来: 履歴の重み付き構築 ───
        const RECENT_COUNT = appConfig.recentMessageCount || 6;  // 直近N件はそのまま送信
        const MAX_TOTAL = 20;
        const plain = allMessages.filter(m => m.role !== 'compaction');
        const recentSlice = plain.slice(-Math.min(MAX_TOTAL, plain.length));
        // recentSliceを「古い参考」と「直近そのまま」に分割
        const splitIdx = Math.max(0, recentSlice.length - RECENT_COUNT);
        const oldMessages = recentSlice.slice(0, splitIdx);    // 古い: 参考情報扱い
        const recentMessages = recentSlice.slice(splitIdx);    // 直近: 通常 + 最後を強調

        // 古いメッセージは参考情報として包む（複数まとめて1つのsystemメモに）
        if (oldMessages.length > 0) {
          const summary = oldMessages.map(m => {
            const role = m.role === 'user' ? 'ユーザー' : 'アシスタント';
            const content = resolveStaleSourceKeys(m).slice(0, 500);  // 各500文字に圧縮
            return `[${role}] ${content}`;
          }).join('\n\n');
          history.push({
            role: 'system',
            content: `【参考: 過去の会話履歴（${oldMessages.length}件）】\n以下は背景情報です。最新の質問への回答に直接関連する場合のみ参照してください。\n\n${summary}`,
          });
        }
        pushVerbatim(recentMessages);
      } else {
        // ─── Claude風コンパクション ───
        const cc = appConfig.contextCompaction || {};
        const threshold = cc.threshold ?? 0.75;            // n_ctxのこの割合を超えたら圧縮
        const keepRecent = Math.max(2, cc.keepRecent ?? 4); // 圧縮後も原文で残す直近件数

        // 前回の圧縮位置（roleが'compaction'のマーカー）を探す。
        // マーカーより前のメッセージは画面には残るが、モデルには要約だけを送る
        let markerIdx = -1;
        for (let i = allMessages.length - 1; i >= 0; i--) {
          if (allMessages[i].role === 'compaction') { markerIdx = i; break; }
        }
        let summaryText = markerIdx >= 0 ? allMessages[markerIdx].content : '';
        let liveStart = markerIdx + 1;

        // 次のプロンプトのトークン数を見積もる。直近の実測値
        // (usage.prompt_tokens + completion_tokens) を基準に、その後に増えた
        // メッセージ分だけ文字数から概算で足す（日本語≒1字1トークン、英語≒4字1トークン
        // の中間として2字1トークンで概算）
        const estTok = (s) => Math.ceil(String(s || '').length / 2);
        const textOf = (m) => typeof m.content === 'string' ? m.content : '';
        // インライン添付ファイルも実際にはプロンプトへ展開されるので見積もりに含める
        const estTokMsg = (m) => estTok(textOf(m))
          + (m.textFiles || []).reduce((s, f) => s + estTok(f.text), 0);
        let lastInfoIdx = -1;
        for (let i = allMessages.length - 1; i >= liveStart; i--) {
          if (allMessages[i].tokenInfo) { lastInfoIdx = i; break; }
        }
        let estimated;
        if (lastInfoIdx >= 0) {
          const ti = allMessages[lastInfoIdx].tokenInfo;
          estimated = (ti.promptTokens || 0) + (ti.completionTokens || 0);
          for (let i = lastInfoIdx + 1; i < allMessages.length; i++) {
            estimated += estTokMsg(allMessages[i]);
            if (allMessages[i].images) estimated += allMessages[i].images.length * 800;
          }
        } else {
          estimated = estTok(systemPrompt) + estTok(summaryText);
          for (let i = liveStart; i < allMessages.length; i++) {
            estimated += estTokMsg(allMessages[i]);
            if (allMessages[i].images) estimated += allMessages[i].images.length * 800;
          }
        }

        // 圧縮対象（圧縮後も残す直近keepRecent件を除いた未圧縮メッセージ）が
        // 2件以上あり、見積もりが閾値を超えていたら圧縮を実行
        const compactible = allMessages.length - liveStart - keepRecent;
        if (numCtx > 0 && estimated > numCtx * threshold && compactible >= 2) {
          console.log(`[コンパクション] 推定${estimated}tok > ${Math.round(numCtx * threshold)}tok (ctx=${numCtx}) → 会話を要約`);
          setLoadingMessage('コンテキスト上限に近づいたため、会話を要約して圧縮中...');
          try {
            const target = allMessages.slice(liveStart, allMessages.length - keepRecent)
              .filter(m => (m.role === 'user' || m.role === 'assistant') && resolveStaleSourceKeys(m));
            const newSummary = await requestConversationSummary(target, summaryText, controller.signal);
            if (newSummary) {
              summaryText = newSummary;
              liveStart = allMessages.length - keepRecent;
              // 画面表示・保存用に圧縮位置へマーカーを挿入（チャット保存で永続化される）。
              // 過去のマーカーはそのまま残すが、モデルへは最新の要約だけを送る
              const marker = { role: 'compaction', content: newSummary };
              setMessages(prev => {
                const cut = prev.length - keepRecent;
                if (cut < 0) return prev;
                return [...prev.slice(0, cut), marker, ...prev.slice(cut)];
              });
              markChatDirty();
              console.log(`[コンパクション] 完了: ${target.length}件 → 要約${newSummary.length}文字`);
            }
          } catch (e) {
            if (e.name === 'AbortError') throw e;
            // 失敗しても今回は未圧縮のまま送信（閾値は上限より手前なのでまだ収まる。
            // 次のターンで再試行される）
            console.warn('[コンパクション] 要約に失敗、今回は未圧縮で送信:', e);
          }
          setLoadingMessage('');
        }

        if (summaryText) {
          history.push({
            role: 'system',
            content: `【これまでの会話の要約】\n以下はコンテキスト節約のため要約された、それ以前の会話の内容です。\n\n${summaryText}`,
          });
        }
        pushVerbatim(allMessages.slice(liveStart).filter(m => m.role !== 'compaction'));
      }

      // 直前に読んだ資料の台帳を、今回の質問の直前に差し込む。
      // ツール結果は履歴に残らないので、これが無いとモデルは
      // 出典キーだけを頼りに中身を思い出そうとして作文する
      const ledger = buildSourceLedger(allMessages);
      if (ledger) {
        history.splice(Math.max(0, history.length - 1), 0, ledger);
        console.log(`[出典台帳] ${ledger.content.length}文字を履歴に追加`);
      } else {
        // 乗らなかった時こそ理由が要る。台帳は黙って消えると気づけない
        const withSrc = allMessages.filter(m => m.role === 'assistant' && m.ragSources?.length).length;
        console.log(`[出典台帳] 追加なし (ragLedgerTurns=${appConfig.ragLedgerTurns}, `
          + `ragLedgerChars=${appConfig.ragLedgerChars}, 出典付きの過去回答=${withSrc}件)`);
      }

      // OpenAI互換パラメータ（llama-server）
      // num_ctxはサーバー起動時に固定されるためリクエスト時は不要
      const llamaCommonOptions = {
        top_k: appConfig.topK,
        top_p: appConfig.topP,
        temperature: appConfig.temperature,
        // 繰り返し/思考ループ対策 (Qwen3 等の thinking ループ防止)
        repeat_penalty: appConfig.repeatPenalty,
        repeat_last_n: appConfig.repeatLastN,
        presence_penalty: appConfig.presencePenalty,
        frequency_penalty: appConfig.frequencyPenalty,
        dry_multiplier: appConfig.dryMultiplier,
        dry_base: appConfig.dryBase,
        dry_allowed_length: appConfig.dryAllowedLength,
        dry_penalty_last_n: appConfig.dryPenaltyLastN,
        // 暴走ループの安全網: 1応答あたりの最大トークン
        max_tokens: appConfig.agentContext?.largePredict || appConfig.chatMaxTokens || 8192,
        // llama.cpp拡張: cache_promptで高速化
        cache_prompt: true,
      };

      // Web検索が利用可能か: configで許可されており、かつチャット欄でONになっている
      const webSearchActive = appConfig.webSearch !== false && webSearchEnabled;

      // Google Drive が使えるか: configで有効 + 認可済み + チャット欄でON
      const gdriveActive = !!(appConfig.googleDrive?.enabled
        && gdriveStatus?.connected
        && gdriveEnabled);
      // 書き込み/削除は config 側で明示的に許可されている場合のみツールを出す
      const gdriveCanWrite = gdriveActive && !!gdriveStatus?.allowWrite;
      const gdriveCanDelete = gdriveActive && !!gdriveStatus?.allowDelete;

      // Git が使えるか: configで有効 + リポジトリ登録済み + チャット欄でON
      const gitActive = !!(appConfig.git?.enabled && gitStatus?.available && gitEnabled);

      // 永続RAGが使えるか: embedding利用可 + 選択範囲に資料あり + 📚プルダウンで検索対象を選択済み。
      // 「使用しない」の間は検索ツールもRAG用システムプロンプトも出さないので、
      // 雑談やコード生成に無関係なベクトル検索が挟まらない
      const persistentRagActive = persistentRagAvailable
        && persistentRagDocCount > 0
        && persistentRagEnabled;

      // ツール判断ループ(agentic)に入る条件。
      // ドキュメント添付 or Web検索ON に加え、画像生成/音声合成/Google Drive が有効なら
      // 「描いて」「音声にして」「ドライブの資料見て」等を検出できるよう常にツール判断を通す。
      // 永続RAGがONなら（資料があるなら）ツール判断は必要。これが条件から漏れていると、
      // Web検索も画像生成も切った「資料を読むだけ」の構成で
      // search_persistent_documents に一生たどり着けない
      const useAgentic = appConfig.ragMode === 'agentic'
        && (documents.length > 0 || webSearchActive || appConfig.imageGen || appConfig.ttsGen || appConfig.model3dGen || gdriveActive
            || gitActive || persistentRagActive);

      if (useAgentic) {
        // ─── Agentic RAG + Web検索: LLMがツールで検索を判断 ───
        const tools = [];

        if (documents.length > 0) {
          const docNames = documents.map(d => d.name).join(', ');
          tools.push({
            type: 'function',
            function: {
              name: 'search_documents',
              description: `チャットに添付されたドキュメントから関連情報を検索する。検索対象のドキュメント: ${docNames}。これらのドキュメントについての質問は必ずこのツールを使用すること。テキストで関数呼び出しを書くのではなく、必ず実際のtool_callとして呼び出すこと。`,
              parameters: {
                type: 'object',
                properties: {
                  query: { type: 'string', description: '検索クエリ(質問の核心を簡潔に。ファイル名そのものではなく、内容に関するキーワード)' }
                },
                required: ['query']
              }
            }
          });
        }

        // 永続RAG (サーバー側 ml/rag/ に登録済みのドキュメント)
        // チャット添付ドキュメントとは独立した恒久的な知識ベース。
        // embedding 利用可能 + 選択カテゴリに資料あり + 📚プルダウンで選択済み のとき追加
        // (検索もツール定義の資料一覧も、プルダウンで選んだカテゴリの範囲に絞られる)
        if (persistentRagActive) {
          const docSummary = summarizePersistentRagDocs(10);
          tools.push({
            type: 'function',
            function: {
              name: 'search_persistent_documents',
              description: `サーバーに恒久的に登録済みのRAGドキュメント (${docSummary}) から、embedding ベクトル類似度で関連箇所を検索する。社内文書・マニュアル・ポリシー・FAQ・ナレッジベース等、チャット添付ではなくサーバー側に保管された資料を参照するためのツール。テキストで関数呼び出しを書くのではなく、必ず実際のtool_callとして呼び出すこと。`,
              parameters: {
                type: 'object',
                properties: {
                  query: { type: 'string', description: '検索したい内容・キーワード (質問の核心を簡潔に)' }
                },
                required: ['query']
              }
            }
          });
        }

        // RAG ドキュメントの原文を行番号付きで読む。検索結果はチャンク (数百文字) の
        // 断片なので、ソースコードの修正や関数全体の説明にはこれで前後を読ませる。
        // チャット添付ドキュメントはブラウザに全文があるので手元で切り出し、
        // サーバー登録資料は /rag/read で読む (doc_reader.js の読み込みに失敗していたら出さない)
        if (window.DocReader && (documents.length > 0 || persistentRagActive)) {
          const readable = [
            ...documents.map(d => d.name),
            ...(persistentRagActive ? persistentRagDocNames.slice(0, 10) : []),
          ];
          tools.push({
            type: 'function',
            function: {
              name: 'read_document',
              description: `RAGドキュメント (${readable.join(', ')}${persistentRagActive && persistentRagDocNames.length > 10 ? ' など' : ''}) の原文を、行番号付きで行単位に読む。`
                + 'search_documents / search_persistent_documents の結果は数百文字の断片なので、ソースコードの修正・関数やクラス全体の説明・'
                + 'ファイル全体の構造の把握が必要な時は、検索結果の「行 a〜b」を手がかりにこのツールで前後の原文を読んでから答えること。'
                + '小さいファイルは start_line/end_line を省略すれば全体が返る。長い場合は途中で止まり、続きの start_line が案内される。'
                + '行頭の「番号 | 」は位置表示で原文には含まれないので、コードを書くときは付けないこと。'
                + 'テキストで関数呼び出しを書くのではなく、必ず実際のtool_callとして呼び出すこと。',
              parameters: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: 'ドキュメント名 (検索結果に出たファイル名。登録資料は出典キー S1 等でも可)' },
                  start_line: { type: 'integer', description: '読み始める行 (1始まり。省略時は1)' },
                  end_line: { type: 'integer', description: '読み終わる行 (この行を含む。省略時は読める上限まで)' },
                },
                required: ['name']
              }
            }
          });
        }

        if (webSearchActive) {
          tools.push({
            type: 'function',
            function: {
              name: 'web_search',
              description: 'インターネットでWebページを検索する。最新情報、知らないこと、事実確認が必要な場合に使用する。',
              parameters: {
                type: 'object',
                properties: {
                  query: { type: 'string', description: '検索クエリ（簡潔で具体的に）' }
                },
                required: ['query']
              }
            }
          });
        }

        // ─── Google Drive ツール ───
        // 参照系 (検索/一覧/読み込み/サーバー取り込み) は接続済みなら常に提供する。
        // 「ドライブの資料を見て」のような依頼はキーワード事前判定が効きにくいため、
        // web_search と同じくトグルON = 常時提供の方針にしている。
        if (gdriveActive) {
          tools.push({
            type: 'function',
            function: {
              name: 'gdrive_search_files',
              description: 'Google Drive 上のファイルを、ファイル名と本文の全文検索で探す。ユーザーが「ドライブ」「Google Drive」「グーグルドライブ」「クラウド上のファイル」等に言及したら最初にこれを使う。返り値の id を gdrive_read_file に渡して中身を読むこと。テキストで関数呼び出しを書くのではなく、必ず実際のtool_callとして呼び出すこと。',
              parameters: {
                type: 'object',
                properties: {
                  query: { type: 'string', description: '検索キーワード（ファイル名の一部、または本文に含まれる語。簡潔に）' },
                  folderId: { type: 'string', description: '任意: 絞り込むフォルダのIDまたはフォルダ名' },
                },
                required: ['query'],
              },
            },
          });
          tools.push({
            type: 'function',
            function: {
              name: 'gdrive_list_files',
              description: 'Google Drive のフォルダの中身を一覧する。folderId 省略でマイドライブ直下。folderId にはIDのほか "資料/2026年度" のようなフォルダパスも指定できる。「ドライブに何がある?」のような質問で使う。',
              parameters: {
                type: 'object',
                properties: {
                  folderId: { type: 'string', description: '任意: フォルダIDまたはフォルダ名/パス' },
                  query: { type: 'string', description: '任意: このフォルダ内での絞り込みキーワード' },
                },
              },
            },
          });
          tools.push({
            type: 'function',
            function: {
              name: 'gdrive_read_file',
              description: 'Google Drive のファイルの中身をテキストで読む。Google ドキュメントはテキストに、スプレッドシートはCSVに自動変換される。fileId には gdrive_search_files / gdrive_list_files の結果から、id をそのままコピーして渡すこと。長いIDを正確に写す自信が無い場合は、代わりに一覧の【通し番号（1, 2, 3...）】か【ファイル名】を渡してもよい（自動で解決される）。PDF・画像・Excel などのバイナリは読めないので、その場合は gdrive_import_to_server を使う。',
              parameters: {
                type: 'object',
                properties: {
                  fileId: { type: 'string', description: 'ファイルID、または直前の一覧の通し番号("2"など)、またはファイル名' },
                },
                required: ['fileId'],
              },
            },
          });
          tools.push({
            type: 'function',
            function: {
              name: 'gdrive_import_to_server',
              description: 'Google Drive のファイルをサーバーの uploads フォルダにダウンロードして取り込む。PDF・画像・Excel等そのままでは読めないファイルや、Pythonで処理したいデータに使う。取り込み後は read_file やPythonコードから参照できる。',
              parameters: {
                type: 'object',
                properties: {
                  fileId: { type: 'string', description: 'ファイルID、または直前の一覧の通し番号("2"など)、またはファイル名' },
                  savePath: { type: 'string', description: '任意: uploads配下の保存先相対パス（省略時はDrive上の名前）' },
                },
                required: ['fileId'],
              },
            },
          });

          if (gdriveCanWrite) {
            tools.push({
              type: 'function',
              function: {
                name: 'gdrive_write_file',
                description: 'Google Drive にテキストファイルを作成または更新する。ユーザーが「ドライブに保存して」「Google Driveに書き出して」等を依頼した時のみ使う。fileId を指定すると更新、無ければ folderId の中に name で新規作成。',
                parameters: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', description: 'ファイル名（新規作成時は必須。拡張子を付けるとMIMEが決まる）' },
                    content: { type: 'string', description: 'ファイルの内容（文字列）' },
                    folderId: { type: 'string', description: '任意: 作成先フォルダIDまたはフォルダ名/パス' },
                    fileId: { type: 'string', description: '任意: 更新する既存ファイルのID' },
                    overwrite: { type: 'boolean', description: '任意: 同名ファイルがあれば上書きする' },
                  },
                  required: ['content'],
                },
              },
            });
            tools.push({
              type: 'function',
              function: {
                name: 'gdrive_upload_from_server',
                description: 'サーバーの uploads フォルダにあるファイルを Google Drive にアップロードする。バイナリも可。「このファイルをドライブに上げて」等で使う。',
                parameters: {
                  type: 'object',
                  properties: {
                    path: { type: 'string', description: 'uploads配下の相対パス（例: "report.csv"）' },
                    name: { type: 'string', description: '任意: Drive上でのファイル名' },
                    folderId: { type: 'string', description: '任意: アップロード先フォルダIDまたはフォルダ名/パス' },
                  },
                  required: ['path'],
                },
              },
            });
            tools.push({
              type: 'function',
              function: {
                name: 'gdrive_create_folder',
                description: 'Google Drive にフォルダを作成する。',
                parameters: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', description: 'フォルダ名' },
                    folderId: { type: 'string', description: '任意: 親フォルダIDまたはフォルダ名/パス' },
                  },
                  required: ['name'],
                },
              },
            });
          }

          if (gdriveCanDelete) {
            tools.push({
              type: 'function',
              function: {
                name: 'gdrive_delete_file',
                description: 'Google Drive のファイルをゴミ箱に移動する。ユーザーが明確に削除を依頼した時だけ使うこと。推測で削除しないこと。',
                parameters: {
                  type: 'object',
                  properties: {
                    fileId: { type: 'string', description: 'ファイルID（推奨）またはファイル名' },
                  },
                  required: ['fileId'],
                },
              },
            });
          }
        }

        // ─── Git ツール ───
        // 定義はサーバー (system/git/git_repo.js) が設定に応じて組み立てる
        // (読み取り専用なら参照系だけ、allowWrite で書き込み・コミット、allowPush で push が増える)。
        // 実行もサーバーの /git/tool に任せるので、外部APIのツール対応モードと動きが揃う
        let gitCanWrite = false, gitCanPush = false;
        if (gitActive) {
          try {
            const res = await fetch('/git/tool-defs');
            if (res.ok) {
              const defs = (await res.json()).tools || [];
              tools.push(...defs);
              gitCanWrite = defs.some(d => d.function?.name === 'git_commit');
              gitCanPush = defs.some(d => d.function?.name === 'git_push');
            }
          } catch (e) {
            console.warn('[git] ツール定義の取得に失敗:', e.message);
          }
        }

        // 物体検出/キーポイント検出ツール: 画像が添付されていて、かつ ML 機能が有効な時のみ提供
        // 「何が写ってる」「物体検出」「画像を分析」等の質問で LLM が呼ぶ
        if (hasImages && appConfig.ml?.enabled) {
          tools.push({
            type: 'function',
            function: {
              name: 'detect_objects',
              description: '添付された画像に対して物体検出を実行し、写っている物体とその位置・個数を取得する。「何が写っているか」「物体を検出」「画像を分析」のような質問で使う。' +
                'model を省略すると COCO 事前学習モデル (人・車・動物・家具・食べ物など80種類)。' +
                '画像学習タブで学習した独自クラスのカスタムモデルを使う場合は model にそのモデル名を渡す (ユーザーがモデル名を明示した時のみ。一覧は image_list_models で確認できる)。',
              parameters: {
                type: 'object',
                properties: {
                  threshold: { type: 'number', description: '信頼度しきい値 (0〜1、デフォルト0.5)。低くすると多く検出、高くすると確実なものだけ' },
                  model: { type: 'string', description: '学習済みカスタム検出モデル名 (省略時はCOCO汎用モデル)。ユーザーが明示した時のみ指定し、推測で名前を作らない' }
                }
              }
            }
          });
          tools.push({
            type: 'function',
            function: {
              name: 'detect_keypoints',
              description: '添付された画像に対してキーポイント検出を実行し、対象ごとの各点の座標を取得する。「姿勢を検出」「キーポイントを検出」「関節位置を調べて」のような質問で使う。' +
                'model を省略すると COCO 人体17点モデル。画像学習タブで学習したカスタムキーポイントモデルを使う場合は model にそのモデル名を渡す (一覧は image_list_models で確認できる)。',
              parameters: {
                type: 'object',
                properties: {
                  threshold: { type: 'number', description: '信頼度しきい値 (0〜1、デフォルト0.5)' },
                  model: { type: 'string', description: '学習済みカスタムキーポイントモデル名 (省略時はCOCO人体17点)。ユーザーが明示した時のみ指定し、推測で名前を作らない' }
                }
              }
            }
          });
        }
        // 画像学習モデル一覧ツール: 画像添付時、または画像学習系のキーワードを発話した時に提供
        // (「どんな画像モデルがある?」に画像なしでも答えられるように)
        const imageModelKeywords = ['画像学習', '画像モデル', '検出モデル', 'キーポイントモデル', 'カスタムモデル', '物体検出', 'キーポイント'];
        const wantsImageModels = imageModelKeywords.some(k => text.includes(k));
        if (appConfig.ml?.enabled && (hasImages || wantsImageModels)) {
          tools.push({
            type: 'function',
            function: {
              name: 'image_list_models',
              description: '【発動条件: ユーザーが「どんな画像モデルがある?」「検出モデル一覧」「カスタムモデルで検出したい」のように画像学習モデルについて聞いた時のみ】' +
                '画像学習タブで学習した独自モデルの一覧を取得する (物体検出モデルのクラス名、キーポイントモデルの点名を含む)。' +
                '検出の実行は detect_objects / detect_keypoints (要・画像添付)。\n' +
                '❌ 呼ばないケース: 画像と無関係な質問、MLデータテーブルの話 (それは ml_list_datasets / ml_list_models)。',
              parameters: { type: 'object', properties: {} }
            }
          });
        }

        // サーバーファイル系ツール: 明示的なサーバー操作キーワードがある時のみ提供
        // （単純なコード作成依頼などで誤呼び出しを防ぐため）
        const serverFileKeywords = [
          'サーバーファイル', 'サーバーに', 'サーバー側', 'サーバー上',
          'uploadsフォルダ', 'uploadsに', 'uploads/',
          'ファイルとして保存', 'ファイルに保存', 'ファイルに書き込',
          'として保存して', 'に保存して', 'に書き出して',
          'ファイル一覧', 'ファイルリスト',
          'list_files', 'read_file', 'write_file',
        ];
        const lowerTextForFile = text.toLowerCase();
        const wantsServerFileOps = serverFileKeywords.some(k => lowerTextForFile.includes(k.toLowerCase()));
        // write_file 専用の意図検出（より強いキーワード）
        const writeIntentKeywords = [
          'サーバーに保存', 'ファイルに保存', 'ファイルとして保存',
          'として保存して', 'に書き込んで', 'に書き出して', 'ファイルに書き',
          'save as', 'save to', 'write to file',
        ];
        const wantsFileWrite = writeIntentKeywords.some(k => lowerTextForFile.includes(k.toLowerCase()));

        if (appConfig.fileAccess !== false && wantsServerFileOps) {
          tools.push({
            type: 'function',
            function: {
              name: 'list_files',
              description: 'サーバーのuploadsフォルダに保存されているファイル一覧を取得する。',
              parameters: { type: 'object', properties: {} }
            }
          });
          tools.push({
            type: 'function',
            function: {
              name: 'read_file',
              description: 'uploadsフォルダ内のファイルを読み込む。引数 path は必ず "path" という名前で、uploadsフォルダからの相対パス（例: "data.json", "scripts/hello.py"）を指定する。',
              parameters: {
                type: 'object',
                properties: {
                  path: { type: 'string', description: 'uploadsフォルダからの相対パス' }
                },
                required: ['path']
              }
            }
          });
          // write_file は明確な保存依頼がある時のみ
          if (wantsFileWrite) {
            tools.push({
              type: 'function',
              function: {
                name: 'write_file',
                description: 'uploadsフォルダ内のファイルに書き込む（新規作成または上書き）。引数は必ず "path"（相対パス）と "content"（ファイル内容の文字列）の2つ。10MBまで。',
                parameters: {
                  type: 'object',
                  properties: {
                    path: { type: 'string', description: 'uploadsフォルダからの相対パス（例: "hello.py"）' },
                    content: { type: 'string', description: 'ファイルに書き込む内容（文字列）' }
                  },
                  required: ['path', 'content']
                }
              }
            });
          }
        }

        // 画像生成ツール: imageGen が有効ならツール提供
        // 「絵を描いて」「画像生成」「イラスト」等を検出して自動使用
        if (appConfig.imageGen) {
          tools.push({
            type: 'function',
            function: {
              name: 'generate_image',
              description: '画像（イラスト、写真、絵）をAIで生成する。ユーザーが「描いて」「画像にして」「絵を作って」「イラストを生成」等を依頼した場合に使用する。プロンプトは英語が高品質。',
              parameters: {
                type: 'object',
                properties: {
                  prompt: {
                    type: 'string',
                    description: '画像の内容を表す詳細なプロンプト。英語推奨。例: "a cute orange cat sitting on a windowsill, soft sunlight, photorealistic, high quality"'
                  },
                  negative_prompt: {
                    type: 'string',
                    description: '画像に含めたくない要素。例: "blurry, low quality, distorted, extra limbs"'
                  },
                  width: { type: 'number', description: '画像の幅 (px, デフォルト 1024、64-2048)' },
                  height: { type: 'number', description: '画像の高さ (px, デフォルト 1024、64-2048)' },
                  steps: { type: 'number', description: '生成ステップ数 (デフォルト 20、多いほど高品質だが遅い)' },
                  count: { type: 'number', description: '生成枚数 (デフォルト 1、最大 4)' },
                },
                required: ['prompt']
              }
            }
          });
        }

        // 3Dモデル生成ツール: model3dGen が有効ならツール提供
        // 「3Dモデルにして」「立体化して」「フィギュアを作って」等を検出して使用
        if (appConfig.model3dGen) {
          tools.push({
            type: 'function',
            function: {
              name: 'generate_3d_model',
              description: '3Dモデル (GLBファイル) をローカルAIで生成する。ユーザーが「3Dモデルにして」「3Dで作って」「立体化して」「フィギュアを作って」「GLBを作って」等を依頼した場合に使用する。'
                + 'テキストから作る場合は prompt に作る物の英語の説明を入れる。'
                + '画像から作る場合は image に "attached" (ユーザーが添付した画像) か、サーバーの画像パス ("/uploads/sd_xxx.png" など。generate_image で作った画像も使える) を入れる。'
                + '生成には数分かかる。',
              parameters: {
                type: 'object',
                properties: {
                  prompt: {
                    type: 'string',
                    description: '作る物の説明。英語推奨。1つの物体を具体的に。例: "a cute ceramic owl figurine, smooth glossy surface"',
                  },
                  image: {
                    type: 'string',
                    description: '画像から作る時だけ指定: "attached" (添付画像) または "/uploads/..." の画像パス。テキストから作る時は省略',
                  },
                  texture: {
                    type: 'boolean',
                    description: '色 (テクスチャ) を付けるか。既定 true。形だけで良い・速さ優先なら false',
                  },
                },
                required: [],
              }
            }
          });
        }

        // 音声合成ツール: ttsGen が有効ならツール提供
        // 「音声にして」「しゃべって」「読み上げて」「〇〇の声で作って」等を検出して使用
        if (appConfig.ttsGen) {
          const voicePresets = Array.isArray(appConfig.ttsVoices) ? appConfig.ttsVoices : [];
          const voiceHint = voicePresets.length > 0
            ? ` 登録済みの声: ${voicePresets.map(v => `"${v.name}"${v.desc ? `(${v.desc})` : ''}`).join('、')}。`
            : '';
          tools.push({
            type: 'function',
            function: {
              name: 'generate_speech',
              description: 'テキストを音声(WAV)に合成する。ユーザーが「音声にして」「しゃべって」「読み上げて」「声で作って」「ボイスを生成」等を依頼した場合に使用する。日本語のテキストをそのまま渡せる。' + voiceHint,
              parameters: {
                type: 'object',
                properties: {
                  text: {
                    type: 'string',
                    description: '読み上げる(音声化する)テキスト。例: "こんにちは"'
                  },
                  voice: {
                    type: 'string',
                    description: '声の指定。登録済みの声の名前か、または声の特徴をテキストで記述する。例: "30代男性、落ち着いた低めの声"、"明るい女性の声"。省略可。'
                  },
                  speed: { type: 'number', description: '話す速さ (0.25〜4.0、デフォルト 1.0)' },
                },
                required: ['text']
              }
            }
          });
        }

        // ML データテーブルツール: mlEnabled が有効ならツール提供（読み取り専用）
        // 重要: これらのツールは、ユーザーが【明示的にテーブル名・モデル名・または
        // 「データテーブル」「ML」「機械学習」というメタ的なキーワード】を発話した時のみ呼ぶ。
        // 雑談、一般質問、コード生成、Web検索系では絶対に呼ばないこと。
        if (appConfig.ml?.enabled) {
          tools.push({
            type: 'function',
            function: {
              name: 'ml_list_datasets',
              description: '【発動条件: ユーザーが「データテーブル」「ml の一覧」「どんなテーブルがあるか」等のメタ的な質問をした時のみ】機械学習用データテーブル(DuckDB)の一覧を取得する。\n\n❌ 呼ばないケース: ユーザーが具体的なテーブル名を既に指定している (その場合は ml_describe_dataset を直接呼ぶ)、ML と無関係な雑談、コード生成、Web検索が必要な質問。\n✅ 呼ぶケース: 「どんなデータがある?」「テーブル一覧見せて」「MLで何が登録されてる?」のような探索的な質問のみ。',
              parameters: { type: 'object', properties: {} }
            }
          });
          tools.push({
            type: 'function',
            function: {
              name: 'ml_describe_dataset',
              description: '【発動条件: ユーザーが具体的なテーブル名を明示した時のみ】指定されたテーブルのスキーマ(カラム名・型)を取得する。\n\n❌ 呼ばないケース: ユーザーがテーブル名を一切言ってない、雑談、一般質問、テーブル名が曖昧 (「データを見せて」だけ等)。曖昧な場合はユーザーに「どのテーブル?」と聞き返すこと。\n✅ 呼ぶケース: 「data テーブルのカラム教えて」「sales_test の構造は?」のように、テーブル名が明確な質問。',
              parameters: {
                type: 'object',
                properties: {
                  table: { type: 'string', description: 'ユーザーが明示したテーブル名 (英数字とアンダースコアのみ)。推測で勝手にテーブル名を作らないこと。' }
                },
                required: ['table']
              }
            }
          });
          tools.push({
            type: 'function',
            function: {
              name: 'ml_query_dataset',
              description: '【発動条件: ユーザーが具体的なテーブル名 + データに対する分析/集計/閲覧の意図を明示した時のみ】SQLを実行する (SELECT/WITH のみ、書き込み・スキーマ変更禁止)。LIMIT が無ければ自動で1000行制限。\n\n❌ 呼ばないケース: テーブル名が分からない (まずユーザーに聞く)、雑談、一般質問、テーブル名を勝手に推測してSQL組み立て。\n✅ 呼ぶケース: 「data テーブルの東京の売上合計は?」「sales_test の月別集計を出して」のように、テーブル名が明確で集計/分析意図がある質問。必要なら先に ml_describe_dataset でスキーマ確認。DuckDB方言が使える(window関数、CTE、集約等)。',
              parameters: {
                type: 'object',
                properties: {
                  sql: {
                    type: 'string',
                    description: '実行するSQL文 (SELECTまたはWITHで始まる、書き込み禁止)。例: "SELECT region, SUM(sales) FROM data GROUP BY region"'
                  },
                  limit: { type: 'number', description: '結果の最大行数 (デフォルト 1000、最大 10000)' }
                },
                required: ['sql']
              }
            }
          });
          tools.push({
            type: 'function',
            function: {
              name: 'ml_list_models',
              description: '【発動条件: ユーザーが「どんなモデルがある?」「学習済みモデル一覧」のような探索的な質問をした時のみ】学習済みMLモデルの一覧と性能指標を取得する。\n\n❌ 呼ばないケース: ユーザーが具体的なモデル名を既に指定している (その場合は ml_predict を直接呼ぶ)、雑談、ML と無関係な質問。\n✅ 呼ぶケース: 「使えるモデル教えて」「予測モデル一覧」のようなメタ的な質問。',
              parameters: { type: 'object', properties: {} }
            }
          });
          tools.push({
            type: 'function',
            function: {
              name: 'ml_predict',
              description:
                '【発動条件: ユーザーが具体的なモデル名 + 予測に必要な情報を明示した時のみ】学習済みモデルで予測を実行する。\n\n' +
                '❌ 呼ばないケース: モデル名が不明、必要情報が不足、モデル名を勝手に推測。\n' +
                '✅ 呼ぶケース: 「sales_yosoku で東京・ProductA・5個・2027-04-15 を予測」のように、モデル名と入力値が明確。\n\n' +
                '⚠️ 重要な使い方ルール:\n' +
                '1. features には【元の特徴量名のみ】を使う (例: "date", "region", "product", "quantity")。\n' +
                '   ml_list_models で返ってくる features フィールドが「使うべき列名」です。\n' +
                '2. 日時列は元の日付文字列で渡す: ✅ "date": "2027-04-15"\n' +
                '   ❌ "date_year": 2027, "date_month": 4, "date_day": 15 ← これは絶対にやらない\n' +
                '   日時列は内部で自動的に year/month/day/dayofweek/dayofyear/is_weekend に分解されます。\n' +
                '3. カテゴリ列は学習時の値 (例: "Tokyo")、数値列は数値で渡す。\n' +
                '4. 不明な点があれば、まず ml_list_models で predictHint を確認すること (exampleInput が見られる)。\n\n' +
                '正しい呼び出し例:\n' +
                '  ml_predict("sales_yosoku", {"date": "2027-04-15", "region": "Tokyo", "product": "ProductA", "quantity": 5})\n\n' +
                '間違った呼び出し例 (絶対にしない):\n' +
                '  ❌ ml_predict("sales_yosoku", {"date_year": 2027, "date_month": 4, ...}) ← 派生列を直接渡してる\n' +
                '  ❌ ml_predict("sales_yosoku", {"quantity": 5}) ← 必要な特徴量が欠けている',
              parameters: {
                type: 'object',
                properties: {
                  modelName: { type: 'string', description: 'ユーザーが明示したモデル名。推測で勝手にモデル名を作らないこと。' },
                  features: {
                    description: '特徴量。単一予測なら {col1: val1, ...} 形式の辞書、複数件なら辞書の配列。モデルの features に記載された「元の」列名のみ使う。日時列は元の日付文字列で渡す (例: "2027-04-15")。'
                  }
                },
                required: ['modelName', 'features']
              }
            }
          });
          // ─── 書き込み系: 生成したCSVの登録 (ハーネスの権限モードで readOnly=false として扱われる) ───
          tools.push({
            type: 'function',
            function: {
              name: 'ml_import_csv',
              description:
                '【発動条件: ユーザーが「このCSVをデータテーブルに登録して」「MLに取り込んで」のように、CSVデータの登録・取り込みを明示的に指示した時のみ】' +
                '会話中のCSVを機械学習用データテーブル (DuckDB) に取り込む。\n\n' +
                '⚠️ ルール:\n' +
                '1. 【最重要】会話に既に ```csv / ```tsv コードブロックがあるなら csvContent は**省略する** (自動で会話の直近のCSVブロックが使われる)。' +
                'CSV全文を引数に書き写すとトークン上限で呼び出しが壊れて失敗するため、絶対に再掲しない。\n' +
                '2. tableName は英数字とアンダースコア (先頭は英字)。ユーザーが指定しなければ内容がわかる新しい名前を付ける。\n' +
                '3. mode は基本 "append" (追記)。既存テーブルの全置き換えは、ユーザーが明示的に「上書き」「置き換え」と言った時だけ "replace"。\n' +
                '4. まだ会話にCSVが無い場合: 数行程度の小さなデータなら csvContent に直接書いてよい。大きなデータは、先に ```csv コードブロックとして提示してから (次のターンで) このツールを呼ぶ。\n' +
                '❌ 呼ばないケース: ユーザーが登録を指示していない。',
              parameters: {
                type: 'object',
                properties: {
                  tableName: { type: 'string', description: '登録先テーブル名 (英数字と_、先頭は英字、64文字以内)' },
                  csvContent: { type: 'string', description: '省略推奨。省略すると会話の直近の ```csv / ```tsv コードブロックを自動で取り込む。指定は会話にCSVが無く数行の小さなデータを直接渡す時だけ (1行目はヘッダー)' },
                  mode: { type: 'string', enum: ['append', 'replace'], description: 'append=追記 (既定・安全) / replace=同名テーブルを置き換え (ユーザーが明示した時のみ)' },
                  description: { type: 'string', description: 'テーブルの説明 (任意)' },
                },
                required: ['tableName']
              }
            }
          });
          tools.push({
            type: 'function',
            function: {
              name: 'tuning_import_samples',
              description:
                '【発動条件: ユーザーが「このCSVをファインチューニング(教師データ)に登録して」のように明示的に指示した時のみ】' +
                'instruction,response (任意で system) 列を持つCSVを、ファインチューニングの教師データとして追加登録する。追加のみで既存データは消えない。\n\n' +
                '⚠️ ルール:\n' +
                '1. 【最重要】会話に既に ```csv / ```tsv コードブロックがあるなら csvContent は**省略する** (自動で会話の直近のCSVブロックが使われる)。' +
                'CSV全文を引数に書き写すとトークン上限で呼び出しが壊れて失敗するため、絶対に再掲しない。通常は引数なし {} で呼ぶだけでよい。\n' +
                '2. CSVの1行目はヘッダーで、instruction と response 列が必須。列名が違うデータは、まず ```csv コードブロックでその2列の形に整形して提示してから、このツールを引数なしで呼ぶ。\n' +
                '❌ 呼ばないケース: ユーザーが登録を指示していない。',
              parameters: {
                type: 'object',
                properties: {
                  csvContent: { type: 'string', description: '省略推奨。省略すると会話の直近の ```csv / ```tsv コードブロックを自動で登録する。指定は会話にCSVが無く数行の小さなデータを直接渡す時だけ (ヘッダーに instruction,response 必須)' },
                },
                required: []
              }
            }
          });
        }

        // ─── ML系ツールのプリフィルタ ───
        // ユーザー発話に「具体的なテーブル名/モデル名」or「MLメタキーワード」が無い場合は
        // ML系ツールを tools 配列から除外して、LLM が物理的に呼べないようにする。
        // (description の指示だけだと LLM が独断で呼んでしまうことがあるため)
        if (appConfig.ml?.enabled) {
          // 直近のユーザー発話を結合 (今回入力 + 直前数ターンの履歴) して判定
          const recentUserText = [
            text,
            ...history.slice(-4).filter(m => m.role === 'user').map(m =>
              typeof m.content === 'string' ? m.content : ''
            )
          ].join(' ').toLowerCase();

          // MLメタキーワード (これらを発話していたら ML 系ツール全部 OK)
          const mlMetaKeywords = [
            'ml', '機械学習', 'データテーブル', 'データ テーブル',
            'duckdb', '予測モデル', '学習済みモデル',
            'どんなテーブル', 'どんなモデル', 'テーブル一覧', 'モデル一覧',
            'スキーマ', 'カラム', 'sql', 'select',
            // 予測関連のキーワード
            '予測して', '推論して', '予測する', '推論する', '予測でき',
            'predict', 'forecast',
            // CSV登録関連のキーワード (ml_import_csv / tuning_import_samples 用)
            'csv', 'tsv', '登録して', '取り込んで', 'インポート',
            'ファインチューニング', '教師データ', '学習データ',
          ];
          const hasMetaKeyword = mlMetaKeywords.some(k => recentUserText.includes(k));

          // 既存のテーブル名/モデル名がユーザー発話に含まれているか確認 (非同期で取得)
          let hasSpecificName = false;
          if (!hasMetaKeyword) {
            try {
              // テーブル一覧とモデル一覧を取得して、名前がユーザー発話に含まれるかチェック
              const [tablesRes, modelsRes] = await Promise.all([
                fetch('/ml/datasets').catch(() => null),
                fetch('/ml/models').catch(() => null),
              ]);
              const knownNames = [];
              if (tablesRes?.ok) {
                const d = await tablesRes.json();
                (d.tables || []).forEach(t => knownNames.push(t.name.toLowerCase()));
              }
              if (modelsRes?.ok) {
                const d = await modelsRes.json();
                (d.models || []).forEach(m => knownNames.push(m.name.toLowerCase()));
              }
              // 各名前についてユーザー発話に含まれるかチェック (単語境界も意識)
              hasSpecificName = knownNames.some(name => {
                if (!name) return false;
                // 短すぎる名前 (3文字以下) は偶然マッチを避けるため単語境界チェック
                if (name.length <= 3) {
                  const re = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
                  return re.test(recentUserText);
                }
                return recentUserText.includes(name);
              });
            } catch (e) {
              console.log('[ML プリフィルタ] テーブル/モデル名取得失敗、ツール除外を見送り:', e.message);
              // 取得失敗時は安全側 = ML ツールを残す
              hasSpecificName = true;
            }
          }

          if (!hasMetaKeyword && !hasSpecificName) {
            // ML 系ツールを tools 配列から除外
            const mlToolNames = new Set([
              'ml_list_datasets', 'ml_describe_dataset', 'ml_query_dataset',
              'ml_list_models', 'ml_predict',
              'ml_import_csv', 'tuning_import_samples',
            ]);
            const before = tools.length;
            for (let i = tools.length - 1; i >= 0; i--) {
              if (mlToolNames.has(tools[i]?.function?.name)) {
                tools.splice(i, 1);
              }
            }
            const removed = before - tools.length;
            if (removed > 0) {
              console.log(`[ML プリフィルタ] テーブル名/モデル名/MLキーワードがユーザー発話に無いため、ML系ツール ${removed}個を除外`);
            }
          } else {
            console.log(`[ML プリフィルタ] ML系ツール有効 (hasMetaKeyword=${hasMetaKeyword}, hasSpecificName=${hasSpecificName})`);
          }
        }

        // ─── エージェントハーネス: 権限設定で実行できないツールは LLM に見せない ───
        // permissionMode / allowedTools / disallowedTools (config.json の harness) による
        // 事前フィルタ。default モードの「確認して実行」対象はブラウザで confirm できる
        // ため残す。実行段階の再チェックは各 tool_call 直前のゲートで行う
        if (window.HarnessClient) {
          const removedByHarness = window.HarnessClient.filterToolDefsInPlace(appConfig.harness, tools);
          if (removedByHarness.length > 0) {
            console.log(`[ハーネス] 権限設定 (${(appConfig.harness || {}).permissionMode || 'bypassPermissions'}) によりツール除外: ${removedByHarness.join(', ')}`);
          }
        }

        let agentSystem = systemPrompt;
        if (documents.length > 0 && sp.documents) {
          const docListText = documents.map(d => d.name).join(', ');
          agentSystem += '\n\n' + fillTemplate(sp.documents, { docList: docListText });
        }
        if (webSearchActive && sp.webSearch) {
          agentSystem += '\n\n' + sp.webSearch;
        }
        if (appConfig.fileAccess !== false && sp.fileAccess) {
          agentSystem += '\n\n' + sp.fileAccess;
        }
        if (gdriveActive && sp.googleDrive) {
          agentSystem += '\n\n' + sp.googleDrive;
        }
        if (gitActive && sp.git) {
          agentSystem += '\n\n' + sp.git;
        }
        // 永続RAGが使える時だけ、引用の忠実性に関する指示を足す
        // (原文の数式・記号を一般形に書き換えるのを抑え、出典ページを添えさせる)
        if (persistentRagActive && sp.rag) {
          agentSystem += '\n\n' + sp.rag;
        }
        if (sp.python) {
          agentSystem += '\n\n' + sp.python;
        }
        // 数式の書き方 (KaTeX で描画できる LaTeX にさせる)。meta の直前 = 末尾寄りに
        // 置くのは、直近の指示ほど強く効くため
        if (sp.math) {
          agentSystem += '\n\n' + sp.math;
        }
        if (sp.meta) {
          agentSystem += '\n\n' + sp.meta;
        }
        // ユーザー設定の役割（システムプロンプト先頭に置き、汎用ルールより優先させる）
        agentSystem = applyRolePrompt(agentSystem, chatRole);

        let apiMessages = [{ role: 'system', content: agentSystem }, ...history];
        let allContexts = [];
        // 実行済みツール呼び出し (fnName + 引数) の記録。同じ呼び出しの繰り返しを防ぐ
        const executedToolCalls = new Set();
        let searchQueries = [];
        // 永続RAGの出典レジストリ。ターン内で S1, S2, … の通し番号を維持する。
        // モデルには ASCII の短いキーだけを書かせ、実際のファイル名は
        // 画面側がこのデータから描く。日本語の資料名を転写させると
        // 「テラメカニックス」が毎回違う形に崩れるため (Qwen3.6 で確認)。
        const ragSourceRegistry = [];   // [{ key, filename, label, page, pageRange }]
        const ragSourceKey = (r) => {
          const pg = r.pageRange ? `${r.pageRange[0]}-${r.pageRange[1]}`
            : (r.page != null ? String(r.page) : '');
          const found = ragSourceRegistry.find(s => s.filename === r.filename && s.pageText === pg);
          if (found) return found;
          const entry = {
            key: `S${ragSourceRegistry.length + 1}`,
            filename: r.filename,
            label: shortSourceLabel(r.filename),
            pageText: pg,
            // 出典をクリックした時に見せる「実際に渡された本文」。
            // 履歴JSONが肥大しないよう上限を設ける
            text: String(r.text || '').slice(0, 4000),
            // OCR由来の資料なら同名のPDFが uploads にある (foo.md → foo.pdf)。
            // PDFの物理ページ番号は <!-- page=N --> と一致するので #page= で直接開ける
            pdf: /\.md$/i.test(r.filename) ? r.filename.replace(/\.md$/i, '.pdf') : null,
            pdfPage: r.pageRange ? r.pageRange[0] : (r.page != null ? r.page : null),
          };
          ragSourceRegistry.push(entry);
          return entry;
        };

        // 永続RAG検索の実体。ツール呼び出しからも、出典を問われた時の強制検索からも
        // ここを通す。結果の整形と出典レジストリの更新を二重に持ちたくないため。
        const searchPersistentRag = async (query) => {
          searchQueries.push({ query: `永続RAG検索: ${query}`, resultCount: null, type: 'rag' });
          setMessages(prev => {
            const copy = [...prev];
            copy[copy.length - 1] = {
              ...copy[copy.length - 1],
              agentStatus: `📚 永続RAG検索「${query}」中...`,
              searchQueries: [...searchQueries],
            };
            return copy;
          });

          let ragResults = [];
          let ragError = null;
          try {
            const res = await fetch('/rag/search', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              // topK は config.ragTopK を尊重する (以前は 5 固定で設定が効いていなかった)。
              // neighbors は省略してサーバー側の config.ragNeighborChunks に委ねる。
              // category はプルダウンの選択に従う ('all' は全資料 = パラメータ省略、
              // '' は未分類のみ、それ以外はそのカテゴリのみを検索する)
              body: JSON.stringify({
                query,
                topK: appConfig.ragTopK || 10,
                ...(persistentRagCategory !== 'all' && persistentRagCategory !== 'off'
                  ? { category: persistentRagCategory } : {}),
              }),
            });
            if (res.ok) {
              const data = await res.json();
              ragResults = data.results || [];
            } else {
              const data = await res.json().catch(() => ({}));
              ragError = data.error || `HTTP ${res.status}`;
            }
          } catch (e) {
            ragError = e.message;
          }
          searchQueries[searchQueries.length - 1].resultCount = ragResults.length;

          let ragResultText;
          if (ragError) {
            ragResultText = `永続RAG検索エラー: ${ragError}`;
          } else if (ragResults.length === 0) {
            ragResultText = 'サーバー登録ドキュメントから関連する情報は見つかりませんでした。'
              + '\n見つからなかったのだから、資料名・ページ・著者名を書いてはいけません。'
              + '「登録資料には該当する記述が見つかりませんでした」とだけ答えてください。';
          } else {
            // 出典は ASCII の短いキー (S1, S2, …) で書かせる。
            // 日本語の資料名を転写させると「テラメカニックス」が
            // 「テラメカニンクス」「テラメカロニク ス」等に毎回崩れるため
            // (Qwen3.6 で確認)。実際のファイル名とページは画面側が
            // ragSources から描くので、モデルを経由しない。
            const citations = [];
            ragResultText = ragResults.map((r) => {
              const s = ragSourceKey(r);
              citations.push(`【${s.key}】`);
              return `── 資料 ${s.key} ──\n`
                + `出典キー: ${s.key}   (${s.label}${s.pageText ? ' p.' + s.pageText : ''})`
                + `${Array.isArray(r.lineRange) ? `   行 ${r.lineRange[0]}〜${r.lineRange[1]}` : ''}   類似度: ${r.score.toFixed(3)}\n`
                + `${r.text}\n`
                + `── ここまでが ${s.key} の内容 ──`;
            }).join('\n\n');
            ragResultText += '\n\n════\n'
              + '上記を回答に使うときは、各記述の末尾に出典キーを書いてください。\n'
              + '使用できる出典キー: ' + citations.join(' / ') + '\n'
              + '【S1】のように、キーだけを【】で囲んで書いてください。'
              + '資料名やページ番号を自分で書き足さないでください（画面側が対応表を表示します）。\n'
              + '角括弧と丸括弧を並べたリンク記法（[...](...)）で書いてはいけません。\n'
              + 'ここに無いキーを書いてはいけません。章や節の番号を推測で書くことも禁止です。\n'
              + '上に載っていない人名・著者名・文献名・ファイル名を書いてはいけません。'
              + '聞かれても「取得した範囲には出てきません」と答えてください。\n'
              // Web検索と併用したターンで「Sキーの無いWeb結果はどう書けばいいのか」の
              // 解釈に迷い、検討を延々と書き続ける思考ループに入った実例への対策。
              // 規則の適用範囲を明示し、迷った時の打ち切りも指示する
              + '※この出典キーの規則が適用されるのは、この検索結果から引用する内容だけです。'
              + 'Web検索結果や自分の知識から書く部分には出典キーを付けません'
              + '（Web検索の内容は「Web検索によると」のように出所を言葉で添えるだけでよい）。'
              + 'どちらの扱いか迷っても、検討を書き連ねずそのまま書き分けてください。';
            if (window.DocReader) {
              ragResultText += '\n'
                + '※ 各資料は断片です。前後の原文が必要なら read_document の name に出典キー (例: S1) を、'
                + 'start_line / end_line に上の「行 a〜b」付近を指定して読めます。';
            }
          }

          setMessages(prev => {
            const copy = [...prev];
            copy[copy.length - 1] = {
              ...copy[copy.length - 1],
              agentStatus: null,
              searchQueries: [...searchQueries],
              // 「このターンで実際に検索したか」を残す。検索していないのに
              // 出典めいた書きぶりをしていたら画面側で警告するため
              ragSearched: true,
              // 出典の対応表をメッセージに持たせる。表示はモデルの出力ではなく
              // このデータから描くので、資料名が書き崩されることがない
              ...(ragSourceRegistry.length > 0 ? { ragSources: ragSourceRegistry.map(s => ({ ...s })) } : {}),
            };
            return copy;
          });
          return ragResultText;
        };

        // read_document の実体。チャット添付ドキュメントはブラウザにある全文から、
        // サーバー登録資料は /rag/read で、行番号付きの原文を切り出して tool 結果の文字列にする
        const readDocumentForTool = async (args) => {
          const DR = window.DocReader;
          const rawName = String(args.name || args.filename || args.path || args.file || args.document || '').trim();
          const startLine = args.start_line ?? args.startLine ?? args.start;
          const endLine = args.end_line ?? args.endLine ?? args.end;
          // 0 / 未設定なら、いま使っているモデルのコンテキスト長から決める (doc_reader.js autoMaxChars)
          const cfgMax = parseInt(appConfig.readDocumentMaxChars);
          const maxChars = cfgMax > 0 ? cfgMax : DR.autoMaxChars(numCtx);
          if (!rawName) {
            return 'read_document エラー: name (ドキュメント名) を指定してください。読めるドキュメント: '
              + [...documents.map(d => d.name), ...(persistentRagActive ? persistentRagDocNames : [])].join(', ');
          }
          // 出典キー (S1 等) は登録資料のファイル名に開く
          const keyHit = /^S\d+$/i.test(rawName)
            ? ragSourceRegistry.find(e => e.key.toUpperCase() === rawName.toUpperCase()) : null;
          const name = keyHit ? keyHit.filename : rawName;
          const rangeText = (startLine || endLine) ? ` ${startLine || 1}〜${endLine || ''}行` : '';
          searchQueries.push({ query: `原文読み込み: ${name}${rangeText}`, resultCount: null, type: 'doc' });
          setMessages(prev => {
            const copy = [...prev];
            copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: `📖 「${name}」の原文を読み込み中...`, searchQueries: [...searchQueries] };
            return copy;
          });

          let resultText;
          let lines = 0;
          const di = keyHit ? -1 : DR.resolveName(documents.map(d => d.name), name);
          if (di >= 0) {
            const doc = documents[di];
            // 旧形式で text を持たない添付はチャンクから全文を復元する
            const full = typeof doc.text === 'string' ? doc.text : DR.joinChunks(doc.chunks || [], 100);
            const r = DR.readLines(full, { startLine, endLine, maxChars });
            if (r.ok) lines = r.endLine - r.startLine + 1;
            resultText = DR.formatForLlm(doc.name, r);
          } else if (persistentRagActive) {
            try {
              const res = await fetch('/rag/read', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  name, startLine, endLine, maxChars,
                  ...(persistentRagCategory !== 'all' && persistentRagCategory !== 'off'
                    ? { category: persistentRagCategory } : {}),
                }),
              });
              const r = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
              if (r.ok) lines = r.endLine - r.startLine + 1;
              const label = r.filename || name;
              resultText = DR.formatForLlm(label, r.ok ? r : { ok: false, error: r.error || `HTTP ${res.status}` });
              if (r.ok && documents.length > 0) {
                // 添付と登録資料の両方がある時は、どちらを読んだか分かるようにする
                resultText = `(サーバー登録資料「${label}」を読みました)\n` + resultText;
              }
            } catch (e) {
              resultText = `read_document エラー (${name}): ${e.message}`;
            }
          } else {
            resultText = `read_document エラー: 「${name}」に一致するドキュメントがありません。`
              + `読めるドキュメント: ${documents.map(d => d.name).join(', ')}`;
          }

          searchQueries[searchQueries.length - 1].resultCount = lines;
          setMessages(prev => {
            const copy = [...prev];
            copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: null, searchQueries: [...searchQueries] };
            return copy;
          });
          return resultText;
        };

        // ツールが実際に生成したメディアの本物URL。
        // LLMが [[gen_audio:...]]/[[gen_image:...]] のファイル名を改変して出力する
        // ことがあるため、最終応答でこの実URLでマーカーを確定させる。
        const generatedAudios = [];   // { url, text }
        const generatedImages = [];   // { url, prompt }
        const generatedModels = [];   // { url, prompt, thumb }

        // アシスタントメッセージを先に追加
        setMessages(prev => [...prev, { role: 'assistant', content: '', thinking: '', contexts: null, agentStatus: 'ツール判断中...', searchQueries: [] }]);

        // ─── 入力内容からツール判断時のnum_ctx/num_predictを動的決定 ───
        const agentCtx = appConfig.agentContext || {};
        const fileWriteKeywords = agentCtx.largeGenKeywords || [
          // 日本語
          '書き込', '書き出', '保存', '作成して', 'ファイル作', 'サーバーファイルに',
          // 拡張子
          '.py', '.js', '.ts', '.html', '.css',
          '.xml', '.json', '.yaml', '.yml', '.md', '.txt', '.csv', '.sh', '.cpp', '.c ', '.h ',
          // 英語
          'write ', 'save ', 'create file', 'generate ', 'write_file', 'write to',
        ];
        // llama.cppではctxはサーバー起動時固定なので、predictのみ動的調整
        const smallPredict = agentCtx.smallPredict ?? 512;
        const largePredict = agentCtx.largePredict ?? 8192;
        const judgeHistoryCount = agentCtx.judgeHistoryCount ?? 3; // ツール判断時の履歴件数

        const lowerText = text.toLowerCase();
        const needsLargeGen = fileWriteKeywords.some(k => lowerText.includes(k.toLowerCase()));

        // ツール判断用の簡潔なシステムプロンプト（config駆動、{toolList}を動的構築）
        const docList = documents.length > 0 ? documents.map(d => d.name).join(', ') : '';
        const toolListLines = [];
        if (documents.length > 0) {
          toolListLines.push(`- search_documents: チャット添付済みドキュメント (${docList}) から検索 ★「資料」「ドキュメント」「添付」関連の質問では最優先`);
        }
        if (persistentRagActive) {
          const persistentSummary = summarizePersistentRagDocs(5);
          // 「社内文書・マニュアル・FAQ」とだけ書くと、専門書が登録されていても
          // 判断モデルが対象外と見なして web_search に流れる。資料名を前に出す
          toolListLines.push(
            `- search_persistent_documents: サーバーに登録済みの資料 (${persistentSummary}) から検索。` +
            `★これらの資料で扱っていそうな話題なら、web_search より先に必ずこれを使う。` +
            `専門書・技術資料・社内文書・マニュアル等が登録されている`
          );
        }
        if (window.DocReader && (documents.length > 0 || persistentRagActive)) {
          toolListLines.push(
            '- read_document: 上記ドキュメントの原文を行番号付きで読む。' +
            '★ソースコードの修正・関数やファイル全体の説明など、検索の断片では足りない時に使う（小さいファイルは name だけで全体が読める）'
          );
        }
        if (webSearchActive) {
          toolListLines.push('- web_search: インターネット検索（最新情報が必要な場合）');
        }
        if (gdriveActive) {
          const gdWrite = gdriveCanWrite ? '／gdrive_write_file・gdrive_upload_from_server・gdrive_create_folder: Drive への書き込み' : '';
          const gdDelete = gdriveCanDelete ? '／gdrive_delete_file: Drive のファイルをゴミ箱へ' : '';
          toolListLines.push(
            '- gdrive_search_files / gdrive_list_files / gdrive_read_file / gdrive_import_to_server: Google Drive の検索・一覧・読み込み・サーバー取り込み ' +
            '★「ドライブ」「Google Drive」「グーグルドライブ」「クラウドのファイル」等の言及があれば最優先。' +
            'まず検索か一覧でIDを特定してから読むこと' + gdWrite + gdDelete
          );
        }
        if (gitActive) {
          const repoNames = (gitStatus?.repos || []).map(r => r.name).slice(0, 10).join(', ');
          toolListLines.push(
            `- git_list_repos / git_status / git_pull / git_list_files / git_read_file / git_search / git_log / git_show_commit / git_diff / git_list_branches / git_import_to_server: ` +
            `Git リポジトリ (${repoNames}) の取得・閲覧・検索・履歴 ` +
            '★「リポジトリ」「GitHub」「Gitea」「git」「コミット」「ブランチ」「ソースコード」等の言及があれば使う。パスが分からなければ一覧か検索で特定してから読むこと' +
            (gitCanWrite ? '／git_write_file・git_export_from_server・git_delete_file・git_checkout・git_commit: 作業コピーの変更とコミット' : '') +
            (gitCanPush ? '／git_push: リモートへ反映 (ユーザーが明示した時だけ)' : '')
          );
        }
        if (hasImages && appConfig.ml?.enabled) {
          toolListLines.push('- detect_objects: 添付画像の物体検出（「何が写ってる」「物体を検出」「画像を分析」等で使う。カスタムモデル名の明示があれば model 引数で指定）');
          toolListLines.push('- detect_keypoints: 添付画像のキーポイント検出（「姿勢を検出」「キーポイント」「関節位置」等で使う。カスタムモデル名の明示があれば model 引数で指定）');
        }
        if (appConfig.ml?.enabled && (hasImages || wantsImageModels)) {
          toolListLines.push('- image_list_models: 画像学習の学習済みカスタムモデル一覧（「どんな画像モデルがある」「検出モデル一覧」等で使う）');
        }
        if (appConfig.model3dGen) {
          toolListLines.push('- generate_3d_model: 3Dモデル(GLB)を生成（「3Dモデルにして」「立体化して」「3Dで作って」「フィギュアにして」等で使う。'
            + (hasImages ? '添付画像を3D化する時は image に "attached"' : 'テキストから作る時は prompt に英語の説明') + '）');
        }
        if (appConfig.ttsGen) {
          toolListLines.push('- generate_speech: テキストを音声(WAV)に合成（「音声にして」「しゃべって」「読み上げて」「〇〇の声で作って」等で使う。声の特徴はテキストで指定可）');
        }
        if (appConfig.fileAccess !== false && wantsServerFileOps) {
          if (wantsFileWrite) {
            toolListLines.push('- list_files/read_file/write_file: サーバーuploadsフォルダの操作');
          } else {
            toolListLines.push('- list_files/read_file: サーバーuploadsフォルダの参照');
          }
        }
        if (appConfig.ml?.enabled) {
          // ML系ツールは「ユーザーがテーブル名/モデル名/メタキーワードを明示した時のみ」発動
          toolListLines.push(
            '- ml_*: 機械学習データテーブル/モデル系。【発動条件: ユーザーが「具体的なテーブル名」「具体的なモデル名」または「データテーブル」「ML」「機械学習」等のメタキーワードを発話した時のみ】呼ぶ。' +
            '雑談・一般質問・コード生成では絶対に呼ばない。' +
            'テーブル名/モデル名が不明なら、推測で勝手に名前を作らず、ユーザーに「どのテーブル/モデル?」と聞き返すこと。'
          );
        }
        const judgeSystem = fillTemplate(sp.judge || '', { toolList: toolListLines.join('\n') });

        // 判断用のapiMessages（短縮版）— 直近の履歴だけ使う。
        // 判断に要るのは「今何を聞かれているか」だけなので、過去の長文回答は頭だけ残す。
        // 上限を上げた今、直前の回答が1万トークン超のこともあり、そのまま送ると
        // 判断のたびにプロンプト処理でその分待たされる（最新の質問は切らない）
        const judgeHistoryChars = agentCtx.judgeHistoryChars ?? 800;
        // 最新の質問も無制限にはしない。インライン添付ファイル入りだと数万文字になり、
        // 判断のプロンプト処理だけで待たされる。質問文は添付ファイルより前に置かれる
        // ので、末尾 (=ファイル本文の後半) を切っても「何を聞かれているか」は失われない
        const judgeLastChars = agentCtx.judgeLastMessageChars ?? 4000;
        const judgeHistoryRaw = history.slice(-judgeHistoryCount);
        const judgeHistory = judgeHistoryRaw.map((m, i) => {
          const isLast = i === judgeHistoryRaw.length - 1;
          if (typeof m.content !== 'string') return m;
          const cap = isLast ? judgeLastChars : judgeHistoryChars;
          if (cap <= 0 || m.content.length <= cap) return m;
          return { ...m, content: m.content.slice(0, cap) + '\n…(以下省略)' };
        });
        // 初回ツール判断用プロンプト
        let judgeMessages = [{ role: 'system', content: judgeSystem }, ...judgeHistory];

        const judgeNumPredict = needsLargeGen ? largePredict : smallPredict;
        // 実際に送る値を出す。以前はここに表示された値と送信値が食い違っており
        // (max_tokens が上書きされていた)、遅さの原因に気づけなかった
        const judgeHistChars = judgeHistory.reduce((s, m) => s + (typeof m.content === 'string' ? m.content.length : 0), 0);
        console.log(`[ツール判断] max_tokens=${judgeNumPredict}, history=${judgeHistory.length}件/${judgeHistChars}文字 (needsLargeGen=${needsLargeGen})`);

        // ─── 判断モデルを待たずに永続RAGを引く場合 ───
        //
        // (a) 出典を問い直された時
        //     ツール結果は次のターンの履歴に残らない。にもかかわらず判断モデルは
        //     「さっき答えたばかり」と見て検索を省くので、モデルの手元には
        //     資料が無いまま出典だけを聞かれる状態になり、人名・文献名・
        //     ファイル名を作文してしまう（実際に「中村」や存在しない .md が出た）。
        //
        // (b) ragAlwaysSearch が true の時
        //     資料を読むための道具として使うなら、毎回引いた方が確実。
        //     判断モデル (30B級) は専門書の質問に web_search を選んだり、
        //     存在しないテーブルへの SQL を書いたりする。信用しない選択肢を残す。
        const ragUsable = persistentRagActive;
        const isSourceQuestion = ragUsable && SOURCE_QUESTION_RE.test(text);
        const alwaysSearchRag = ragUsable && appConfig.ragAlwaysSearch === true;
        if (isSourceQuestion || alwaysSearchRag) {
          let forcedQuery = text.slice(0, 400);
          if (isSourceQuestion) {
            // 「ソースは?」だけでは検索語として弱い。直前の質問を軸に据える
            const prevUser = [...messages].reverse()
              .find(m => m.role === 'user' && typeof m.content === 'string' && m.content);
            forcedQuery = [prevUser?.content, text].filter(Boolean).join(' ').slice(0, 400);
          }
          console.log(`[永続RAGを強制検索] ${isSourceQuestion ? '出典要求を検出' : 'ragAlwaysSearch'}: "${forcedQuery}"`);
          const forcedArgs = JSON.stringify({ query: forcedQuery });
          const forcedCall = {
            id: 'call_forced_rag',
            type: 'function',
            function: { name: 'search_persistent_documents', arguments: forcedArgs },
          };
          const forcedText = await searchPersistentRag(forcedQuery);
          apiMessages.push({ role: 'assistant', content: '', tool_calls: [forcedCall] });
          apiMessages.push({ role: 'tool', tool_call_id: forcedCall.id, content: forcedText });
          // 同じ引数での再検索は無駄なので実行済みにしておく
          executedToolCalls.add(`search_persistent_documents:${forcedArgs}`);
        }

        // ─── 高速ツールルーティング (System-1 の即決) ───
        //
        // 毎ターン判断LLMに聞くと、それだけで数秒〜数十秒かかる。Claude Code 等の
        // エージェントも「毎回モデルに聞く」のではなく、明白な分岐はハーネス側の
        // 規則で即決している。ここでも同じ方針を取る:
        //   1. どのツールのキーワードにも当たらない質問 → 判断LLMをスキップして直接応答
        //      (雑談・コード作成・知識質問がすべてここに落ち、体感が大きく変わる)
        //   2. 1つのツールだけが明白 → 判断LLMを省いて即実行し、追加判断も挟まず最終応答へ
        //   3. 強制RAG検索が既に走った → 検索結果は手元にあるので判断は不要
        // 判定が粗くて外れても、従来の判断LLMに落ちるか無駄な検索が1回入るだけで、
        // 回答は壊れない。曖昧なケース (複数ヒット等) は従来どおり判断LLMへ。
        // agentContext.fastToolRouting = false で従来動作に戻せる。
        const fastRouting = agentCtx.fastToolRouting !== false;
        let skipToolJudge = false;   // 判断LLMもツールも省略して最終応答へ直行
        let fastDirectCall = null;   // { name, args }: 判断LLMを省いてこのツールを即実行
        if (fastRouting) {
          // どのツール群に「らしさ」があるか (無効なツールは常に false)
          const toolHints = {
            web: webSearchActive && !!text && (FAST_WEB_HINT_RE.test(text) || FAST_WEB_CMD_RE.test(text)),
            doc: documents.length > 0 && !!text && (FAST_DOC_HINT_RE.test(text)
              // 添付したファイル名 (拡張子抜き) を本文中で呼んでいる場合も資料の話
              || documents.some(d => text.includes(d.name.replace(/\.[^.]+$/, '')))),
            gdrive: gdriveActive && !!text && FAST_GDRIVE_HINT_RE.test(text),
            git: gitActive && !!text && FAST_GIT_HINT_RE.test(text),
            tts: !!appConfig.ttsGen && !!text && FAST_TTS_HINT_RE.test(text),
            imageGen: !!appConfig.imageGen && !!text && FAST_IMGGEN_HINT_RE.test(text),
            model3d: !!appConfig.model3dGen && !!text && FAST_MODEL3D_HINT_RE.test(text),
            // 画像添付時は detect_objects の可能性があるので判断LLMに回す (安全側)
            detect: hasImages && !!appConfig.ml?.enabled,
            serverFile: appConfig.fileAccess !== false && wantsServerFileOps,
            // MLツールはプリフィルタ通過後も tools に残っている = キーワード該当あり
            ml: tools.some(t => /^(ml|rl)_/.test(t?.function?.name || '')),
          };
          const hintKeys = Object.keys(toolHints).filter(k => toolHints[k]);
          const forcedRagDone = isSourceQuestion || alwaysSearchRag;

          if (forcedRagDone && hintKeys.length === 0) {
            // 強制検索済み。追加で使いたそうなツールも無いので、結果を持って直接回答へ
            skipToolJudge = true;
            console.log('[高速ルート] 永続RAGは強制検索済み・他ツールの示唆なし → 判断LLMを省略して最終応答へ');
          } else if (hintKeys.length === 0 && !persistentRagActive && documents.length === 0) {
            // どのツールも示唆されていない。ただし資料 (永続RAG・添付ドキュメント) が
            // ある時は、専門的な質問ほど一般語で来てキーワード判定が効かないため、
            // 従来どおり判断LLMに回す (検索漏れの方がスキップの節約より高くつく)
            skipToolJudge = true;
            console.log('[高速ルート] ツール示唆キーワードなし → 判断LLMを省略して直接応答');
          } else if (hintKeys.length === 1 && !persistentRagActive && !forcedRagDone) {
            // 1ツールだけが明白なら、引数もヒューリスティクスで決めて即実行する。
            // クエリの言い換えは検索エンジン/embedding側が吸収するので生文で十分。
            // 長文はクエリとして筋が悪いので、その時は判断LLMに任せる
            if (hintKeys[0] === 'web' && text.length <= 100 && documents.length === 0) {
              // 添付ドキュメントがある時は「最新の仕様書は？」のように
              // web と資料の両方に読める質問があるので即決しない
              fastDirectCall = { name: 'web_search', args: { query: text } };
            } else if (hintKeys[0] === 'doc' && text.length <= 200) {
              fastDirectCall = { name: 'search_documents', args: { query: text } };
            }
            // gdrive/git/画像生成/音声合成/サーバーファイル/ML は引数の組み立てに
            // 判断が要る (ID特定・プロンプト英訳・パス指定) ので即決しない
            if (fastDirectCall) {
              console.log(`[高速ルート] ${fastDirectCall.name} が明白 → 判断LLMを省略して即実行`);
            }
          }
        }

        // ─── ツール実行ループ ───
        // Gemma系モデルはマルチターンのツール呼び出しが不安定（テキスト形式の<|tool_call|>を出力することがある）
        // → 1ターンのみに制限。Qwen系等は3ターンまで
        const isGemmaModel = /gemma/i.test(chatModel);
        // ターン数の目安: 「探す → 読む → 答える」で最低2ターン必要。
        // ID を間違えて読み直すと3ターン目に入り、以前の上限(3)では回答に
        // たどり着く前に打ち切られていた (「Let me try reading with the exact
        // original ID...」と言ったまま止まる)。余裕を見て4にする。
        // Gemma はマルチターンのツール呼び出しでテキスト形式の tool_call を
        // 出すことがあるため以前は1にしていたが、1では「探して読む」が
        // 物理的にできない。テキスト形式は下のフォールバックで拾えるので2にする。
        const toolTurnsCfg = parseInt(agentCtx.maxToolTurns);
        const BASE_TOOL_TURNS = isGemmaModel ? 2 : (toolTurnsCfg > 0 ? toolTurnsCfg : 4);
        // read_document で原文を読み進めている間は上限を広げる。
        // 大きいファイル同士の比較やコード修正では「探す → 読む → 続きを読む → 別ファイルを読む」
        // と周回が要り、4周では読み終わる前に打ち切られていた (最終応答で読みたかった
        // 「main.c 2670 2753 …」をそのまま本文に書いて止まった実例)。
        // 代わりにコンテキストの使用量で止める (下の toolCtxLimitTok)
        const readTurnsCfg = parseInt(agentCtx.readDocumentToolTurns);
        const READ_DOC_TOOL_TURNS = Math.max(BASE_TOOL_TURNS, readTurnsCfg > 0 ? readTurnsCfg : 12);
        let maxToolTurns = BASE_TOOL_TURNS;
        // ツール結果でコンテキストがこの量 (見積もりトークン) を超えたら追加のツール実行をやめ、
        // 最終応答のぶんを残す。見積もりは内訳表示と同じ 2字≒1トークン (安全側の概算)
        const toolCtxRatio = Number(agentCtx.toolContextRatio) > 0 && Number(agentCtx.toolContextRatio) < 1
          ? Number(agentCtx.toolContextRatio) : 0.7;
        const toolCtxLimitTok = Math.floor(numCtx * toolCtxRatio);
        const estApiTokens = () => {
          const bd = estimatePromptBreakdown(apiMessages);
          return bd.system + bd.messages + bd.tools;
        };
        // 調査を途中で打ち切った理由 ('turns' | 'context' | null)。最終応答への指示に使う
        let toolStopReason = null;
        let toolTurn = 0;
        let lastAssistantMsg = null;

        while (!skipToolJudge && toolTurn < maxToolTurns) {
          if (toolTurn > 0 && estApiTokens() > toolCtxLimitTok) {
            console.log(`[ツール実行] コンテキスト使用量 約${estApiTokens()}トークン > 上限 ${toolCtxLimitTok} → 追加のツール実行をやめて最終応答へ`);
            toolStopReason = 'context';
            break;
          }
          toolTurn++;
          // 2周目以降は、最新のapiMessagesを使う（ツール結果を含んだ会話）
          const turnMessages = toolTurn === 1 ? judgeMessages : [{ role: 'system', content: judgeSystem }, ...apiMessages.slice(1)];

          // 2周目以降のステータス更新
          if (toolTurn > 1) {
            setMessages(prev => {
              const copy = [...prev];
              copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: `🔄 追加ツール判断中 (${toolTurn}/${maxToolTurns})...`, searchQueries: [...searchQueries] };
              return copy;
            });
          }

          // ツール呼び出し判断（非ストリーミング、thinkingオフで高速化）
          // Qwen3/Qwen3.6 系の thinking モードは tool_calls 判断時に時間を浪費するため明示的に無効化
          //
          // ただし chat_template_kwargs.enable_thinking は【モデルによっては効かない】。
          // Qwen3.8 では思考が止まらず、判断の思考だけで max_tokens を使い切って
          // tool_calls を出す前に打ち切られ、「ツール無し」として静かに素通りしていた。
          // 打ち切り (finish_reason='length') を検出し、予算を増やして一度だけ引き直す。
          let toolRes;
          let toolData;
          let choice;
          // 引き直し用の予算。既に上限で回している時 (needsLargeGen) は引き直さない
          const judgeRetryPredict = agentCtx.judgeRetryPredict
            ?? Math.max(largePredict, smallPredict * 4);
          let judgeBudget = judgeNumPredict;

          // 高速ルートで即実行が決まっている場合、初回の判断LLM呼び出しを省き、
          // 判断結果 (choice) をこちらで組み立てて既存の実行コードへ流す
          const fastDirectTurn = toolTurn === 1 && !!fastDirectCall;
          if (fastDirectTurn) {
            choice = {
              message: {
                content: '',
                tool_calls: [{
                  id: 'call_fast_route',
                  type: 'function',
                  function: { name: fastDirectCall.name, arguments: JSON.stringify(fastDirectCall.args) },
                }],
              },
            };
          }
          for (let budgetAttempt = 0; !fastDirectTurn; budgetAttempt++) {
            let retryCount = 0;
            const MAX_RETRIES = 3;
            while (retryCount <= MAX_RETRIES) {
              toolRes = await fetch('/v1/chat/completions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  model: chatModel,
                  messages: turnMessages,
                  tools,
                  stream: false,
                  ...llamaCommonOptions,
                  // ── llamaCommonOptions より後ろに置くこと ──
                  // 先に書くと llamaCommonOptions.max_tokens (= largePredict) に
                  // 上書きされ、smallPredict が一切効かない。実際そうなっており、
                  // 判断が上限いっぱいまで思考して延々と待たされていた
                  max_tokens: judgeBudget,
                  chat_template_kwargs: { enable_thinking: false },
                  // 判断は「どのツールを呼ぶか」の分類。ばらつきは害にしかならず、
                  // 温度が高いほど余計な前置きを書いてから答えるので遅くなる
                  temperature: agentCtx.judgeTemperature ?? 0.1,
                }),
                signal: controller.signal,
              });
              // 503 = モデル起動中、500/502/504 = サーバー側一時エラー の場合はリトライ
              const isRetryable = toolRes.status === 503 || toolRes.status === 500 || toolRes.status === 502 || toolRes.status === 504;
              if (isRetryable && retryCount < MAX_RETRIES) {
                const errData = await toolRes.json().catch(() => ({}));
                console.log(`[ツール判断 ${toolRes.status}] ${errData.error || ''} - 5秒後にリトライ (${retryCount + 1}/${MAX_RETRIES})`);
                await new Promise(r => setTimeout(r, 5000));
                retryCount++;
                continue;
              }
              break;
            }

            if (!toolRes.ok) {
              // エラー詳細をできるだけ取得してメッセージに含める
              let errBody = '';
              try {
                const errData = await toolRes.json();
                errBody = errData.error?.message || errData.error || JSON.stringify(errData).slice(0, 200);
              } catch {
                try { errBody = (await toolRes.text()).slice(0, 200); } catch {}
              }
              errBody = String(errBody).slice(0, 300);
              // LLM がツール引数に長文 (CSV等) を書き出して max_tokens で途中で切れると、
              // llama-server 側のツール呼び出しJSONパースがここで 500 になる。
              // 登録系ツールはCSVを自動参照するので、再掲なしの短い指示で復旧できる旨を補足
              const argParseBroken = /parse tool call arguments/i.test(errBody);
              throw new Error(`API Error ${toolRes.status}${errBody ? ': ' + errBody : ''}${argParseBroken
                ? '\n\n💡 ツール引数に長いデータ (CSV等) を書き出して途中で切れた可能性があります。会話に出ているCSVは自動参照されるので、内容を再掲させず「さっきのCSVを登録して」のように短く指示し直してください。'
                : ''}`);
            }
            toolData = await toolRes.json();
            // OpenAI互換: { choices: [{ message: { role, content, tool_calls } }] }
            choice = toolData.choices?.[0];

            // 打ち切られた上にツール呼び出しが無い = 判断が完了していない。
            // 黙って「ツール不要」と解釈すると、検索すべき質問が素通りする
            const truncated = choice?.finish_reason === 'length';
            const noToolCall = !(choice?.message?.tool_calls?.length);
            if (!truncated || !noToolCall) break;

            if (budgetAttempt === 0 && judgeRetryPredict > judgeBudget) {
              console.warn(`[ツール判断] max_tokens=${judgeBudget} で打ち切られ tool_calls が出ていません。`
                + `${judgeRetryPredict} に増やして引き直します`);
              judgeBudget = judgeRetryPredict;
              continue;
            }
            // 増やしても駄目 = 思考が止まっていない可能性が高い。原因を名指しで残す
            console.warn(`[ツール判断] max_tokens=${judgeBudget} でも打ち切られました。`
              + `enable_thinking が効いていない可能性があります `
              + `(llama-server に --reasoning-budget 0 を渡すか、agentContext.judgeRetryPredict を上げてください)`);
            break;
          }
          // OllamaのassistantMsg形式に正規化（既存のロジックを再利用するため）
          const assistantMsg = {
            role: 'assistant',
            content: choice?.message?.content || '',
            tool_calls: choice?.message?.tool_calls || null,
          };
          lastAssistantMsg = assistantMsg;

          // LLMがテキストで「search_documents(query='...')」と書いてしまった場合、
          // 実際のtool_callに変換するフォールバック
          if ((!assistantMsg?.tool_calls || assistantMsg.tool_calls.length === 0) && assistantMsg?.content) {
            // パターン1: Gemma独自トークン形式（非対称対応）
            // <|tool_call|>, <|tool_call>, <tool_call|>, <tool_call> 全て対応
            // 例: <|tool_call|>call:web_search{query:<|"|>今日のニュース<|"|>}<tool_call|>
            const gemmaCallMatch = assistantMsg.content.match(/<\|?tool_call\|?>\s*call:\s*(\w+)\s*\{([\s\S]*?)\}\s*<\/?\|?tool_call\|?>/i);
            if (gemmaCallMatch) {
              const fname = gemmaCallMatch[1];
              const argsBody = gemmaCallMatch[2];
              const args = {};
              // key:<|"|>value<|"|> の囲みも非対称対応
              const argRe = /(\w+)\s*:\s*<\|?"?\|?>\s*([\s\S]*?)\s*<\|?"?\|?>/g;
              let m;
              while ((m = argRe.exec(argsBody)) !== null) {
                args[m[1]] = m[2];
              }
              // フォールバック: シンプルな key: value 形式
              if (Object.keys(args).length === 0) {
                const simpleMatch = argsBody.match(/(\w+)\s*:\s*"?([^",}]+)"?/);
                if (simpleMatch) args[simpleMatch[1]] = simpleMatch[2].trim();
              }
              if (Object.keys(args).length > 0 || fname === 'list_files') {
                console.log(`[Gemmaトークン検出] ${fname}(${JSON.stringify(args)}) を実ツール呼び出しに変換`);
                assistantMsg.tool_calls = [{
                  id: 'call_' + Date.now(),
                  type: 'function',
                  function: { name: fname, arguments: JSON.stringify(args) }
                }];
                assistantMsg.content = '';
              }
            }
          }
          // パターン2: Python関数呼び出し形式 funcname(query='...')
          if ((!assistantMsg?.tool_calls || assistantMsg.tool_calls.length === 0) && assistantMsg?.content) {
            const textCallMatch = assistantMsg.content.match(/(search_documents|search_persistent_documents|read_document|web_search|read_file|list_files|write_file|gdrive_search_files|gdrive_list_files|gdrive_read_file|gdrive_import_to_server)\s*\(\s*([^)]*)\)/);
            if (textCallMatch) {
              const fname = textCallMatch[1];
              const argsStr = textCallMatch[2];
              // OpenAI互換のtool_call形式
              const fakeCall = {
                id: 'call_' + Date.now(),
                type: 'function',
                function: { name: fname, arguments: '{}' }
              };
              const args = {};
              const queryMatch = argsStr.match(/query\s*=\s*['"]([^'"]+)['"]/);
              const pathMatch = argsStr.match(/(?:path|filename|file)\s*=\s*['"]([^'"]+)['"]/);
              const fileIdMatch = argsStr.match(/(?:fileId|file_id|id)\s*=\s*['"]([^'"]+)['"]/);
              const folderIdMatch = argsStr.match(/(?:folderId|folder_id|folder)\s*=\s*['"]([^'"]+)['"]/);
              if (queryMatch) args.query = queryMatch[1];
              if (pathMatch) args.path = pathMatch[1];
              if (fileIdMatch) args.fileId = fileIdMatch[1];
              if (folderIdMatch) args.folderId = folderIdMatch[1];
              if (fname === 'read_document') {
                const nameMatch = argsStr.match(/name\s*=\s*['"]([^'"]+)['"]/) || argsStr.match(/^\s*['"]([^'"]+)['"]/);
                const startMatch = argsStr.match(/start_line\s*=\s*(\d+)/);
                const endMatch = argsStr.match(/end_line\s*=\s*(\d+)/);
                if (nameMatch) args.name = nameMatch[1];
                if (startMatch) args.start_line = parseInt(startMatch[1], 10);
                if (endMatch) args.end_line = parseInt(endMatch[1], 10);
              }
              // 引数名なしの位置引数 gdrive_read_file('abc123') 形式も拾う
              if (fname.startsWith('gdrive_') && Object.keys(args).length === 0) {
                const bare = argsStr.match(/^\s*['"]([^'"]+)['"]\s*$/);
                if (bare) {
                  if (fname === 'gdrive_search_files' || fname === 'gdrive_list_files') args.query = bare[1];
                  else args.fileId = bare[1];
                }
              }
              // queryもpathもないがlist_files系なら引数なし
              if (fname === 'list_files' || fname === 'gdrive_list_files' || Object.keys(args).length > 0) {
                console.log(`[ツールテキスト検出] ${fname} を実ツール呼び出しに変換`);
                fakeCall.function.arguments = JSON.stringify(args);
                assistantMsg.tool_calls = [fakeCall];
                // contentは上書きで空にする（テキスト応答を破棄）
                assistantMsg.content = '';
              }
            }
          }

          // パターン3: ML系のテキスト形式呼び出し検出
          // 例1: "sales_yosoku{"date_year": 2026, ...}" (Qwenで稀に発生)
          // 例2: "ml_predict(modelName='sales_yosoku', features={...})"
          // 例3: コードブロック内 ```json {"modelName": "...", "features": {...}} ```
          if (appConfig.ml?.enabled && (!assistantMsg?.tool_calls || assistantMsg.tool_calls.length === 0) && assistantMsg?.content) {
            const content = assistantMsg.content;
            let mlCall = null;

            // パターンA: <モデル名>{JSON} 形式
            // モデル名は単語境界 + {JSON} のパターン
            const directCallMatch = content.match(/(\b[a-zA-Z_][a-zA-Z0-9_]*\b)\s*(\{[\s\S]*?\})\s*$/m);
            if (directCallMatch) {
              const possibleModelName = directCallMatch[1];
              const jsonStr = directCallMatch[2];
              // ml_ で始まる関数名 or 既存のモデル名のいずれかなら採用
              const isMlTool = ['ml_predict', 'ml_query_dataset', 'ml_describe_dataset'].includes(possibleModelName);
              if (!isMlTool) {
                // モデル名チェック (cachedModels が無いので、JSON にfeatures があれば ml_predict と判断)
                try {
                  const argsObj = JSON.parse(jsonStr);
                  if (argsObj.date_year !== undefined || argsObj.date_month !== undefined ||
                      argsObj.region !== undefined || argsObj.product !== undefined ||
                      argsObj.quantity !== undefined || argsObj.features !== undefined) {
                    mlCall = { name: 'ml_predict', args: { modelName: possibleModelName, features: argsObj.features || argsObj } };
                  }
                } catch {}
              } else {
                try {
                  const argsObj = JSON.parse(jsonStr);
                  mlCall = { name: possibleModelName, args: argsObj };
                } catch {}
              }
            }

            // パターンB: ml_predict(...) 形式
            if (!mlCall) {
              const mlFuncMatch = content.match(/ml_(predict|query_dataset|describe_dataset|list_models|list_datasets)\s*\(\s*([^)]*?)\s*\)/);
              if (mlFuncMatch) {
                const fname = 'ml_' + mlFuncMatch[1];
                const argsStr = mlFuncMatch[2];
                try {
                  // JSON 形式の引数を試す
                  const argsObj = JSON.parse('{' + argsStr.replace(/'/g, '"') + '}');
                  mlCall = { name: fname, args: argsObj };
                } catch {
                  // key=value 形式: modelName='sales_yosoku', features={...}
                  const args = {};
                  const modelMatch = argsStr.match(/modelName\s*=\s*['"]([^'"]+)['"]/);
                  if (modelMatch) args.modelName = modelMatch[1];
                  const featuresMatch = argsStr.match(/features\s*=\s*(\{[\s\S]*\})/);
                  if (featuresMatch) {
                    try { args.features = JSON.parse(featuresMatch[1]); } catch {}
                  }
                  if (Object.keys(args).length > 0) {
                    mlCall = { name: fname, args };
                  }
                }
              }
            }

            // パターンC: JSON コードブロック内 (modelName と features を含む)
            if (!mlCall) {
              const jsonBlockMatch = content.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/);
              if (jsonBlockMatch) {
                try {
                  const obj = JSON.parse(jsonBlockMatch[1]);
                  if (obj.modelName && obj.features) {
                    mlCall = { name: 'ml_predict', args: obj };
                  }
                } catch {}
              }
            }

            if (mlCall) {
              // ⚠️ 派生列が含まれている場合は警告 (Pythonがエラーにするのでそのまま流す)
              if (mlCall.name === 'ml_predict' && mlCall.args.features) {
                const f = mlCall.args.features;
                const hasDerived = Object.keys(f).some(k =>
                  /^date_(year|month|day|dayofweek|dayofyear|is_weekend)$/i.test(k) ||
                  /^[a-zA-Z]+_(year|month|day|dayofweek|dayofyear|is_weekend)$/i.test(k)
                );
                if (hasDerived) {
                  console.warn('[ML テキスト形式検出] 派生列が含まれています、Python 側でエラー → 自動修正試行');
                  // 派生列から元の日付を復元する試み
                  const dateCols = new Set();
                  for (const k of Object.keys(f)) {
                    const m = k.match(/^([a-zA-Z]+)_(year|month|day|dayofweek|dayofyear|is_weekend)$/i);
                    if (m) dateCols.add(m[1]);
                  }
                  for (const dc of dateCols) {
                    const y = f[`${dc}_year`];
                    const mo = f[`${dc}_month`];
                    const d = f[`${dc}_day`];
                    if (y && mo && d) {
                      const dateStr = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
                      f[dc] = dateStr;
                      console.log(`[ML テキスト形式検出] 派生列 ${dc}_year/month/day から ${dc}="${dateStr}" を復元`);
                    }
                    // 派生列を削除
                    for (const suf of ['year', 'month', 'day', 'dayofweek', 'dayofyear', 'is_weekend']) {
                      delete f[`${dc}_${suf}`];
                    }
                  }
                }
              }

              const fakeCall = {
                id: 'call_' + Date.now(),
                type: 'function',
                function: {
                  name: mlCall.name,
                  arguments: JSON.stringify(mlCall.args),
                },
              };
              console.log(`[ML テキスト形式検出] ${mlCall.name}(${JSON.stringify(mlCall.args).slice(0, 200)}) を実ツール呼び出しに変換`);
              assistantMsg.tool_calls = [fakeCall];
              assistantMsg.content = '';
            }
          }

          // ツール呼び出しがなければループ終了
          if (!assistantMsg?.tool_calls || assistantMsg.tool_calls.length === 0) break;

          console.log(`[ツール実行 ${toolTurn}周目] ${assistantMsg.tool_calls.length}件のツール呼び出し`);
          apiMessages.push(assistantMsg);

          for (const tc of assistantMsg.tool_calls) {
            const fnName = tc.function?.name;
            // OpenAI互換: argumentsはJSON文字列で来る。Ollama互換コードのため両対応
            let fnArgs = tc.function?.arguments || {};
            if (typeof fnArgs === 'string') {
              try { fnArgs = JSON.parse(fnArgs); } catch { fnArgs = {}; }
            }

            // ─── エージェントハーネス: 実行直前ゲート (権限モード + PreToolUse フック) ───
            // 事前フィルタをすり抜けた呼び出し (ハルシネーション等) の再チェックと、
            // default モードの許可リスト外ツールの confirm 確認をここで行う。
            // 拒否時も tool_call_id との対応を壊さないよう、拒否理由を tool 結果として返す
            if (window.HarnessClient) {
              const gate = window.HarnessClient.gateToolCall(appConfig.harness, fnName, fnArgs);
              if (!gate.allow) {
                console.log(`[ハーネス] ツール拒否: ${fnName} — ${gate.reason}`);
                apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: gate.message });
                continue;
              }
              if (gate.args) fnArgs = gate.args;
            }

            // ─── 同一ツール呼び出しの重複実行を防ぐ ───
            // モデルが同じ引数で同じツールを繰り返し呼ぶことがある。特にファイル読み込みは
            // 結果が大きいため、2回3回と積むとコンテキストを食い潰し、最終応答が空になったり
            // 途中で止まったりする。既に実行済みなら結果を積まずにその旨だけ返す。
            const callKey = `${fnName}:${JSON.stringify(fnArgs)}`;
            if (executedToolCalls.has(callKey)) {
              console.log(`[ツール重複] ${fnName} は同じ引数で実行済み → スキップ`);
              apiMessages.push({
                role: 'tool', tool_call_id: tc.id,
                content: '同じ引数でのこの呼び出しは既に実行済みです。上の実行結果をそのまま使って回答してください。',
              });
              continue;
            }
            executedToolCalls.add(callKey);

            if (fnName === 'search_documents') {
              const query = fnArgs.query || text;
              searchQueries.push({ query: `ドキュメント検索: ${query}`, resultCount: null, type: 'doc' });

              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = {
                  ...copy[copy.length - 1],
                  agentStatus: `📄 ドキュメント検索「${query}」中...`,
                  searchQueries: [...searchQueries],
                };
                return copy;
              });

              const results = await retrieveContext(query);
              allContexts.push(...results);
              searchQueries[searchQueries.length - 1].resultCount = results.length;

              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = {
                  ...copy[copy.length - 1],
                  agentStatus: null,
                  searchQueries: [...searchQueries],
                };
                return copy;
              });

              const resultText = results.length > 0
                ? results.map((c, i) => `[資料${i + 1}: ${c.docName}${c.lineRange ? ` 行 ${c.lineRange[0]}〜${c.lineRange[1]}` : ''}]\n${c.chunk}`).join('\n\n')
                  + (window.DocReader
                    ? '\n\n(これらは数百文字の断片です。コードの修正・関数全体・ファイル全体の構造が必要なら、'
                      + 'read_document で上の「行 a〜b」の前後を原文で読んでください)'
                    : '')
                : '関連する資料が見つかりませんでした。';
              apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: resultText });

            } else if (fnName === 'search_persistent_documents') {
              // 永続RAG: サーバー側 ml/rag/ に登録済みのドキュメントから embedding 検索
              const ragResultText = await searchPersistentRag(fnArgs.query || text);
              apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: ragResultText });

            } else if (fnName === 'read_document') {
              // RAG ドキュメントの原文を行番号付きで読む (検索の断片では足りない時)
              const docText = window.DocReader
                ? await readDocumentForTool(fnArgs)
                : 'read_document は利用できません (doc_reader.js が読み込まれていません)';
              apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: docText });
              if (maxToolTurns < READ_DOC_TOOL_TURNS) {
                console.log(`[ツール実行] read_document を使用 → ツールの周回上限を ${maxToolTurns} → ${READ_DOC_TOOL_TURNS} に拡大`);
                maxToolTurns = READ_DOC_TOOL_TURNS;
              }

            } else if (fnName === 'detect_objects') {
              // 添付画像の物体検出 (Phase 1 の /ml/image/detect を再利用)。
              // model 指定があれば画像学習タブで学習したカスタムモデルで検出する
              const th = typeof fnArgs.threshold === 'number' ? fnArgs.threshold : 0.5;
              const customModel = typeof fnArgs.model === 'string' && fnArgs.model.trim() ? fnArgs.model.trim() : null;
              searchQueries.push({ query: customModel ? `画像の物体検出 (${customModel})` : '画像の物体検出', resultCount: null, type: 'image' });
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: customModel ? `🖼️ 「${customModel}」で物体検出中...` : '🖼️ 画像の物体検出中...', searchQueries: [...searchQueries] };
                return copy;
              });

              let detectText;
              try {
                if (!pendingImages || pendingImages.length === 0) {
                  detectText = '画像が添付されていません。物体検出には画像の添付が必要です。';
                } else {
                  // 最初の画像を検出対象にする
                  const img0 = pendingImages[0];
                  const dataUrl = img0.base64.startsWith('data:')
                    ? img0.base64
                    : `data:image/png;base64,${img0.base64}`;
                  const res = await fetch('/ml/image/detect', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ image: dataUrl, threshold: th, ...(customModel ? { customModel } : {}) }),
                  });
                  const data = await res.json();
                  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

                  if (data.count === 0) {
                    detectText = `物体は検出されませんでした (モデル: ${data.model}, しきい値 ${th})。画像サイズ: ${data.imageWidth}×${data.imageHeight}`;
                  } else {
                    // クラス別に集計
                    const summary = {};
                    data.detections.forEach(d => { summary[d.label] = (summary[d.label] || 0) + 1; });
                    const summaryText = Object.entries(summary)
                      .map(([cls, n]) => `${cls} × ${n}`).join('、');
                    // 詳細 (上位10件)
                    const detailText = data.detections.slice(0, 10).map((d, i) =>
                      `${i + 1}. ${d.label} (信頼度 ${(d.score * 100).toFixed(0)}%, 位置 [${Math.round(d.box.x1)},${Math.round(d.box.y1)}]-[${Math.round(d.box.x2)},${Math.round(d.box.y2)}])`
                    ).join('\n');
                    detectText = `検出結果 (${data.count}個, モデル: ${data.model}): ${summaryText}\n\n詳細:\n${detailText}\n\n画像サイズ: ${data.imageWidth}×${data.imageHeight}、使用デバイス: ${data.device}`;
                  }
                  searchQueries[searchQueries.length - 1].resultCount = data.count;
                }
              } catch (e) {
                detectText = `物体検出エラー: ${e.message}`
                  + (customModel ? `\n(カスタムモデル「${customModel}」が存在するかは image_list_models で確認できます)` : '');
              }

              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: null, searchQueries: [...searchQueries] };
                return copy;
              });
              apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: detectText });

            } else if (fnName === 'detect_keypoints') {
              // 添付画像のキーポイント検出 (/ml/image/keypoint/detect)。
              // model 指定があれば学習済みカスタムキーポイントモデルを使う
              const th = typeof fnArgs.threshold === 'number' ? fnArgs.threshold : 0.5;
              const customModel = typeof fnArgs.model === 'string' && fnArgs.model.trim() ? fnArgs.model.trim() : null;
              searchQueries.push({ query: customModel ? `キーポイント検出 (${customModel})` : 'キーポイント検出', resultCount: null, type: 'image' });
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: customModel ? `🖐️ 「${customModel}」でキーポイント検出中...` : '🖐️ キーポイント検出中...', searchQueries: [...searchQueries] };
                return copy;
              });

              let kpText;
              try {
                if (!pendingImages || pendingImages.length === 0) {
                  kpText = '画像が添付されていません。キーポイント検出には画像の添付が必要です。';
                } else {
                  const img0 = pendingImages[0];
                  const dataUrl = img0.base64.startsWith('data:')
                    ? img0.base64
                    : `data:image/png;base64,${img0.base64}`;
                  const res = await fetch('/ml/image/keypoint/detect', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ image: dataUrl, threshold: th, ...(customModel ? { customModel } : {}) }),
                  });
                  const data = await res.json();
                  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

                  const names = data.keypointNames || [];
                  if (!data.count) {
                    kpText = `キーポイントは検出されませんでした (モデル: ${data.model}, しきい値 ${th})。画像サイズ: ${data.imageWidth}×${data.imageHeight}`;
                  } else {
                    // 対象ごとに各点の座標を列挙 (LLM が位置関係を説明できる形)。上位5対象まで
                    const detailText = (data.detections || []).slice(0, 5).map((det, i) => {
                      const b = det.box || {};
                      const kps = (det.keypoints || []).map((kp, ki) => {
                        const nm = names[ki] || `kp${ki}`;
                        const z = typeof kp.z === 'number' ? `, z=${kp.z.toFixed(2)}` : '';
                        return `  - ${nm}: (${Math.round(kp.x)}, ${Math.round(kp.y)}${z})`;
                      }).join('\n');
                      return `対象${i + 1} (位置 [${Math.round(b.x1)},${Math.round(b.y1)}]-[${Math.round(b.x2)},${Math.round(b.y2)}]):\n${kps}`;
                    }).join('\n\n');
                    kpText = `キーポイント検出結果 (${data.count}対象, モデル: ${data.model}, 点: ${names.join(', ') || '不明'}):\n\n${detailText}\n\n画像サイズ: ${data.imageWidth}×${data.imageHeight}、使用デバイス: ${data.device}`;
                  }
                  searchQueries[searchQueries.length - 1].resultCount = data.count || 0;
                }
              } catch (e) {
                kpText = `キーポイント検出エラー: ${e.message}`
                  + (customModel ? `\n(カスタムモデル「${customModel}」が存在するかは image_list_models で確認できます)` : '');
              }

              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: null, searchQueries: [...searchQueries] };
                return copy;
              });
              apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: kpText });

            } else if (fnName === 'image_list_models') {
              // 画像学習タブで学習した独自モデルの一覧 (物体検出 + キーポイント)
              searchQueries.push({ query: '画像モデル一覧', resultCount: null, type: 'image' });
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: '🖼️ 画像学習モデル一覧を取得中...', searchQueries: [...searchQueries] };
                return copy;
              });

              let listText;
              try {
                const [detRes, kpRes] = await Promise.all([
                  fetch('/ml/image/custom-models', { signal: controller.signal }),
                  fetch('/ml/image/keypoint/custom-models', { signal: controller.signal }),
                ]);
                const detData = detRes.ok ? await detRes.json() : { models: [] };
                const kpData = kpRes.ok ? await kpRes.json() : { models: [] };
                const detModels = detData.models || [];
                const kpModels = kpData.models || [];
                const fmtDate = (t) => t ? new Date(t).toLocaleDateString('ja-JP') : '不明';
                const detLines = detModels.map(m =>
                  `- ${m.name} (物体検出): クラス [${(m.classes || []).join(', ')}]、学習日 ${fmtDate(m.trainedAt)}`);
                const kpLines = kpModels.map(m =>
                  `- ${m.name} (キーポイント${m.dim === '3d' ? '・3D' : ''}): 点 [${(m.keypoints || []).join(', ')}]、学習日 ${fmtDate(m.trainedAt)}`);
                if (detLines.length === 0 && kpLines.length === 0) {
                  listText = '学習済みの画像カスタムモデルはまだありません。汎用モデル (COCO: 物体80種類 / 人体キーポイント17点) は detect_objects / detect_keypoints で model 指定なしで使えます。'
                    + '\nカスタムモデルの学習は 🤖 機械学習ページの「🖼️ 画像学習」タブから行えます (データセット作成・アノテーション・学習はチャットからは非対応)。';
                } else {
                  listText = `学習済みの画像カスタムモデル (${detLines.length + kpLines.length}件):\n`
                    + [...detLines, ...kpLines].join('\n')
                    + '\n\n検出の実行: 画像を添付して detect_objects / detect_keypoints の model 引数にモデル名を指定。'
                    + 'model 指定なしなら汎用モデル (COCO) を使う。';
                }
                searchQueries[searchQueries.length - 1].resultCount = detModels.length + kpModels.length;
              } catch (e) {
                listText = `画像モデル一覧の取得エラー: ${e.message}`;
              }

              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: null, searchQueries: [...searchQueries] };
                return copy;
              });
              apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: listText });

            } else if (fnName === 'web_search') {
              const query = fnArgs.query || text;
              searchQueries.push({ query: `Web検索: ${query}`, resultCount: null, type: 'web' });

              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = {
                  ...copy[copy.length - 1],
                  agentStatus: `🌐 Web検索「${query}」中...`,
                  searchQueries: [...searchQueries],
                };
                return copy;
              });

              let webResults = [];
              try {
                const res = await fetch(`/web-search?q=${encodeURIComponent(query)}&n=5`);
                if (res.ok) {
                  const data = await res.json();
                  webResults = data.results || [];
                }
              } catch {}
              searchQueries[searchQueries.length - 1].resultCount = webResults.length;

              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = {
                  ...copy[copy.length - 1],
                  agentStatus: null,
                  searchQueries: [...searchQueries],
                };
                return copy;
              });

              let resultText = webResults.length > 0
                ? webResults.map((r, i) => {
                    let entry = `[Web${i + 1}] ${r.title}\n${r.url}\n${r.snippet}`;
                    if (r.body) entry += `\n--- 本文抜粋 ---\n${r.body}`;
                    return entry;
                  }).join('\n\n===\n\n')
                : 'Web検索結果が見つかりませんでした。';
              // 永続RAGと併用したターンでは、Web結果に出典キー【S】が無いことを明示する。
              // これが無いと「キーを付けられない内容は書けないのでは」と引用ルールの
              // 解釈で延々と迷う思考ループに入ることがある (実例あり)
              if (persistentRagActive && webResults.length > 0) {
                resultText += '\n\n※このWeb検索結果は出典キー【S】の対象外です。'
                  + '引用時はキーを付けず、「Web検索によると」のように出所を言葉で添えてください'
                  + '（URLやリンクの転記は不要）。書き方に迷っても検討を書き連ねないでください。';
              }
              apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: resultText });

            } else if (fnName && fnName.startsWith('gdrive_')) {
              // ─── Google Drive 系ツール ───
              // 進捗表示・エラー整形・結果の圧縮を1か所にまとめる。
              // LLM には「次に何ができるか」が伝わる形 (id を含む一覧) で返す。
              const gdLabel = {
                gdrive_search_files: '🔍 GDrive を検索',
                gdrive_list_files: '📂 GDrive を一覧',
                gdrive_read_file: '📄 GDrive のファイルを読み込み',
                gdrive_import_to_server: '⬇️ GDrive からサーバーへ取り込み',
                gdrive_write_file: '✍️ GDrive に書き込み',
                gdrive_upload_from_server: '⬆️ サーバーから GDrive へアップロード',
                gdrive_create_folder: '📁 GDrive にフォルダ作成',
                gdrive_delete_file: '🗑️ GDrive のファイルを削除',
              }[fnName] || 'GDrive 操作';

              const gdArgLabel = fnArgs.query || fnArgs.name || fnArgs.fileId || fnArgs.path || fnArgs.folderId || '';
              searchQueries.push({
                query: `GDrive: ${gdLabel.replace(/^\S+\s/, '')}${gdArgLabel ? `「${String(gdArgLabel).slice(0, 40)}」` : ''}`,
                resultCount: null, type: 'gdrive',
              });
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = {
                  ...copy[copy.length - 1],
                  agentStatus: `${gdLabel}${gdArgLabel ? `「${String(gdArgLabel).slice(0, 30)}」` : ''}中...`,
                  searchQueries: [...searchQueries],
                };
                return copy;
              });

              let gdResultText = '';
              let gdCount = 0;
              let gdReadName = '';   // 「参照した資料」に出すファイル名
              let gdReadLink = '';   // GDrive で開くリンク
              try {
                // ファイルIDの引数名ゆれを吸収 (モデルによって fileId / id / file / name)
                const rawFileRef = fnArgs.fileId || fnArgs.id || fnArgs.file || fnArgs.name || '';
                // 直近の検索/一覧の結果を使って、番号・ファイル名・崩れたIDを実IDに直す
                const resolved = resolveGdriveFileRef(rawFileRef, gdriveRecentRef.current);
                const fileId = resolved.id;
                const idNote = resolved.note;
                if (idNote) console.log(`[gdrive] ファイル参照を解決: "${rawFileRef}" ${idNote}`);
                const folderId = fnArgs.folderId || fnArgs.folder || fnArgs.folder_id || '';

                // 一覧結果を LLM 向けの行に整形するヘルパー。
                // ID の写し間違いが多いので通し番号を振り、番号でも指定できるようにする。
                const rememberFiles = (files) => {
                  const seen = gdriveRecentRef.current.seen;
                  files.forEach(f => seen.set(f.id, f.name));
                  // 覚えすぎないよう古いものから捨てる
                  if (seen.size > 300) {
                    const keys = [...seen.keys()].slice(0, seen.size - 300);
                    keys.forEach(k => seen.delete(k));
                  }
                  gdriveRecentRef.current.list = files.map(f => ({ id: f.id, name: f.name }));
                };
                const fmtFiles = (files) => files.map((f, i) =>
                  `${i + 1}. ${f.isFolder ? '[フォルダ] ' : ''}${f.name}\n   id: ${f.id}\n   種類: ${f.mimeType}` +
                  `${f.size ? ` / ${formatBytes(f.size)}` : ''}` +
                  `${f.modifiedTime ? ` / 更新: ${new Date(f.modifiedTime).toLocaleString('ja-JP')}` : ''}` +
                  `${f.readableAsText ? ' / テキストとして読める' : ''}`
                ).join('\n');
                const PICK_HINT = '\n\n次にこの中のファイルを読むときは、gdrive_read_file の fileId に'
                  + '【上の id をそのまま】渡してください。IDを写し間違えやすい場合は、'
                  + '代わりに【通し番号 (1, 2, 3...)】や【ファイル名】を渡しても構いません。';

                if (fnName === 'gdrive_search_files') {
                  const p = new URLSearchParams({ q: fnArgs.query || text });
                  if (folderId) p.set('folderId', folderId);
                  const res = await fetch(`/gdrive/search?${p.toString()}`);
                  const data = await res.json().catch(() => ({}));
                  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
                  const files = data.files || [];
                  gdCount = files.length;
                  rememberFiles(files);
                  gdResultText = files.length > 0
                    ? `Google Drive の検索結果 (${files.length}件):\n${fmtFiles(files)}${PICK_HINT}`
                    : 'Google Drive に該当するファイルは見つかりませんでした。別のキーワードを試すか、gdrive_list_files でフォルダを確認してください。';

                } else if (fnName === 'gdrive_list_files') {
                  const p = new URLSearchParams();
                  if (folderId) p.set('folderId', folderId);
                  if (fnArgs.query) p.set('q', fnArgs.query);
                  const res = await fetch(`/gdrive/files?${p.toString()}`);
                  const data = await res.json().catch(() => ({}));
                  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
                  const files = data.files || [];
                  gdCount = files.length;
                  rememberFiles(files);
                  gdResultText = files.length > 0
                    ? `Google Drive フォルダ (id: ${data.folderId}) の内容 (${files.length}件):\n${fmtFiles(files)}${PICK_HINT}`
                    : 'このフォルダは空です。';

                } else if (fnName === 'gdrive_read_file') {
                  if (!fileId) throw new Error('fileId が指定されていません。先に gdrive_search_files でファイルを特定してください');
                  const res = await fetch(`/gdrive/files/${encodeURIComponent(fileId)}/content`);
                  const data = await res.json().catch(() => ({}));
                  if (!res.ok) {
                    // ID が違った場合、モデルが自力で立て直せるよう選択肢を添える。
                    // ここで候補を出さないと「IDが違ったのでもう一度…」を繰り返して
                    // ツールのターンを使い切り、回答にたどり着けなくなる。
                    const known = gdriveRecentRef.current.list;
                    const choices = known.length > 0
                      ? '\n\n直前の検索/一覧で見つかっているファイルは次のとおりです。'
                        + '【この中から選び、通し番号かファイル名で指定してください】(IDを写し直す必要はありません):\n'
                        + known.map((f, i) => `${i + 1}. ${f.name}`).join('\n')
                      : '\n\nまず gdrive_search_files でファイルを探してください。';
                    throw new Error((data.error || `HTTP ${res.status}`) + choices);
                  }
                  gdCount = 1;
                  gdReadName = data.name || '';
                  gdReadLink = data.webViewLink || '';
                  gdResultText = `Google Drive のファイル「${data.name}」の内容`
                    + `${idNote ? ' ' + idNote : ''}`
                    + `${data.exported ? ' (Google形式から自動変換)' : ''}`
                    + `${data.truncated ? ` (全${data.totalChars}文字のうち先頭${data.content.length}文字)` : ''}`
                    + `:\n\`\`\`\n${data.content}\n\`\`\``;

                } else if (fnName === 'gdrive_import_to_server') {
                  if (!fileId) throw new Error('fileId が指定されていません');
                  const res = await fetch('/gdrive/import', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ fileId, savePath: fnArgs.savePath }),
                  });
                  const data = await res.json().catch(() => ({}));
                  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
                  gdCount = 1;
                  gdResultText = `Google Drive から uploads/${data.path} に取り込みました (${data.size}バイト, ${data.mimeType})。`
                    + ' このファイルは read_file や Python コードから参照できます。';
                  loadFileList();

                } else if (fnName === 'gdrive_write_file') {
                  let gcontent = fnArgs.content ?? fnArgs.data ?? fnArgs.text ?? '';
                  if (typeof gcontent === 'object') gcontent = JSON.stringify(gcontent, null, 2);
                  const res = await fetch('/gdrive/files', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      name: fnArgs.name, content: String(gcontent),
                      folderId: folderId || undefined,
                      fileId: fnArgs.fileId || undefined,
                      overwrite: !!fnArgs.overwrite,
                    }),
                  });
                  const data = await res.json().catch(() => ({}));
                  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
                  gdCount = 1;
                  gdResultText = `Google Drive に「${data.name}」を${data.updated ? '更新' : '作成'}しました (${data.bytes}バイト)。`
                    + `${data.webViewLink ? `\nURL: ${data.webViewLink}` : ''}`;

                } else if (fnName === 'gdrive_upload_from_server') {
                  const res = await fetch('/gdrive/export', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      path: fnArgs.path, name: fnArgs.name,
                      folderId: folderId || undefined, overwrite: true,
                    }),
                  });
                  const data = await res.json().catch(() => ({}));
                  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
                  gdCount = 1;
                  gdResultText = `uploads/${fnArgs.path} を Google Drive に「${data.name}」としてアップロードしました。`
                    + `${data.webViewLink ? `\nURL: ${data.webViewLink}` : ''}`;

                } else if (fnName === 'gdrive_create_folder') {
                  const res = await fetch('/gdrive/folders', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: fnArgs.name, folderId: folderId || undefined }),
                  });
                  const data = await res.json().catch(() => ({}));
                  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
                  gdCount = 1;
                  gdResultText = `Google Drive にフォルダ「${data.name}」を作成しました (id: ${data.id})。`;

                } else if (fnName === 'gdrive_delete_file') {
                  if (!fileId) throw new Error('fileId が指定されていません');
                  const res = await fetch(`/gdrive/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
                  const data = await res.json().catch(() => ({}));
                  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
                  gdCount = 1;
                  gdResultText = `Google Drive のファイル「${data.name || fileId}」をゴミ箱に移動しました。`;

                } else {
                  gdResultText = `未対応の Google Drive ツールです: ${fnName}`;
                }
              } catch (e) {
                console.error(`[${fnName}] エラー:`, e);
                gdResultText = `Google Drive の操作に失敗しました: ${e.message}`;
                gdCount = 0;
              }

              searchQueries[searchQueries.length - 1].resultCount = gdCount;
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: null, searchQueries: [...searchQueries] };
                return copy;
              });
              // Drive の一覧結果はコンテキストを食うので上限を設ける
              const GDRIVE_RESULT_MAX = 24000;
              if (gdResultText.length > GDRIVE_RESULT_MAX) {
                gdResultText = gdResultText.slice(0, GDRIVE_RESULT_MAX) + '\n... (以降省略)';
              }
              // 一覧・検索の結果は「資料」としても保持し、最終応答で参照できるようにする
              if (fnName === 'gdrive_read_file' && gdCount > 0) {
                // 「参照した資料」には ID ではなくファイル名を出す。
                // 類似度スコアは無い (ベクトル検索ではなく直接読み込んでいる) ので付けない。
                allContexts.push({
                  docName: gdReadName || 'GDrive のファイル',
                  source: 'GDrive',
                  url: gdReadLink || null,
                  chunk: gdResultText.slice(0, 8000),
                });
              }
              apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: gdResultText });

            } else if (fnName && fnName.startsWith('git_')) {
              // ─── Git 系ツール ───
              // 実行はサーバーの /git/tool (外部APIのツール対応モードと同じ executeTool) に任せ、
              // ここは進捗表示と結果の整形だけ行う。結果は LLM 向けに整形済みのテキストで返ってくる
              const gLabel = GIT_TOOL_LABELS[fnName] || '🐙 Git 操作';
              const gArg = fnArgs.path || fnArgs.query || fnArgs.commit || fnArgs.branch || fnArgs.message || fnArgs.repo || '';
              searchQueries.push({
                query: `Git: ${gLabel.replace(/^\S+\s/, '')}${gArg ? `「${String(gArg).slice(0, 40)}」` : ''}`,
                resultCount: null, type: 'git',
              });
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = {
                  ...copy[copy.length - 1],
                  agentStatus: `${gLabel}${gArg ? `「${String(gArg).slice(0, 30)}」` : ''}中...`,
                  searchQueries: [...searchQueries],
                };
                return copy;
              });
              let gResultText = '';
              let gOk = false;
              try {
                const res = await fetch('/git/tool', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ name: fnName, args: fnArgs }),
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
                gResultText = data.text || '(結果なし)';
                gOk = true;
              } catch (e) {
                console.error(`[${fnName}] エラー:`, e);
                gResultText = `Git の操作に失敗しました: ${e.message}`
                  + (/登録されていません|repo を指定/.test(e.message) ? '\n\ngit_list_repos で登録済みのリポジトリ名を確認してください。' : '')
                  + (/見つかりません|ありません/.test(e.message) && fnName === 'git_read_file' ? '\n\nパスを推測せず、git_list_files か git_search でファイルを特定してください。' : '');
              }
              searchQueries[searchQueries.length - 1].resultCount = gOk ? 1 : 0;
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: null, searchQueries: [...searchQueries] };
                return copy;
              });
              const GIT_RESULT_MAX = 24000;
              if (gResultText.length > GIT_RESULT_MAX) {
                gResultText = gResultText.slice(0, GIT_RESULT_MAX) + '\n... (以降省略)';
              }
              // 読み込んだファイルは「参照した資料」に出す
              if (fnName === 'git_read_file' && gOk) {
                allContexts.push({
                  docName: `${fnArgs.repo || ''}:${fnArgs.path || ''}${fnArgs.ref ? ` @${fnArgs.ref}` : ''}`,
                  source: 'Git',
                  url: null,
                  chunk: gResultText.slice(0, 8000),
                });
              }
              // 状態を変える操作の後は uploads 一覧 / Git パネルを最新にする
              if (gOk && (fnName === 'git_import_to_server')) loadFileList();
              if (gOk && !['git_list_repos', 'git_status', 'git_list_files', 'git_read_file', 'git_search', 'git_log', 'git_show_commit', 'git_diff', 'git_list_branches'].includes(fnName)) {
                loadGitStatus();
                if (gitRepo && (!fnArgs.repo || fnArgs.repo === gitRepo)) loadGitRepoInfo(gitRepo);
              }
              apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: gResultText });

            } else if (fnName === 'list_files') {
              searchQueries.push({ query: 'サーバーファイル一覧', resultCount: null, type: 'file' });
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: '📁 サーバーファイル一覧を取得中...', searchQueries: [...searchQueries] };
                return copy;
              });
              let files = [];
              try {
                const res = await fetch('/files');
                if (res.ok) files = (await res.json()).files || [];
              } catch {}
              searchQueries[searchQueries.length - 1].resultCount = files.length;
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: null, searchQueries: [...searchQueries] };
                return copy;
              });
              const resultText = files.length > 0
                ? files.map(f => `${f.path} (${f.size}バイト, ${f.modified})`).join('\n')
                : 'uploadsフォルダは空です。';
              apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: resultText });

            } else if (fnName === 'read_file') {
              const fpath = fnArgs.path || fnArgs.filename || fnArgs.file || fnArgs.filepath || '';
              searchQueries.push({ query: `サーバーファイル読込: ${fpath}`, resultCount: null, type: 'file' });
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: `📖 サーバーファイル「${fpath}」を読み込み中...`, searchQueries: [...searchQueries] };
                return copy;
              });
              let content = null, error = null;
              try {
                const res = await fetch(`/files/${encodeURI(fpath)}`);
                if (res.ok) {
                  const data = await res.json();
                  content = data.content;
                } else {
                  const data = await res.json().catch(() => ({}));
                  error = data.error || `HTTP ${res.status}`;
                }
              } catch (e) { error = e.message; }
              searchQueries[searchQueries.length - 1].resultCount = content != null ? 1 : 0;
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: null, searchQueries: [...searchQueries] };
                return copy;
              });
              const resultText = content != null
                ? `ファイル「${fpath}」の内容:\n\`\`\`\n${content}\n\`\`\``
                : `ファイル「${fpath}」の読み込みに失敗: ${error}`;
              apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: resultText });

            } else if (fnName === 'write_file') {
              const fpath = fnArgs.path || fnArgs.filename || fnArgs.file || fnArgs.filepath || '';
              let fcontent = fnArgs.content ?? fnArgs.data ?? fnArgs.text ?? fnArgs.body ?? '';
              // オブジェクトで渡された場合はJSON文字列化
              if (typeof fcontent === 'object') fcontent = JSON.stringify(fcontent, null, 2);
              if (typeof fcontent !== 'string') fcontent = String(fcontent);

              // デバッグログ
              console.log(`[write_file] path="${fpath}", content size=${fcontent.length}, args keys=`, Object.keys(fnArgs));

              // パスが空の場合は早期エラー
              if (!fpath || fpath.trim() === '') {
                console.error('[write_file] パスが空のためスキップ');
                searchQueries.push({ query: `サーバーファイル書込: (パスなし)`, resultCount: 0, type: 'file' });
                apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: '書き込みエラー: ファイルパスが指定されていません。' });
                continue;
              }

              // コンテンツサイズ上限チェック (10MB)
              const MAX_CONTENT_SIZE = 10 * 1024 * 1024;
              if (fcontent.length > MAX_CONTENT_SIZE) {
                console.error(`[write_file] コンテンツが大きすぎます: ${fcontent.length} bytes`);
                searchQueries.push({ query: `サーバーファイル書込: ${fpath}`, resultCount: 0, type: 'file' });
                apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: `書き込みエラー: コンテンツが大きすぎます (${fcontent.length} bytes、上限10MB)` });
                continue;
              }

              searchQueries.push({ query: `サーバーファイル書込: ${fpath}`, resultCount: null, type: 'file' });
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: `✍️ サーバーファイル「${fpath}」に書き込み中...`, searchQueries: [...searchQueries] };
                return copy;
              });
              let ok = false, error = null, size = 0;
              try {
                // 30秒タイムアウト付きfetch
                const writeCtrl = new AbortController();
                const writeTimer = setTimeout(() => writeCtrl.abort(), 30000);
                console.log(`[write_file] fetch開始: /files/${fpath}`);
                const res = await fetch(`/files/${encodeURI(fpath)}`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ content: fcontent }),
                  signal: writeCtrl.signal,
                });
                clearTimeout(writeTimer);
                console.log(`[write_file] fetch完了: status=${res.status}`);
                const data = await res.json().catch(() => ({}));
                if (res.ok) { ok = true; size = data.size || 0; }
                else error = data.error || `HTTP ${res.status}`;
              } catch (e) {
                console.error('[write_file] エラー:', e);
                error = e.name === 'AbortError' ? 'タイムアウト(30秒)' : e.message;
              }
              searchQueries[searchQueries.length - 1].resultCount = ok ? 1 : 0;
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: null, searchQueries: [...searchQueries] };
                return copy;
              });
              const resultText = ok
                ? `ファイル「${fpath}」に${size}バイト書き込みました。`
                : `書き込みに失敗: ${error}`;
              apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: resultText });
              // ファイル一覧を再読み込み
              loadFileList();
            } else if (fnName === 'generate_image') {
              const prompt = fnArgs.prompt || '';
              const negativePrompt = fnArgs.negative_prompt || fnArgs.negativePrompt || '';
              const width = Number(fnArgs.width) || 1024;
              const height = Number(fnArgs.height) || 1024;
              const steps = Number(fnArgs.steps) || 20;
              const count = Math.min(Math.max(Number(fnArgs.count) || 1, 1), 4);

              if (!prompt.trim()) {
                apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: 'プロンプトが指定されていません。' });
                continue;
              }

              searchQueries.push({ query: `画像生成: ${prompt.slice(0, 50)}`, resultCount: null, type: 'image' });
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = {
                  ...copy[copy.length - 1],
                  agentStatus: `🎨 画像生成中: "${prompt.slice(0, 40)}..."（数十秒かかります）`,
                  searchQueries: [...searchQueries],
                };
                return copy;
              });

              try {
                // 画像生成は時間がかかるので長めのタイムアウト (5分)
                const ctrl = new AbortController();
                const timer = setTimeout(() => ctrl.abort(), 300000);
                console.log(`[generate_image] リクエスト送信: prompt="${prompt}", w=${width}, h=${height}, steps=${steps}, count=${count}`);
                const res = await fetch('/image-gen', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    prompt, negativePrompt, width, height, steps, batchCount: count,
                  }),
                  signal: ctrl.signal,
                });
                clearTimeout(timer);
                const data = await res.json();
                console.log(`[generate_image] レスポンス: status=${res.status}`, data);
                if (!res.ok) throw new Error(data.error || `生成失敗 (HTTP ${res.status})`);
                if (!data.images || data.images.length === 0) {
                  throw new Error('画像が返されませんでした (images=空)');
                }

                searchQueries[searchQueries.length - 1].resultCount = data.images.length;

                // 実URLを記録（最終応答でマーカーを確定させるため）
                data.images.forEach((url) => generatedImages.push({ url, prompt }));

                // 生成画像はカスタムマーカー [[gen_image:URL|prompt]] で返す
                // LLMがそのまま応答に含めて出力 → MarkdownContent側でパースして <GeneratedImage> 描画
                const imageMarkers = data.images.map((url) => {
                  const encoded = encodeURIComponent(prompt);
                  return `[[gen_image:${url}|${encoded}]]`;
                }).join('\n\n');
                const summary = `画像を ${data.images.length} 枚生成しました（${data.elapsed}秒、モデル: ${data.model}）。\n\n${imageMarkers}\n\n` +
                                `重要: 上記の [[gen_image:...]] マーカーを、必ずそのまま改変せずに最終応答にコピーして含めてください。これは画像を表示するための重要なタグです。あなたは「ご依頼の通り、〇〇の画像を生成しました。」のような1〜2文のコメントを添えるだけで結構です。マーカーを忘れずに含めてください。`;
                apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: summary });
              } catch (e) {
                const errMsg = e.name === 'AbortError' ? 'タイムアウト（5分超過）' : e.message;
                console.error(`[generate_image] エラー:`, e);
                searchQueries[searchQueries.length - 1].resultCount = 0;
                apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: `画像生成失敗: ${errMsg}\n\nユーザーに「画像生成サーバーがまだ起動中の可能性があります。1〜2分待ってからもう一度お試しください」と伝えてください。` });
              } finally {
                setMessages(prev => {
                  const copy = [...prev];
                  copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: null, searchQueries: [...searchQueries] };
                  return copy;
                });
              }
            } else if (fnName === 'generate_3d_model') {
              const prompt = String(fnArgs.prompt || '').trim();
              const imgArg = String(fnArgs.image || '').trim();
              const texture = fnArgs.texture !== false && fnArgs.texture !== 'false';
              const toDataUrl = (img) => (img.base64.startsWith('data:') ? img.base64 : `data:image/png;base64,${img.base64}`);
              // ─── 3D化する画像の解決 ───
              // LLM が書く image は当てにならない: 直前に generate_image で作った画像を "attached" と
              // 呼んだり、ファイル名 (sd_<ts>_<rand>_0.png) を書き崩したりする (gen_image マーカーと同じ問題)。
              // そこで LLM の値は「実在を確かめられた時だけ」使い、それ以外は実際に存在する画像を
              // 次の順で選ぶ: このターンの添付画像 → このターンに生成した画像 → (画像を指す依頼なら) 会話の直近の画像
              const IMG_PATH_RE = /\/?uploads\/[^\s|\]\)"'<>]+?\.(?:png|jpe?g|webp)/i;
              const wantsAttached = /^(attached|attachment|添付|user|uploaded|generated|生成|true)/i.test(imgArg);
              const refersToImage = !!imgArg
                || /(この|その|あの|さっき|先ほど|先程|上の|前の|今の|生成した|作った|描いた)(画像|絵|イラスト|写真)|(画像|絵|イラスト|写真)を(立体|3D|３Ｄ)/i.test(text || '');
              // 存在しないパスも SPA のフォールバックが index.html を 200 で返すので、画像の Content-Type で確かめる
              const uploadExists = async (url) => {
                try {
                  const r = await fetch(url, { method: 'HEAD', signal: controller.signal });
                  return r.ok && /^image\//i.test(r.headers.get('content-type') || '');
                } catch { return false; }
              };
              const lastHistoryImage = () => {
                for (let mi = messages.length - 1; mi >= 0; mi--) {
                  const m = messages[mi];
                  if (m.role === 'assistant') {
                    const found = [...String(m.content || '').matchAll(/\[\[gen_image:([^|\]]+)/g)];
                    if (found.length) return found[found.length - 1][1];
                  } else if (m.role === 'user' && m.images && m.images.length) {
                    return toDataUrl(m.images[m.images.length - 1]);
                  }
                }
                return null;
              };
              let image = null;
              if (imgArg && !wantsAttached) {
                if (/^data:image\//i.test(imgArg)) {
                  image = imgArg;
                } else if (/^https?:\/\//i.test(imgArg) && !IMG_PATH_RE.test(new URL(imgArg, location.href).pathname)) {
                  image = imgArg;  // 外部の画像URL はサーバーが取りに行く
                } else {
                  const m = imgArg.match(IMG_PATH_RE);
                  const p = m ? (m[0].startsWith('/') ? m[0] : `/${m[0]}`)
                    : (/^[\w.-]+\.(png|jpe?g|webp)$/i.test(imgArg) ? `/uploads/${imgArg}` : null);
                  if (p && await uploadExists(p)) image = p;
                }
              }
              if (!image && pendingImages?.length) image = toDataUrl(pendingImages[0]);
              if (!image && generatedImages.length) image = generatedImages[generatedImages.length - 1].url;
              if (!image && refersToImage) image = lastHistoryImage();
              if (imgArg && !image) {
                apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: `3D化する画像が見つかりません (指定: ${imgArg.slice(0, 120)})。`
                  + '画像から作る場合は画像を添付してもらってください。テキストから作る場合は image を省いて prompt だけで呼び直してください。' });
                continue;
              }
              if (!prompt && !image) {
                apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: 'prompt (作る物の説明) か image (画像) のどちらかを指定してください。' });
                continue;
              }

              const label = prompt || (image ? '画像から生成' : '');
              searchQueries.push({ query: `3Dモデル生成: ${label.slice(0, 50)}`, resultCount: null, type: 'model3d' });
              const setStatus = (status) => setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: status, searchQueries: [...searchQueries] };
                return copy;
              });
              setStatus(`🧊 3Dモデル生成を開始: "${label.slice(0, 40)}"（数分かかります）`);

              try {
                const res = await fetch('/model3d/generate', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ prompt, image, texture }),
                  signal: controller.signal,
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

                // 生成はサーバーのキューで進むので、タスクをポーリングして進捗を出す
                const deadline = Date.now() + 60 * 60 * 1000;
                let task = null;
                for (;;) {
                  await new Promise(r => setTimeout(r, 2000));
                  if (controller.signal.aborted) throw new DOMException('aborted', 'AbortError');
                  const tr = await fetch(`/model3d/tasks/${data.id}`, { signal: controller.signal });
                  task = await tr.json();
                  if (!tr.ok) throw new Error(task.error || `HTTP ${tr.status}`);
                  if (task.status === 'SUCCEEDED') break;
                  if (task.status === 'FAILED' || task.status === 'CANCELED') {
                    throw new Error(task.task_error?.message || '3Dモデルの生成に失敗しました');
                  }
                  if (Date.now() > deadline) throw new Error('タイムアウト（60分超過）');
                  const note = task.status === 'PENDING'
                    ? `順番待ち${task.preceding_tasks > 0 ? ` (前に${task.preceding_tasks}件)` : ''}`
                    : (task.stage || '処理中');
                  setStatus(`🧊 3Dモデル生成中 ${task.progress || 0}%: ${note}`);
                }

                const model = { url: task.model_urls?.glb, prompt: label, thumb: task.thumbnail_url || '' };
                if (!model.url) throw new Error('GLB が返されませんでした');
                generatedModels.push(model);
                searchQueries[searchQueries.length - 1].resultCount = 1;
                const faces = task.mesh?.faces;
                const stats = faces ? `（${faces.toLocaleString()}面${task.mesh?.textured ? '・テクスチャ付き' : '・テクスチャなし'}）` : '';
                // 色を頼まれたのに付けられなかった理由 (テクスチャ部品が無い等)。ユーザーに伝えるよう渡す
                const note = task.mesh?.warning ? `\n注意: 色 (テクスチャ) は付けられませんでした: ${task.mesh.warning}` : '';
                const elapsed = task.finished_at && task.started_at ? `、${Math.round((task.finished_at - task.started_at) / 1000)}秒` : '';
                const summary = `3Dモデル (GLB) を生成しました${stats}${elapsed}。${note}\n\n${modelMarker(model)}\n\n`
                  + '重要: 上記の [[gen_model:...]] マーカーを、必ずそのまま改変せずに最終応答にコピーして含めてください。これは3Dビューアを表示するためのタグです。'
                  + 'あなたは「〇〇の3Dモデルを作りました。ドラッグで回転できます。」のような1〜2文のコメントを添えるだけで結構です。';
                apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: summary });
              } catch (e) {
                if (e.name === 'AbortError') throw e;
                console.error('[generate_3d_model] エラー:', e);
                // 失敗理由は LLM の言い換えで消えがちなので、ツール欄にも原文で出す
                searchQueries[searchQueries.length - 1].query = `3Dモデル生成失敗: ${e.message.slice(0, 120)}`;
                searchQueries[searchQueries.length - 1].resultCount = 0;
                apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: `3Dモデル生成失敗: ${e.message}\n\nユーザーには、上の失敗理由（「3Dモデル生成失敗:」の後ろの文）をそのまま引用して伝えてください。` });
              } finally {
                setMessages(prev => {
                  const copy = [...prev];
                  copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: null, searchQueries: [...searchQueries] };
                  return copy;
                });
              }
            } else if (fnName === 'generate_speech') {
              const ttsText = (fnArgs.text || '').trim();
              const ttsVoice = fnArgs.voice || fnArgs.instructions || '';
              const ttsSpeed = Number(fnArgs.speed) || undefined;

              if (!ttsText) {
                apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: '音声化するテキストが指定されていません。' });
                continue;
              }

              searchQueries.push({ query: `音声合成: ${ttsText.slice(0, 40)}`, resultCount: null, type: 'audio' });
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = {
                  ...copy[copy.length - 1],
                  agentStatus: `🔊 音声生成中: "${ttsText.slice(0, 30)}..."`,
                  searchQueries: [...searchQueries],
                };
                return copy;
              });

              try {
                // 音声合成は時間がかかるので長めのタイムアウト (5分)
                const ctrl = new AbortController();
                const timer = setTimeout(() => ctrl.abort(), 300000);
                console.log(`[generate_speech] リクエスト送信: text="${ttsText}", voice="${ttsVoice}", speed=${ttsSpeed}`);
                const res = await fetch('/tts', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ text: ttsText, voice: ttsVoice, speed: ttsSpeed }),
                  signal: ctrl.signal,
                });
                clearTimeout(timer);
                const data = await res.json();
                console.log(`[generate_speech] レスポンス: status=${res.status}`, data);
                if (!res.ok) throw new Error(data.error || `生成失敗 (HTTP ${res.status})`);
                if (!data.url) throw new Error('音声が返されませんでした');

                searchQueries[searchQueries.length - 1].resultCount = 1;

                // 実URLを記録（最終応答でマーカーを確定させるため）
                generatedAudios.push({ url: data.url, text: ttsText });

                // 生成音声はカスタムマーカー [[gen_audio:URL|encodedText]] で返す
                // LLMがそのまま応答に含めて出力 → MarkdownContent側でパースして <GeneratedAudio> 描画
                const encoded = encodeURIComponent(ttsText);
                const marker = `[[gen_audio:${data.url}|${encoded}]]`;
                const summary = `音声を生成しました（${data.elapsed}秒、声: ${data.voice}${data.caption ? `, 指定: ${data.caption}` : ''}）。\n\n${marker}\n\n` +
                                `重要: 上記の [[gen_audio:...]] マーカーを、必ずそのまま改変せずに最終応答にコピーして含めてください。これは音声プレーヤーを表示するための重要なタグです。「ご依頼の音声を生成しました。」のような1〜2文のコメントを添えるだけで結構です。マーカーを忘れずに含めてください。`;
                apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: summary });
              } catch (e) {
                const errMsg = e.name === 'AbortError' ? 'タイムアウト（5分超過）' : e.message;
                console.error(`[generate_speech] エラー:`, e);
                searchQueries[searchQueries.length - 1].resultCount = 0;
                apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: `音声生成失敗: ${errMsg}\n\nユーザーに「音声合成サーバーがまだ起動中の可能性があります。1〜2分待ってからもう一度お試しください」と伝えてください。` });
              } finally {
                setMessages(prev => {
                  const copy = [...prev];
                  copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: null, searchQueries: [...searchQueries] };
                  return copy;
                });
              }
            } else if (fnName === 'ml_list_datasets' || fnName === 'ml_describe_dataset' || fnName === 'ml_query_dataset'
                       || fnName === 'ml_list_models' || fnName === 'ml_predict'
                       || fnName === 'ml_import_csv' || fnName === 'tuning_import_samples') {
              // 機械学習用データテーブルへのアクセス + モデル推論 + 生成CSVの登録
              const label =
                  fnName === 'ml_list_datasets' ? 'データテーブル一覧'
                : fnName === 'ml_describe_dataset' ? `スキーマ: ${fnArgs.table || ''}`
                : fnName === 'ml_query_dataset' ? `SQL: ${(fnArgs.sql || '').slice(0, 80)}`
                : fnName === 'ml_list_models' ? 'モデル一覧'
                : fnName === 'ml_import_csv' ? `CSV登録: ${fnArgs.tableName || ''}`
                : fnName === 'tuning_import_samples' ? '教師データ登録'
                : `予測: ${fnArgs.modelName || ''}`;
              searchQueries.push({ type: 'data', query: label, resultCount: 0 });
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: `🗂️ ${label}`, searchQueries: [...searchQueries] };
                return copy;
              });

              try {
                let result;
                if (fnName === 'ml_list_datasets') {
                  const r = await fetch('/ml/datasets', { signal: controller.signal });
                  const data = await r.json();
                  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
                  result = data;
                  searchQueries[searchQueries.length - 1].resultCount = data.tables?.length || 0;
                } else if (fnName === 'ml_describe_dataset') {
                  const table = fnArgs.table;
                  if (!table) throw new Error('table パラメータが必要です');
                  const r = await fetch(`/ml/datasets/${encodeURIComponent(table)}/schema`, { signal: controller.signal });
                  const data = await r.json();
                  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
                  result = data;
                  searchQueries[searchQueries.length - 1].resultCount = data.columns?.length || 0;
                } else if (fnName === 'ml_query_dataset') {
                  if (!fnArgs.sql) throw new Error('sql パラメータが必要です');
                  const r = await fetch('/ml/query', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sql: fnArgs.sql, limit: fnArgs.limit }),
                    signal: controller.signal,
                  });
                  const data = await r.json();
                  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
                  result = data;
                  searchQueries[searchQueries.length - 1].resultCount = data.count || 0;
                } else if (fnName === 'ml_list_models') {
                  const r = await fetch('/ml/models', { signal: controller.signal });
                  const data = await r.json();
                  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
                  // 学習済みのみを返却 + 重要情報のみ抜き出し (LLMに渡す情報量を減らす)
                  const trainedModels = (data.models || []).filter(m => m.trained).map(m => ({
                    name: m.name,
                    task: m.task,
                    tableName: m.tableName,
                    features: m.features,
                    target: m.target,
                    description: m.description,
                    metrics: m.metrics ? {
                      mae: m.metrics.finalMAE,
                      accuracy: m.metrics.finalAccuracy,
                      testLoss: m.metrics.finalTestLoss,
                      trainSamples: m.metrics.trainSamples,
                      testSamples: m.metrics.testSamples,
                    } : null,
                    // 推論時の正しい呼び方をLLMが分かるように
                    predictHint: m.predictHint || null,
                  }));
                  result = { models: trainedModels, count: trainedModels.length };
                  searchQueries[searchQueries.length - 1].resultCount = trainedModels.length;
                } else if (fnName === 'ml_import_csv' || fnName === 'tuning_import_samples') {
                  // 生成CSVの登録 (書き込み)。csvContent 省略時は会話の直近の
                  // ```csv / ```tsv コードブロックを自動参照する (findLastCsvFence の
                  // コメント参照: LLM にCSVを引数へ再掲させるとトークン切れで壊れるため)
                  let csvContent = typeof fnArgs.csvContent === 'string' ? fnArgs.csvContent.trim() : '';
                  let csvLang = 'csv';
                  let csvOrigin = '引数 (csvContent)';
                  if (!csvContent) {
                    // 今ターンの会話 (apiMessages: ユーザー発話 + このループでの応答) を優先し、
                    // 見つからなければチャット履歴全体 (messages) を新しい順に探す
                    const found = findLastCsvFence([apiMessages, messages]);
                    if (!found) {
                      throw new Error('会話に ```csv / ```tsv コードブロックが見つかりません。先にCSVをコードブロックで提示するか、小さなデータなら csvContent 引数で渡してください');
                    }
                    csvContent = found.content;
                    csvLang = found.lang;
                    csvOrigin = `会話の直近の ${found.lang.toUpperCase()} コードブロック`;
                  }
                  if (fnName === 'ml_import_csv') {
                    // 既定は安全な追記。replace は LLM が明示的に渡した時のみ
                    // (サーバー既定の replace をここで上書きする)
                    const tableName = fnArgs.tableName;
                    if (!tableName) throw new Error('tableName が必要です');
                    const importMode = fnArgs.mode === 'replace' ? 'replace' : 'append';
                    const r = await fetch('/ml/datasets/import/csv', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        tableName,
                        csvContent,
                        mode: importMode,
                        description: fnArgs.description || 'チャットから登録',
                      }),
                      signal: controller.signal,
                    });
                    const data = await r.json();
                    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
                    result = {
                      ...data,
                      mode: importMode,
                      source: csvOrigin,
                      hint: `${csvOrigin}をテーブル「${data.tableName}」に登録しました (現在 ${data.rowCount} 行)。ユーザーには 🤖 機械学習ページ (/ml.html) の「モデル学習 > データテーブル」で確認できることを伝えてください。`,
                    };
                    searchQueries[searchQueries.length - 1].resultCount = data.rowCount || 0;
                  } else {
                    // tuning_import_samples: 教師データに追加登録 (追加のみ)。
                    // import API はカンマ区切り想定なので TSV はここで変換する
                    if (csvLang === 'tsv') csvContent = tsvToCsv(csvContent);
                    const r = await fetch('/tuning/samples/import', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ format: 'csv', content: csvContent }),
                      signal: controller.signal,
                    });
                    const data = await r.json();
                    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
                    result = {
                      ...data,
                      source: csvOrigin,
                      hint: `${csvOrigin}から教師データを ${data.added} 件追加しました (合計 ${data.total} 件)。ユーザーには 🧠 ファインチューニングページ (/tuning.html) で確認できることを伝えてください。added が 0 の場合は instruction/response 列の不足や空行が原因です。`,
                    };
                    searchQueries[searchQueries.length - 1].resultCount = data.added || 0;
                  }
                } else {
                  // ml_predict
                  const modelName = fnArgs.modelName;
                  if (!modelName) throw new Error('modelName が必要です');
                  if (fnArgs.features === undefined) throw new Error('features が必要です');

                  // ⚠️ LLM が派生列 (date_year, date_month, ...) を直接渡してしまう問題への対処
                  // → 派生列を検知して元の日付文字列に自動復元
                  // features が配列の場合も対応
                  const sanitizeFeatures = (f) => {
                    if (!f || typeof f !== 'object') return f;
                    if (Array.isArray(f)) return f.map(sanitizeFeatures);
                    const out = { ...f };
                    // 派生列のグループを検出 (例: date_year, date_month, date_day → date)
                    const dateCols = new Set();
                    for (const k of Object.keys(out)) {
                      const m = k.match(/^([a-zA-Z][a-zA-Z0-9]*)_(year|month|day|dayofweek|dayofyear|is_weekend)$/);
                      if (m) dateCols.add(m[1]);
                    }
                    for (const dc of dateCols) {
                      // 元の日時列が既にあるなら派生列削除のみ
                      if (out[dc] !== undefined && out[dc] !== null && out[dc] !== '') {
                        for (const suf of ['year', 'month', 'day', 'dayofweek', 'dayofyear', 'is_weekend']) {
                          delete out[`${dc}_${suf}`];
                        }
                        continue;
                      }
                      // 派生列から日付を復元 (year + month + day が必須)
                      const y = out[`${dc}_year`];
                      const mo = out[`${dc}_month`];
                      const d = out[`${dc}_day`];
                      if (y !== undefined && mo !== undefined && d !== undefined) {
                        const dateStr = `${parseInt(y)}-${String(parseInt(mo)).padStart(2, '0')}-${String(parseInt(d)).padStart(2, '0')}`;
                        out[dc] = dateStr;
                        console.log(`[ml_predict 入力修正] 派生列 ${dc}_year/${dc}_month/${dc}_day から ${dc}="${dateStr}" を復元`);
                      }
                      for (const suf of ['year', 'month', 'day', 'dayofweek', 'dayofyear', 'is_weekend']) {
                        delete out[`${dc}_${suf}`];
                      }
                    }
                    return out;
                  };
                  const sanitizedFeatures = sanitizeFeatures(fnArgs.features);

                  const r = await fetch(`/ml/models/${encodeURIComponent(modelName)}/predict`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ features: sanitizedFeatures }),
                    signal: controller.signal,
                  });
                  const data = await r.json();
                  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
                  result = data;
                  searchQueries[searchQueries.length - 1].resultCount = data.count || (data.predictions?.length || 0);
                }
                // ツール結果を LLM に返す。大きすぎる場合は先頭部分のみ
                let content = JSON.stringify(result, null, 2);
                if (content.length > 50000) {
                  content = content.slice(0, 50000) + '\n... (結果が大きいため省略。LIMIT句で絞り込んでください)';
                }
                apiMessages.push({ role: 'tool', tool_call_id: tc.id, content });
              } catch (e) {
                console.error(`[${fnName}] エラー:`, e);
                apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: `エラー: ${e.message}` });
              } finally {
                setMessages(prev => {
                  const copy = [...prev];
                  copy[copy.length - 1] = { ...copy[copy.length - 1], agentStatus: null, searchQueries: [...searchQueries] };
                  return copy;
                });
              }
            }

            // ─── エージェントハーネス: ツール結果の後処理 ───
            // 外部データ由来の結果への注意リマインダー (プロンプトインジェクション緩和) と
            // PostToolUse フックの addContext を、この呼び出しに対応する tool 結果
            // (直前に push されたもの) に付与する
            if (window.HarnessClient) {
              const lastMsg = apiMessages[apiMessages.length - 1];
              if (lastMsg && lastMsg.role === 'tool' && lastMsg.tool_call_id === tc.id && typeof lastMsg.content === 'string') {
                lastMsg.content = window.HarnessClient.decorateToolResult(appConfig.harness, fnName, lastMsg.content);
              }
            }
          }
          // 高速ルートの即実行は単発で完結させる。通常経路はツール結果を見て
          // もう一周判断LLMを回す (=1回の検索に判断が2回かかる) が、
          // 「天気を検索して答える」のような単発検索では2周目は冗長で遅いだけ。
          // 結果が不十分でも最終応答側のプロンプトが「分かった範囲で答える」を促す
          if (toolTurn === 1 && fastDirectCall) {
            console.log('[高速ルート] 即実行の結果を取得 → 追加判断を省略して最終応答へ');
            break;
          }
          // ループ先頭に戻って次のツール判断を試みる
        } // end while tool turn

        if (!toolStopReason && toolTurn >= maxToolTurns && lastAssistantMsg?.tool_calls?.length > 0) {
          console.log(`[ツール実行] 最大${maxToolTurns}ターンに到達。最終応答へ移行。`);
          toolStopReason = 'turns';
        }

        // コンテキスト重複除去
        const seen = new Set();
        const uniqueContexts = allContexts.filter(c => {
          const key = c.docName + '::' + c.chunk.slice(0, 50);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        const contextInfo = uniqueContexts.length > 0 ? uniqueContexts : null;

        // ステップ3: 最終ストリーミング応答（toolsなしで即座にストリーム）
        // ragSources はツール実行中に付けた出典対応表。ここで作り直すと
        // 消えてしまうので明示的に引き継ぐ（回答本文だけをクリアする）
        setMessages(prev => {
          const copy = [...prev];
          copy[copy.length - 1] = {
            role: 'assistant', content: '', thinking: '',
            contexts: contextInfo,
            agentStatus: searchQueries.length > 0 ? '回答生成中...' : null,
            searchQueries: searchQueries,
            ragSources: copy[copy.length - 1]?.ragSources,
            ragSearched: copy[copy.length - 1]?.ragSearched,
          };
          return copy;
        });

        // ─── ユーザーに見せる最終応答では繰り返し系サンプラーを外す ───
        // DRY はコンテキスト内の既出トークン列の再出現を指数関数的に罰する。
        // 検索結果の逐語引用だけでなく、「同じコマンドを2回書く」普通の回答でも
        // 再現の後半ほど罰が強まり、1文字ずつ欠けていく実害があった
        // (mpirun ... test.py → test.y → test.p → tes、と自己訂正ループに陥る。
        //  RAG引用では数式の n が \infty に化け、既出の漢字から順に脱落した)。
        // そこで relaxSamplersAlways (既定true) では最終応答で常に外す。
        // 暴走ループは streamResponse の findTailRepetition と max_tokens で受ける。
        // false にすると従来どおり、検索結果を渡したターン (ragRelaxSamplers) だけ緩和する。
        const hasSourcesForAnswer = apiMessages.some(m => m.role === 'tool');
        const relaxSamplers = appConfig.relaxSamplersAlways !== false
          || (hasSourcesForAnswer && appConfig.ragRelaxSamplers !== false);
        if (relaxSamplers) console.log('[サンプラー緩和] 最終応答では繰り返しペナルティを無効化');

        // ─── 「この応答ではもうツールを呼べない」と必ず明示する ───
        // 最終応答のリクエストには tools を渡していない。にもかかわらず
        // システムプロンプトにはツール案内（web_search 等）が載ったままなので、
        // モデルは「検索すべきだ」と判断しつつ呼び出す手段が無く、
        // 検索クエリそのものを本文に書いてしまう。
        // 実例1 (ツール未実行): 回答が "mpi4py MPI-3 one-sided RMA ..." だけになった
        // 実例2 (検索5回実行後): 3回が0件だったため、モデルはもう一度引こうとして
        //        "mpi4py readthedocs one-sided communication RMA tutorial" と書いた
        //
        // 【重要】ツールを実行済みかどうかで場合分けしないこと。
        // 最終応答に tools が無いのは常に真で、検索が空振りした後ほど
        // 「もう一度引きたい」欲求が強く出る
        let finalMessages = apiMessages;
        if (apiMessages[0]?.role === 'system') {
          finalMessages = [...apiMessages];
          finalMessages[0] = {
            role: 'system',
            content: apiMessages[0].content
              + '\n\n## この応答での制約\n'
              + '- この応答ではツールを呼び出せません。検索クエリやツール名だけを書かず、必ずユーザーへの回答本文を書いてください。\n'
              + (hasSourcesForAnswer
                ? '- 追加の検索はできません。すでに得られたツール結果と自分の知識で、いま答えられる範囲を日本語で書いてください。\n'
                  + '- 結果が不十分だった場合は、分かった範囲を示したうえで「ここまでは確認できた／ここからは未確認」と切り分けて伝えてください。'
                : '- 現時点の知識で答えられる範囲を日本語で説明し、確認が必要な点があればその旨を添えてください。')
              // 調査を途中で打ち切った時は、モデルはまだ読みたい箇所を抱えている。
              // 黙っているとその「読みたい引数」(ファイル名と行番号) を本文に書いて終わるので、
              // 読めた範囲で答えさせ、未確認の箇所は人が読める形で書かせる
              + (toolStopReason
                ? '\n- ' + (toolStopReason === 'context' ? 'コンテキストの残りが少なくなった' : 'ツール呼び出しの回数の上限に達した')
                  + 'ため、ここで調査を打ち切りました。これまでに読めた範囲だけで回答を書いてください。\n'
                  + '- まだ読めていない箇所がある場合は、回答の最後に「未確認の範囲」としてファイル名と行範囲を箇条書きで挙げ、'
                  + '「続けて」と送れば続きを確認できると添えてください。ファイル名や行番号だけを並べて応答を終えないでください。'
                : ''),
          };
        }

        // ─── 🌩️ トグルON: 最終回答は外部LLMに書かせる ───
        // ツール判断・検索・Python・RAG はここまでにローカルで済んでいる。外部には
        // その結果を含む会話だけを送る (tools は渡さない)。ローカル向けの救済
        // (思考のみ/空応答の引き直し) は外部モデルには不要なのでここで抜ける。
        // 設定不足や確認ダイアログのキャンセル時は従来どおりローカルで回答する
        if (cloudLlmEnabled && cloudLlmStatus?.enabled && confirmCloudSend()) {
          const cloudIdx = (await peekMessages()).length - 1;
          // ragPolicy が send 以外なら、ツール案内や添付ドキュメント名を含む system は外部に出さず
          // 最小限のものに差し替える (資料の検索結果は runCloudAnswer 側で伏せる)
          const cloudMessages = (cloudLlmStatus.ragPolicy || 'redact') === 'send'
            ? finalMessages
            : [{ role: 'system', content: buildCloudSystemPrompt() }, ...finalMessages.filter(m => m.role !== 'system' || finalMessages.indexOf(m) !== 0)];
          await runCloudAnswer({
            idx: cloudIdx, requestMessages: cloudMessages, reason: 'toggle', controller,
            genMedia: { audios: generatedAudios, images: generatedImages, models: generatedModels },
          });
          return;
        }

        const finalRes = await fetchWithRetry('/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: chatModel,
            messages: finalMessages,
            stream: true,
            stream_options: { include_usage: true },
            ...llamaCommonOptions,
            // llamaCommonOptions より後ろに置くこと。先に書くと上書きされて効かない
            ...(relaxSamplers ? {
              repeat_penalty: 1.0,
              dry_multiplier: 0,
              presence_penalty: 0,
              frequency_penalty: 0,
            } : {}),
          }),
          signal: controller.signal,
        });

        if (!finalRes.ok) throw new Error(`API Error: ${finalRes.status}`);
        await streamResponse(finalRes, contextInfo, searchQueries, { audios: generatedAudios, images: generatedImages, models: generatedModels }, finalMessages);

        // ─── 思考のみ応答の救済 ───
        // 思考型モデルが思考だけで max_tokens を使い切り回答に到達しなかった場合、
        // 思考を無効化して回答だけを1回引き直す (詳細は retryFinalWithoutThinking)
        {
          const lastMsg = await peekLastMessage();
          if (lastMsg?.thinkingOnly && (lastMsg.rescueFailed || lastMsg.lengthCapped)
              && !lastMsg.ctxExhausted && !lastMsg.loopDetected) {
            await retryFinalWithoutThinking({
              baseMessages: finalMessages,
              contextInfo,
              searchQueries,
              genMedia: { audios: generatedAudios, images: generatedImages, models: generatedModels },
              requestBody: {
                model: chatModel,
                ...llamaCommonOptions,
                ...(relaxSamplers ? {
                  repeat_penalty: 1.0,
                  dry_multiplier: 0,
                  presence_penalty: 0,
                  frequency_penalty: 0,
                } : {}),
              },
              controller,
            });
          }
        }

        // ─── 空応答の救済処理 ───
        // ツール呼び出し後の最終応答が空になることがある (Qwen3 系で稀に発生)
        // → 「分からない場合は理由を説明してほしい」と明示プロンプト追加して再生成
        // (LLMが回答を作れなかった = データ不足/モデル限界/質問の曖昧さ等 を率直に伝えてもらう)
        {
          const lastMsg = await peekLastMessage();
          const lastContent = (lastMsg?.content || '').trim();
          const hasToolResultInHistory = apiMessages.some(m => m.role === 'tool');
          // 本文が「検索クエリだけ」になっていないか。
          // ツール実行の有無で場合分けしないこと。検索が空振りした後こそ
          // モデルはもう一度引こうとして、クエリを本文に書く
          // 「main.c 2670 2753 main.c 1000 1200」のように、読みたい範囲 (read_document の引数) だけを
          // 書いて止まった場合は、その範囲を実際に読んでから答え直させる (読ませずに引き直すと
          // 同じ引数をまた書くだけになる)。コンテキストに余裕がある分だけ、最大4か所まで
          // 実在するドキュメント名に当たるものだけ (「3.12」のような普通の短い回答を拾わないため)
          const readableNames = [...documents.map(d => d.name), ...(persistentRagActive ? persistentRagDocNames : [])];
          const readReqs = (window.DocReader && readableNames.length > 0)
            ? parseReadRequests(lastContent).filter(rq => window.DocReader.resolveName(readableNames, rq.name) >= 0)
            : [];
          let extraReadText = '';
          if (readReqs.length > 0) {
            console.warn(`[読み込み要求の救済] 本文が読み込み範囲の指定だけです: "${lastContent}" → その範囲を読んで回答を再生成`);
            let used = estApiTokens();
            for (const rq of readReqs.slice(0, 4)) {
              if (used > toolCtxLimitTok) break;
              const t = await readDocumentForTool({ name: rq.name, start_line: rq.start, end_line: rq.end });
              extraReadText += (extraReadText ? '\n\n' : '') + t;
              used += Math.ceil(t.length / 2);
            }
          }
          const queryOnly = readReqs.length > 0 || looksLikeSearchQuery(lastContent, HAS_JA_RE.test(text || ''));
          if (queryOnly && readReqs.length === 0) {
            console.warn(`[クエリ応答救済] 本文が検索クエリのようです: "${lastContent}" → 回答を再生成`);
          }
          if ((hasToolResultInHistory && lastContent.length < 5) || queryOnly) {
            if (!queryOnly) console.log('[空応答救済] ツール実行後の応答が空 → 理由説明モードで再生成');
            // 「分からない時は分からないと言って」「データ不足なら何が必要か説明して」と明示
            const retryMessages = extraReadText ? [
              // 最終応答と同じ「ツールは呼べない・打ち切った時の書き方」の指示を引き継ぐ
              ...finalMessages,
              {
                role: 'user',
                content:
                  '直前の応答はファイル名と行番号だけで、回答になっていませんでした。'
                  + '読みたかったと思われる範囲を読み込んだので、以下を使ってください。\n\n'
                  + extraReadText
                  + '\n\nこれまでのツール結果と上の原文をもとに、ユーザーの質問への回答本文を日本語で書いてください。'
                  + 'この応答ではツールを呼び出せません。まだ確認できていない箇所は「未確認の範囲」としてファイル名と行範囲を挙げてください。',
              },
            ] : [
              ...apiMessages,
              queryOnly ? {
                // 検索クエリを書いてしまったケース。ツールが使えないことを伝え、
                // 知識で答えるか、何が必要かを日本語で説明させる
                role: 'user',
                content:
                  '直前の応答は検索キーワードのようになっていて、回答になっていません。\n'
                  + 'この応答ではツールを呼び出せないので、検索キーワードではなく回答本文を書いてください。\n'
                  + (hasToolResultInHistory
                    ? 'すでに得られたツール結果と自分の知識で、いま答えられる範囲を日本語で書いてください。\n'
                      + '結果が不十分だったなら、分かった範囲を示したうえで「ここまでは確認できた／ここからは未確認」と切り分けて伝えてください。'
                    : '現時点の知識で答えられる範囲を日本語で説明し、確証が持てない部分は「確認が必要です」と明示してください。'),
              } : {
                role: 'user',
                content:
                  '上記のツール実行結果をもとに回答してください。\n' +
                  'もし以下のような状況であれば、その旨を率直にユーザーに伝えてください:\n' +
                  '・必要なデータや情報が不足している → 何が足りないかを具体的に説明\n' +
                  '・モデルや機能の制約で予測/回答が困難 → なぜできないかを説明\n' +
                  '・ユーザーの質問が曖昧で複数の解釈ができる → どんな追加情報があれば答えられるかを質問\n' +
                  '・ツール結果が予想外/エラーだった → その内容を要約して説明\n' +
                  '推測や憶測で答えを作らず、分からないことは「分かりません」と正直に伝えてください。'
              }
            ];
            const retryRes = await fetchWithRetry('/v1/chat/completions', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                model: chatModel,
                messages: retryMessages,
                stream: true,
                stream_options: { include_usage: true },
                ...llamaCommonOptions,
                // 本番と同じ条件で引き直す (ここもツール結果を渡した回答なので)
                ...(relaxSamplers ? {
                  repeat_penalty: 1.0,
                  dry_multiplier: 0,
                  presence_penalty: 0,
                  frequency_penalty: 0,
                } : {}),
                // 空応答の一因は思考型モデルが思考だけで予算を使い切ること
                // (Qwen3系)。引き直しでは思考を止めて回答だけ書かせる
                chat_template_kwargs: { enable_thinking: false },
              }),
              signal: controller.signal,
            });
            if (retryRes.ok) {
              // 既存の応答をクリアしてから再ストリーム
              setMessages(prev => {
                const copy = [...prev];
                copy[copy.length - 1] = {
                  ...copy[copy.length - 1],
                  content: '',
                  thinking: '',
                };
                return copy;
              });
              await streamResponse(retryRes, contextInfo, searchQueries, { audios: generatedAudios, images: generatedImages, models: generatedModels }, retryMessages);

              // それでも空なら、固定メッセージにフォールバック
              const afterMsg = await peekLastMessage();
              const afterContent = (afterMsg?.content || '').trim();
              if (afterContent.length < 5) {
                console.log('[空応答救済] 再生成後も空 → 固定メッセージで通知');
                setMessages(prev => {
                  const copy = [...prev];
                  copy[copy.length - 1] = {
                    ...copy[copy.length - 1],
                    content:
                      '申し訳ありません、適切な回答を生成できませんでした。\n\n' +
                      'ツールの実行は完了しましたが、結果から確定的な回答を導き出せませんでした。\n' +
                      '考えられる原因:\n' +
                      '・必要なデータが不足している (該当する学習モデルやテーブルが無い等)\n' +
                      '・ご質問内容に対してモデルや機能の制約がある\n' +
                      '・ご質問が曖昧で、追加情報が必要\n\n' +
                      'もし具体的な目的をお聞かせいただければ、別のアプローチをご提案できるかもしれません。',
                  };
                  return copy;
                });
              }
            }
          }
        }

        // ─── ストリーミング最終応答後の救済処理 ───
        // Gemma系などが最終応答中に <|tool_call|> を出すケース
        // → 内容を抽出して手動でツール実行 → 再度ストリーミング応答
        const MAX_RECOVERY_TURNS = 2;
        for (let recoveryTurn = 0; recoveryTurn < MAX_RECOVERY_TURNS; recoveryTurn++) {
          // 最終応答に <|tool_call|> が残っているか確認
          const lastMsg = await peekLastMessage();
          if (!lastMsg || lastMsg.role !== 'assistant') break;
          const lastContent = lastMsg.content || '';
          // Gemma4の非対称トークン対応: <|tool_call> や <tool_call|> など、|の数がまちまちでもマッチ
          // パターン: <[|]?tool_call[|]?> ... <[/]?[|]?tool_call[|]?>
          const gemmaMatch = lastContent.match(/<\|?tool_call\|?>\s*call:\s*(\w+)\s*\{([\s\S]*?)\}\s*<\/?\|?tool_call\|?>/i);
          if (!gemmaMatch) {
            console.log('[救済処理] <|tool_call|>パターン未検出、ループ終了');
            break;
          }

          const fname = gemmaMatch[1];
          const argsBody = gemmaMatch[2];
          const args = {};
          // 引数値の囲み記号も非対称対応: <|"> や <"> でもOK
          const argRe = /(\w+)\s*:\s*<\|?"?\|?>\s*([\s\S]*?)\s*<\|?"?\|?>/g;
          let m;
          while ((m = argRe.exec(argsBody)) !== null) {
            args[m[1]] = m[2];
          }
          // 万一 <|"|> パターンが取れなかった場合のフォールバック: " で囲まれた値、生の値
          if (!args.query) {
            const simpleMatch = argsBody.match(/(\w+)\s*:\s*"?([^",}]+)"?/);
            if (simpleMatch) args[simpleMatch[1]] = simpleMatch[2].trim();
          }
          if (fname !== 'web_search' || !args.query) {
            console.log(`[救済処理] パース失敗: fname=${fname}, args=`, args);
            break;
          }

          console.log(`[最終応答中の<|tool_call|>検出] web_search("${args.query}") を実行`);

          // 検索を実行
          const query = args.query;
          searchQueries.push({ query: `Web検索: ${query}`, resultCount: null, type: 'web' });
          setMessages(prev => {
            const copy = [...prev];
            copy[copy.length - 1] = {
              ...copy[copy.length - 1],
              agentStatus: `🌐 追加Web検索「${query}」中...`,
              searchQueries: [...searchQueries],
            };
            return copy;
          });

          let webResults = [];
          try {
            const wsRes = await fetch(`/web-search?q=${encodeURIComponent(query)}&n=5`);
            if (wsRes.ok) {
              const wsData = await wsRes.json();
              webResults = wsData.results || [];
            }
          } catch (e) { console.warn('web-search error', e); }

          // 結果を会話履歴に追加
          const resultText = webResults.length > 0
            ? webResults.map((r, i) => `[${i + 1}] ${r.title}\n${r.url}\n${r.body || r.snippet || ''}`).join('\n\n')
            : '検索結果が見つかりませんでした。';

          // 前の不完全な応答を会話履歴から削除して、tool結果を追加
          // 注: assistantメッセージにtool_calls形式で追加するのではなく、systemの追記として渡す
          // (既にmaxTurns済みのため、追加検索結果を含めて再生成)
          apiMessages.push({
            role: 'system',
            content: `追加のWeb検索を実行しました（クエリ: ${query}）。以下の結果を参考に最終的な回答を作成してください:\n\n${resultText}\n\n重要: <|tool_call|>のような書式は使わず、自然な日本語で回答してください。`
          });

          searchQueries[searchQueries.length - 1].resultCount = webResults.length;

          // 既存の最終応答メッセージをクリアして再ストリーミング
          // (ragSources は引き継ぐ。作り直すと出典対応表が消えるため)
          setMessages(prev => {
            const copy = [...prev];
            copy[copy.length - 1] = {
              role: 'assistant', content: '', thinking: '',
              contexts: contextInfo,
              agentStatus: '回答生成中...',
              searchQueries: [...searchQueries],
              ragSources: copy[copy.length - 1]?.ragSources,
              ragSearched: copy[copy.length - 1]?.ragSearched,
            };
            return copy;
          });

          const retryRes = await fetchWithRetry('/v1/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: chatModel,
              messages: apiMessages,
              stream: true,
              stream_options: { include_usage: true },
              ...llamaCommonOptions,
              // llamaCommonOptions より後ろ: 最終応答と同じ条件でサンプラーを緩和する
              ...(relaxSamplers ? {
                repeat_penalty: 1.0,
                dry_multiplier: 0,
                presence_penalty: 0,
                frequency_penalty: 0,
              } : {}),
            }),
            signal: controller.signal,
          });

          if (!retryRes.ok) break;
          await streamResponse(retryRes, contextInfo, searchQueries, { audios: generatedAudios, images: generatedImages, models: generatedModels }, apiMessages);
          // 次のループで再度<|tool_call|>が出ていないかチェック
        }

      } else {
        // ─── 従来モード（always）: 常にRAG検索してプロンプト注入 ───
        const contexts = await retrieveContext(text);
        let fullSystemPrompt = systemPrompt;
        if (sp.math) fullSystemPrompt += '\n\n' + sp.math;
        if (contexts.length > 0) {
          const ctxText = contexts.map((c, i) => `[資料${i + 1}: ${c.docName}]\n${c.chunk}`).join('\n\n');
          fullSystemPrompt += `\n\n以下の参考資料に基づいて回答してください。資料に無い情報は推測であることを明示してください。\n\n${ctxText}`;
        }
        // ユーザー設定の役割（システムプロンプト先頭に置き、汎用ルールより優先させる）
        fullSystemPrompt = applyRolePrompt(fullSystemPrompt, chatRole);

        const sentMessages = [{ role: 'system', content: fullSystemPrompt }, ...history];

        // 🌩️ トグルON: 資料の注入までは同じで、回答だけ外部LLMに書かせる (agentic 経路と同じ扱い)
        if (cloudLlmEnabled && cloudLlmStatus?.enabled && confirmCloudSend()) {
          const cloudCtx = contexts.length > 0 ? contexts : null;
          setMessages(prev => [...prev, { role: 'assistant', content: '', thinking: '', contexts: cloudCtx }]);
          const cloudIdx = (await peekMessages()).length - 1;
          // 従来モードは資料を system に直接注入している。send 以外では資料を外し、
          // 「参考資料」マーカー付きの別メッセージにして (abstract の材料にしつつ) 伏せる
          let cloudMessages = sentMessages;
          if ((cloudLlmStatus.ragPolicy || 'redact') !== 'send') {
            cloudMessages = [{ role: 'system', content: buildCloudSystemPrompt() }];
            if (contexts.length > 0) {
              const ctxText = contexts.map((c, i) => `[資料${i + 1}: ${c.docName}]\n${c.chunk}`).join('\n\n');
              cloudMessages.push({ role: 'system', content: '【参考資料 (ローカルの検索結果)】\n' + ctxText });
            }
            cloudMessages.push(...history);
          }
          await runCloudAnswer({ idx: cloudIdx, requestMessages: cloudMessages, reason: 'toggle', controller });
          return;
        }

        const res = await fetchWithRetry('/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: chatModel,
            messages: sentMessages,
            stream: true,
            stream_options: { include_usage: true },
            ...llamaCommonOptions,
            // llamaCommonOptions より後ろ: 最終応答では繰り返しペナルティを外す
            // (relaxSamplersAlways。理由は agentic 経路の relaxSamplers のコメント参照)
            ...(appConfig.relaxSamplersAlways !== false ? {
              repeat_penalty: 1.0,
              dry_multiplier: 0,
              presence_penalty: 0,
              frequency_penalty: 0,
            } : {}),
          }),
          signal: controller.signal,
        });

        if (!res.ok) throw new Error(`API Error: ${res.status}`);

        const contextInfo = contexts.length > 0 ? contexts : null;
        setMessages(prev => [...prev, { role: 'assistant', content: '', thinking: '', contexts: contextInfo }]);
        await streamResponse(res, contextInfo, null, undefined, sentMessages);

        // 思考のみで終わった場合の引き直し (ツール経路と同じ救済)
        {
          const lastMsg = await peekLastMessage();
          if (lastMsg?.thinkingOnly && (lastMsg.rescueFailed || lastMsg.lengthCapped)
              && !lastMsg.ctxExhausted && !lastMsg.loopDetected) {
            await retryFinalWithoutThinking({
              baseMessages: sentMessages,
              contextInfo,
              searchQueries: null,
              genMedia: undefined,
              requestBody: {
                model: chatModel,
                ...llamaCommonOptions,
                ...(appConfig.relaxSamplersAlways !== false ? {
                  repeat_penalty: 1.0,
                  dry_multiplier: 0,
                  presence_penalty: 0,
                  frequency_penalty: 0,
                } : {}),
              },
              controller,
            });
          }
        }
      }

      // ─── 外部LLMへの自動エスカレーション ───
      // ここまでの救済 (思考のみ/空応答の引き直し) でも限界の印が残っていれば、
      // cloudLlm.autoEscalate の設定に従って外部LLMに聞き直す
      await maybeAutoEscalate(controller);
    } catch (e) {
      if (e.name === 'AbortError') {
        // 停止ボタンで中断
        // 最後のメッセージの agentStatus をクリア（途中で止めた場合）
        setMessages(prev => {
          if (prev.length === 0) return prev;
          const copy = [...prev];
          const last = copy[copy.length - 1];
          if (last.role === 'assistant') {
            copy[copy.length - 1] = { ...last, agentStatus: null };
          }
          return copy;
        });
      } else {
        // ツール判断中・ストリーミング中などにエラーが起きた場合、
        // agentStatus が残ってしまうとUIが「ツール判断中...」のまま固まる。
        // エラーメッセージをチャットに表示し、agentStatus は解除する。
        setMessages(prev => {
          if (prev.length === 0) return prev;
          const copy = [...prev];
          const last = copy[copy.length - 1];
          if (last.role === 'assistant') {
            copy[copy.length - 1] = {
              ...last,
              agentStatus: null,
              // content が空ならエラー内容を入れる、既に何か出力されてれば追記
              content: last.content
                ? last.content + `\n\n⚠️ エラー: ${e.message}`
                : `⚠️ エラーが発生しました: ${e.message}\n\nもう一度お試しいただくか、サーバーログを確認してください。`,
            };
          }
          return copy;
        });
        setError(e.message);
        // ローカル推論のエラー (llama-server 停止・タイムアウト等) も外部LLMへの引き金にできる
        try { await maybeEscalateAfterError(controller); } catch {}
      }
    } finally {
      finishGeneration(controller);
    }
  }

  // ─── 会話履歴の要約（コンパクション本体） ───
  // 自動コンパクション（閾値超過時）と、手動の「コンテキストを圧縮」ボタンの両方から使う。
  // target = 要約対象のメッセージ配列、prevSummary = 既存の要約（あれば統合する）
  // 戻り値は要約本文（空文字なら失敗扱い）
  //
  // 「要約結果が空でした」になる2大原因への対策を入れてある:
  //   1. 思考型モデル (Qwen3系) が <think> 内の思考だけで summaryMaxTokens を
  //      使い切り、<think> 除去後に何も残らない
  //      → enable_thinking=false で思考を止める (ツール判断フェーズと同じ対処)。
  //        それでも空なら予算を増やして1回だけ引き直す
  //   2. 圧縮を使うのはコンテキストが埋まった時なので、対象の会話全文を1回の
  //      要約リクエストに詰めると n_ctx を圧迫し、生成余地が無くなって空になる
  //      → 対象をチャンクへ分割し、「前回要約 + 続きの会話 → 統合要約」の
  //        既存の統合形式で順次要約する
  async function requestConversationSummary(target, prevSummary, signal) {
    const cc = appConfig.contextCompaction || {};
    const summaryMax = cc.summaryMaxTokens ?? 1024;
    const compactSystem = 'あなたは会話履歴の要約担当です。以下の会話を、続きの会話でモデルが文脈として使うための要約にまとめてください。\n'
      + '- 事実・決定事項・数値・固有名詞・ファイル名・コードの要点は正確に残す\n'
      + '- ユーザーの目的と、未解決の課題・宿題を明記する\n'
      + '- 挨拶や相づちなど冗長な部分は省く\n'
      + '- 800字程度の日本語で、箇条書き中心でまとめる\n'
      + '- 要約本文のみを出力する（前置きや説明は不要）';

    // 1回の要約LLM呼び出し
    const callSummarizer = async (compactUser, maxTokens) => {
      const sumRes = await fetchWithRetry('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: chatModel,
          messages: [
            { role: 'system', content: compactSystem },
            { role: 'user', content: compactUser },
          ],
          stream: false,
          temperature: 0.2,
          max_tokens: maxTokens,
          cache_prompt: true,
          // 要約は機械的な作業で思考は不要。思考型モデルが思考だけで予算を
          // 使い切って空要約になるのを防ぐ (効かないモデルでも害はない)
          chat_template_kwargs: { enable_thinking: false },
        }),
        signal,
      });
      if (!sumRes.ok) throw new Error(`API Error: ${sumRes.status}`);
      const sumData = await sumRes.json();
      return String(sumData.choices?.[0]?.message?.content || '')
        .replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').trim();
    };

    // 対象をチャンクへ分割。1リクエストに入れる会話は
    // 「n_ctx - 要約出力予算 - 前回要約と指示のぶん (概算 summaryMax + 600tok)」まで
    const ctxTok = numCtx > 0 ? numCtx : 8192;
    const chunkBudgetTok = Math.max(1500, ctxTok - summaryMax * 2 - 600);
    const texts = target.map(m =>
      `[${m.role === 'user' ? 'ユーザー' : 'アシスタント'}] ${resolveStaleSourceKeys(m)}`
    );
    const chunks = chunkTextsForSummary(texts, chunkBudgetTok);
    if (chunks.length > 1) {
      console.log(`[コンパクション] 対象が大きいため ${chunks.length} チャンクに分割して順次要約します (1チャンク≈${chunkBudgetTok}tok)`);
    }

    let summary = (prevSummary || '').trim();
    for (let i = 0; i < chunks.length; i++) {
      if (chunks.length > 1) {
        setLoadingMessage(`会話を要約してコンテキストを圧縮中... (${i + 1}/${chunks.length})`);
      }
      const convoText = chunks[i].join('\n\n');
      const compactUser = (summary
        ? `これまでの要約:\n${summary}\n\n上記の要約の続きの会話:\n${convoText}\n\n要約と続きの会話を統合した新しい要約を作成してください。`
        : convoText);
      let out = await callSummarizer(compactUser, summaryMax);
      if (!out) {
        // enable_thinking が効かないモデルで思考が予算を食い潰した場合など。
        // 予算を増やして1回だけ引き直す
        console.warn(`[コンパクション] 要約が空 → max_tokens を ${summaryMax} → ${summaryMax * 3} に増やして引き直します`);
        out = await callSummarizer(compactUser, summaryMax * 3);
      }
      if (!out) return '';   // 失敗扱い (自動: 今回は未圧縮で送信 / 手動: エラー表示)
      summary = out;
    }
    return summary;
  }

  // ─── 手動コンテキスト圧縮（「コンテキストを圧縮」ボタン） ───
  // コンテキスト不足で生成が途中で止まったとき、ユーザー操作で会話履歴を要約して
  // 圧縮マーカーを挿入する。以降のターンはマーカー以前の原文ではなく要約が送られる
  async function compactContextNow() {
    if (isLoading) return;
    const cc = appConfig.contextCompaction || {};
    const keepRecent = Math.max(2, cc.keepRecent ?? 4);
    const cur = await peekMessages();
    // 直近の圧縮マーカー以降が今回の圧縮対象
    let markerIdx = -1;
    for (let i = cur.length - 1; i >= 0; i--) {
      if (cur[i].role === 'compaction') { markerIdx = i; break; }
    }
    const prevSummary = markerIdx >= 0 ? cur[markerIdx].content : '';
    const liveStart = markerIdx + 1;
    const target = cur.slice(liveStart, Math.max(liveStart, cur.length - keepRecent))
      .filter(m => (m.role === 'user' || m.role === 'assistant') && resolveStaleSourceKeys(m));
    if (target.length < 2) {
      setError(`圧縮できる会話がありません（直近${keepRecent}件は原文のまま残す設定のため、対象が2件未満です）。`
        + 'この場合はコンテキストを消費しているのが会話履歴ではないので、'
        + 'config の ragTopK / ragNeighborChunks を下げるか、モデルの ctx を大きくしてください。');
      return;
    }
    setIsLoading(true);
    setLoadingMessage('会話を要約してコンテキストを圧縮中...');
    const ctrl = new AbortController();
    ctrl.settleOnStop = false;   // 応答の生成ではないので、停止しても「中断された応答」にしない
    abortRef.current = ctrl;
    try {
      const newSummary = await requestConversationSummary(target, prevSummary, ctrl.signal);
      if (!newSummary) throw new Error('要約結果が空でした');
      setMessages(prev => {
        const cut = prev.length - keepRecent;
        if (cut < 0) return prev;
        // 圧縮できたので、コンテキスト不足の警告は解除する
        const cleared = prev.map(m => (m.ctxExhausted ? { ...m, ctxExhausted: false } : m));
        return [...cleared.slice(0, cut), { role: 'compaction', content: newSummary }, ...cleared.slice(cut)];
      });
      markChatDirty();
      console.log(`[手動圧縮] 完了: ${target.length}件 → 要約${newSummary.length}文字`);
    } catch (e) {
      if (e.name !== 'AbortError') setError(`コンテキスト圧縮に失敗しました: ${e.message}`);
    } finally {
      if (finishGeneration(ctrl)) setLoadingMessage('');
    }
  }

  // 送信メッセージ列からプロンプトの内訳（システムプロンプト/会話メッセージ/ツール）を
  // 文字数ベースで見積もる。llama-server の usage は prompt_tokens の合計しか返さないため、
  // この見積もり比率で実測値を按分して内訳表示に使う（コンパクションの estTok と同じ
  // 2字≒1トークンの概算。厳密なトークナイズではない）
  function estimatePromptBreakdown(msgs) {
    const est = (s) => Math.ceil(String(s || '').length / 2);
    const bd = { system: 0, messages: 0, tools: 0 };
    for (const m of (msgs || [])) {
      let n = 0;
      if (typeof m.content === 'string') {
        n = est(m.content);
      } else if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part.type === 'text') n += est(part.text);
          else if (part.type === 'image_url') n += 800;  // 画像1枚の概算（コンパクション見積もりと同値）
        }
      }
      if (m.tool_calls) n += est(JSON.stringify(m.tool_calls));
      if (m.role === 'tool' || m.tool_calls) bd.tools += n;
      else if (m.role === 'system') bd.system += n;
      else bd.messages += n;
    }
    return bd;
  }

  // ─── ストリーミング応答の共通処理 ───
  // sentMessages: このリクエストで実際に送ったメッセージ列。渡すと usage の
  // prompt_tokens を「システム/メッセージ/ツール」に按分した内訳が tokenInfo に付く
  async function streamResponse(res, contextInfo, searchQueries, genMedia, sentMessages) {
    // 日本語で聞かれた時だけ「先頭の英語ブロック = 漏れた思考」を疑う。
    // 英語で質問された場合は英語で答えるのが正しいので判定しない
    const expectJapanese = HAS_JA_RE.test(lastUserTextRef.current || '');
    // genMedia = { audios: [{url,text}], images: [{url,prompt}] } | undefined
    // ツールが実際に生成したメディアの本物URL。LLMがマーカーのファイル名を
    // 改変して出力しても、最終応答でこの実URLに上書き・補完して正しく描画する。
    function fixGenMarkers(content) {
      if (!genMedia) return content;
      const audios = genMedia.audios || [];
      const images = genMedia.images || [];
      const models = genMedia.models || [];
      if (audios.length === 0 && images.length === 0 && models.length === 0) return content;
      let out = content || '';
      // 1) 既存マーカーのURLを実URLで順番に上書き（余分な捏造マーカーは削除）
      let ai = 0;
      out = out.replace(/\[\[gen_audio:[^\]]*\]\]/g, () => {
        if (ai >= audios.length) return '';
        const a = audios[ai++];
        return `[[gen_audio:${a.url}|${encodeURIComponent(a.text || '')}]]`;
      });
      let ii = 0;
      out = out.replace(/\[\[gen_image:[^\]]*\]\]/g, () => {
        if (ii >= images.length) return '';
        const im = images[ii++];
        return `[[gen_image:${im.url}|${encodeURIComponent(im.prompt || '')}]]`;
      });
      let mi = 0;
      out = out.replace(/\[\[gen_model:[^\]]*\]\]/g, () => {
        if (mi >= models.length) return '';
        return modelMarker(models[mi++]);
      });
      // 2) LLMがマーカーを出さなかった分を末尾に補完
      for (; mi < models.length; mi++) {
        out += `\n\n${modelMarker(models[mi])}`;
      }
      for (; ai < audios.length; ai++) {
        out += `\n\n[[gen_audio:${audios[ai].url}|${encodeURIComponent(audios[ai].text || '')}]]`;
      }
      for (; ii < images.length; ii++) {
        out += `\n\n[[gen_image:${images[ii].url}|${encodeURIComponent(images[ii].prompt || '')}]]`;
      }
      return out;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let assistantContent = '';
    let assistantThinking = '';
    let tokenInfo = null;
    let buffer = '';  // SSE分割行のバッファ
    let firstTokenTime = 0;
    const startTime = Date.now();
    // ループ検出用（詳細は findTailRepetition のコメント参照）
    let loopDetected = false;
    // max_tokens に達して途中で切れたか。黙って切れると「なぜか話が途切れる」
    // としか見えず、原因(出力上限)にも復帰手段(続きを生成)にも辿り着けない
    let lengthCapped = false;
    const LOOP_CHECK_STRIDE = 100;   // 何文字進むごとに調べるか
    const LOOP_TAIL_SIZE = 1600;     // 末尾何文字を対象にするか（段落単位のループも入る長さ）
    let lastCheckedLen = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // SSE: 各イベントは "\n\n" で区切られる、各行は "data: ..." または ": comment"
      const events = buffer.split('\n\n');
      buffer = events.pop() || '';  // 最後の不完全なイベントは次のループで処理

      for (const event of events) {
        const dataLines = event.split('\n')
          .filter(l => l.startsWith('data: '))
          .map(l => l.slice(6));
        if (dataLines.length === 0) continue;
        const dataStr = dataLines.join('\n');
        if (dataStr === '[DONE]') continue;

        try {
          const json = JSON.parse(dataStr);

          // OpenAI互換: { choices: [{ delta: { content, reasoning_content, tool_calls } }] }
          const delta = json.choices?.[0]?.delta || {};
          // 最終チャンクに finish_reason が載る。'length' = max_tokens で打ち切り
          if (json.choices?.[0]?.finish_reason === 'length') lengthCapped = true;
          // llama.cppは reasoning_content (DeepSeek/QwQ系) をthinking扱い
          if (delta.reasoning_content) assistantThinking += delta.reasoning_content;
          if (delta.content) {
            if (!firstTokenTime) firstTokenTime = Date.now();
            assistantContent += delta.content;
          }

          // usageは最終チャンクで来る（stream_options.include_usage: trueの時）
          if (json.usage) {
            tokenInfo = {
              promptTokens: json.usage.prompt_tokens || 0,
              completionTokens: json.usage.completion_tokens || 0,
            };
            // 送信内容が分かる場合は、実測 prompt_tokens を文字数見積もりの比率で
            // 「システム/メッセージ/ツール」に按分する（表示用の概算）
            if (sentMessages && tokenInfo.promptTokens > 0) {
              const bd = estimatePromptBreakdown(sentMessages);
              const estTotal = bd.system + bd.messages + bd.tools;
              if (estTotal > 0) {
                const scale = tokenInfo.promptTokens / estTotal;
                tokenInfo.systemTokens = Math.round(bd.system * scale);
                tokenInfo.toolTokens = Math.round(bd.tools * scale);
                // 丸め誤差は最大成分のメッセージ側に寄せ、合計を実測値に一致させる
                tokenInfo.messageTokens = Math.max(0,
                  tokenInfo.promptTokens - tokenInfo.systemTokens - tokenInfo.toolTokens);
              }
            }
            // トークン速度の計算（最初のトークンから最終までの実時間ベース）
            const evalMs = Date.now() - (firstTokenTime || startTime);
            if (json.usage.completion_tokens > 0 && evalMs > 0) {
              const hist = tokenHistoryRef.current;
              hist.push({ tokens: json.usage.completion_tokens, durationNs: evalMs * 1e6 });
              const win = appConfig.tokenAvgWindow || 2000;
              let totalTok = hist.reduce((s, h) => s + h.tokens, 0);
              while (hist.length > 1 && totalTok > win) {
                totalTok -= hist[0].tokens;
                hist.shift();
              }
              const totalNs = hist.reduce((s, h) => s + h.durationNs, 0);
              setTokenSpeed({
                tokPerSec: totalNs > 0 ? (totalTok / (totalNs / 1e9)) : 0,
                totalTokens: totalTok,
                samples: hist.length,
              });
            }
          }

          // ─── 暴走ループ検出 ───
          // コードブロック (```) の中は判定しない。ファイルの内容やログを引用している
          // 最中は同じ行が並ぶのが当たり前で、そこで打ち切ると
          // 「ファイルを読み込んだのに内容が表示される前に止まる」ことになる。
          const fullText = assistantThinking + assistantContent;
          if (fullText.length - lastCheckedLen >= LOOP_CHECK_STRIDE) {
            lastCheckedLen = fullText.length;
            const insideCodeBlock = ((fullText.match(/```/g) || []).length % 2) === 1;
            if (!insideCodeBlock) {
              const tail = fullText.slice(-LOOP_TAIL_SIZE).replace(/[ \t]+/g, ' ');
              const period = findTailRepetition(tail);
              if (period > 0) {
                console.log(`[ループ検出] 末尾が周期${period}文字で繰り返し:`,
                  JSON.stringify(tail.slice(-period)).slice(0, 80));
                loopDetected = true;
                if (abortRef.current) abortRef.current.abort();
                break;
              }
              // 完全一致でなくても、ほぼ同じ長い段落が3つ連続していたらループ
              // (言い回しを変えながら同じ検討を繰り返すパターンの検出)
              if (findSimilarParagraphLoop(tail)) {
                console.log('[ループ検出] ほぼ同一の段落が連続 (類似度ベース)');
                loopDetected = true;
                if (abortRef.current) abortRef.current.abort();
                break;
              }
            }
          }

          // <think>タグでthinkingが入る場合のフォールバック処理（プロンプトテンプレ依存）
          let displayContent = assistantContent;
          let displayThinking = assistantThinking;
          const thinkMatch = assistantContent.match(/^<think>([\s\S]*?)(<\/think>)?([\s\S]*)$/);
          if (thinkMatch) {
            const tagThinking = thinkMatch[1] || '';
            const closed = !!thinkMatch[2];
            const afterThink = thinkMatch[3] || '';
            displayThinking = (assistantThinking + tagThinking).trim();
            displayContent = closed ? afterThink.trim() : '';
          }

          // ─── 英語独白パターンの検出 & 退避 ───
          // Qwen3.6 35B-A3B[MoE] 等で <think> タグなしで AI の自己独白が
          // 最終応答に混入する現象への対処
          // 例: "I will write it now. I will not mention the date. ..."
          //     "The user's query is short. I will keep the answer short."
          // 検出した独白パターンの行を thinking 領域に移動
          if (displayContent && /\bI (will|need to|should|am going to|must|won't|don't|'ll|'m|tried|used)\b|\bThe user('s| is| wants| needs| asked)\b|\bMy (answer|response|reply|task)\b|\bLet me\b|\bThe (first|second|third|next|last|previous|original|exact) (ID|id|call|result|attempt|query|search|one)\b/.test(displayContent)) {
            const lines = displayContent.split(/\n+/);
            const reasoningLines = [];
            const cleanLines = [];
            // 既知の自己独白パターン (英語、AI の内省)
            const reasoningPatterns = [
              /^\s*I (will|won't|'ll|need to|should|am going to|must|don't|do not|'m going|'m not)/i,
              /^\s*The user('s| is| wants| needs| asked| said)/i,
              /^\s*My (answer|response|reply|task|goal|plan) (is|will|should|must)/i,
              /^\s*This (sounds|looks|seems|is) (good|fine|correct|right|nice|okay|ok)/i,
              /^\s*I'?ll? (just |now |proceed|make sure|keep|write|output|respond|answer)/i,
              /^\s*(Okay|OK|Alright|So|Now|Let me)\s*,?\s+I\b/i,
              /^\s*(Okay|OK|Alright)\s*,?\s+(the|so|let|now)\b/i,
              /^\s*Let me\b/i,
              /^\s*The response will be /i,
              /^\s*I (need|want|have) to /i,
              // ツール呼び出しをやり直そうとする独白 (ID の写し間違い等で発生)
              // 「The first ID might be...」のようなツール呼び出しに関する独白のみ。
              // 「The first point is...」のような普通の回答を消さないよう名詞を限定する
              /^\s*The (first|second|third|next|last|previous|original|exact) (ID|id|call|result|attempt|query|search|one)\b/i,
              /^\s*(Maybe|Perhaps) (I|the|that|it|this)\b/i,
              /^\s*I (tried|used|got|see that|think the|believe the|notice|found that)\b/i,
              /^\s*(That|It) (didn't|did not|doesn't|does not) (work|match|exist)/i,
            ];
            for (const line of lines) {
              const isReasoning = reasoningPatterns.some(p => p.test(line));
              if (isReasoning) {
                reasoningLines.push(line);
              } else {
                cleanLines.push(line);
              }
            }
            if (reasoningLines.length > 0) {
              displayThinking = (displayThinking ? displayThinking + '\n' : '') + reasoningLines.join('\n');
              displayContent = cleanLines.join('\n').trim();
            }
          }

          // ─── 印なしで漏れた「計画メモ」ブロックの退避 ───
          // 上の行単位パターンは文単位の独白しか拾えない。見出し+箇条書きの
          // 計画メモ (2. Deconstruct Request: …) は1行も一致せず素通りするため、
          // 「日本語で聞かれたのに先頭が英語の塊」という構造で切り出す
          const leaked = splitLeakedReasoning(displayContent, expectJapanese);
          if (leaked) {
            displayThinking = (displayThinking ? displayThinking + '\n' : '') + leaked.reasoning;
            displayContent = leaked.answer;
          }

          setMessages(prev => {
            const copy = [...prev];
            copy[copy.length - 1] = {
              ...copy[copy.length - 1],  // 既存フィールド (generatedImages 等) を保持
              role: 'assistant',
              content: displayContent,
              thinking: displayThinking,
              contexts: contextInfo,
              searchQueries: searchQueries,
              agentStatus: loopDetected
                ? '⚠️ 思考ループを検出しました。「続きを生成」ボタンで回答を要求できます。'
                : (lengthCapped
                  ? '✂️ 最大出力トークンに達したため途中で終了しました。「続きを生成」で続きを書かせられます（config の chatMaxTokens / agentContext.largePredict で上限を変更できます）。'
                  : null),
              tokenInfo: tokenInfo,
              loopDetected: loopDetected,
              lengthCapped: lengthCapped,
            };
            return copy;
          });
        } catch (e) {
          console.warn('SSE parse error:', e, dataStr.slice(0, 100));
        }
      }
      if (loopDetected) break;
    }

    // ─── コンテキスト不足の判定 ───
    // 生成が途中で切れる原因のうち、ユーザーが自分で対処できるのは「コンテキストが
    // 埋まった」ケース。黙って切れると原因も復帰手段も分からないため明示的に知らせる。
    // 判定は2経路:
    //   1) usage が届いた場合  … 入力(+生成)が上限に達していれば不足
    //   2) usage が届かず切れた場合 … llama-server がコンテキスト超過で応答を
    //      打ち切ると最終チャンクごと来ないので、送信プロンプトの見積もりで判断する
    let ctxExhausted = false;
    let ctxErrorDetail = '';
    if (numCtx > 0) {
      let promptTok = 0;
      let toolTok = 0;
      const measured = !!tokenInfo;
      if (tokenInfo) {
        promptTok = tokenInfo.promptTokens || 0;
        toolTok = tokenInfo.toolTokens || 0;
      } else if (sentMessages) {
        const bd = estimatePromptBreakdown(sentMessages);
        promptTok = bd.system + bd.messages + bd.tools;
        toolTok = bd.tools;
      }
      const totalTok = promptTok + (tokenInfo ? (tokenInfo.completionTokens || 0) : 0);
      const brokeOff = !tokenInfo && !!assistantContent;   // usage が来ないまま切れた
      // 上限近くでも正常に書き終えた回答を「途中で終了」と誤って警告しないよう、
      // 実際に打ち切られた証拠 (finish_reason=length / usage欠落) がある場合に限る。
      // ただしプロンプト自体が上限超過なら、完走して見えても内容は切り捨てられている
      if (promptTok > 0 && (
        promptTok >= numCtx                                     // プロンプトだけで上限超過
        || (lengthCapped && totalTok >= numCtx * 0.97)          // 使い切って打ち切られた
        || (brokeOff && promptTok >= numCtx * 0.9)              // 上限間際で異常終了
      )) {
        ctxExhausted = true;
        const fmt = (v) => Math.round(v).toLocaleString();
        // 何がコンテキストを食っているかで打つ手が変わるので、内訳から助言を変える。
        // 検索結果が大半なら会話を圧縮しても効かない（ツール結果は毎ターン作り直されるため）
        const toolHeavy = toolTok > promptTok * 0.5;
        ctxErrorDetail = `入力 ${fmt(promptTok)} トークン / コンテキスト上限 ${fmt(numCtx)} トークン`
          + (measured ? '' : '（概算）')
          + 'に達したため、回答が途中で終了しました。'
          + (toolHeavy
            ? `\n検索結果がコンテキストの大半（約${fmt(toolTok)}トークン）を占めています。`
              + '会話の圧縮では減らないため、config.json の ragTopK / ragNeighborChunks を'
              + '下げるか、モデルの ctx を大きくしてください。'
            : '\n過去の会話を圧縮すると空きができ、続きを生成できます。');
        console.warn(`[コンテキスト不足] ${ctxErrorDetail.replace(/\n/g, ' ')}`);
      }
    }
    if (ctxExhausted) {
      setMessages(prev => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (last && last.role === 'assistant') {
          // agentStatus の「最大出力トークンに達した」案内は原因が違うので消す
          copy[copy.length - 1] = { ...last, agentStatus: null, ctxExhausted: true, ctxErrorDetail };
        }
        return copy;
      });
    }

    // ─── ストリーミング完了後の救済処理 ───
    // <think>タグが閉じられないまま終わった場合、または reasoning_content だけで content が空の場合
    // → thinking内容を解析:
    //   1. 独白行と通常テキスト行を分離
    //   2. 通常テキスト行があれば、それを本文に昇格
    //   3. 全部独白なら、固定メッセージにフォールバック
    setMessages(prev => {
      const copy = [...prev];
      const last = copy[copy.length - 1];
      if (last && last.role === 'assistant' && !last.content && last.thinking) {
        const thinkingLines = last.thinking.split(/\n+/);
        const reasoningPatterns = [
          /^\s*I (will|won't|'ll|need to|should|am going to|must|don't|do not|'m going|'m not)/i,
          /^\s*The user('s| is| wants| needs| asked| said)/i,
          /^\s*My (answer|response|reply|task|goal|plan) /i,
          /^\s*This (sounds|looks|seems|is) (good|fine|correct|right|nice|okay|ok)/i,
          /^\s*I'?ll? (just |now |proceed|make sure|keep|write|output|respond|answer)/i,
          /^\s*(Okay|OK|Alright|So|Now|Let me)\s*,?\s+I\b/i,
          /^\s*Let me (think|consider|check|analyze|see|write|now|just)/i,
          /^\s*The response (will|is) /i,
          /^\s*I (need|want|have) to /i,
        ];
        // 独白でない行 (実応答候補) を抽出。
        // 日本語で聞かれている場合、日本語を含まない行は回答本文ではない
        // (計画メモは英語の見出し+箇条書きで、上のパターンには一致しないため、
        //  ここで弾かないと思考がそのまま本文に昇格してしまう)
        const isReasoningLine = (trimmed) =>
          reasoningPatterns.some(p => p.test(trimmed))
          || (expectJapanese && !HAS_JA_RE.test(trimmed));
        const realAnswerLines = thinkingLines.filter(l => {
          const trimmed = l.trim();
          if (!trimmed) return false;
          return !isReasoningLine(trimmed);
        });
        const reasoningLines = thinkingLines.filter(l => {
          const trimmed = l.trim();
          if (!trimmed) return false;
          return isReasoningLine(trimmed);
        });

        if (realAnswerLines.length > 0) {
          // 実応答候補がある → それを本文に昇格、独白は thinking 領域に残す
          console.warn(`[救済] thinking から実応答 ${realAnswerLines.length}行 を抽出して昇格 (独白 ${reasoningLines.length}行 は thinking 領域へ)`);
          copy[copy.length - 1] = {
            ...last,
            content: realAnswerLines.join('\n').trim(),
            thinking: reasoningLines.join('\n').trim(),
            // 昇格で凌いだ印。打ち切りも重なっている場合は呼び出し元が
            // 「思考なしで引き直し」(retryFinalWithoutThinking) を行う
            thinkingOnly: true,
          };
        } else {
          // 全部独白 → 固定メッセージ (呼び出し元の引き直しが成功すれば上書きされる)
          console.warn(`[救済] thinkingが完全に独白 (${reasoningLines.length}行)、固定メッセージで応答`);
          copy[copy.length - 1] = {
            ...last,
            content: '申し訳ありません、適切な応答を生成できませんでした。もう一度質問していただけますか?',
            // thinking は残しておく (デバッグ用、ユーザーが展開すれば見える)
            thinkingOnly: true,
            rescueFailed: true,
          };
        }
      }
      return copy;
    });

    // 日本語で聞かれたのに本文に日本語が1文字も無いまま max_tokens で切れた場合も
    // 「思考のみで終わった」扱いにする。テンプレートによっては思考が content 側に
    // 流れ込み、splitLeakedReasoning の目印 (計画メモの見出し等) に一致しない
    // 自由文の思考 (出典キーの検討など) が途中で切れてそのまま本文になるため
    if (lengthCapped && expectJapanese) {
      setMessages(prev => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (last && last.role === 'assistant') {
          const c = (last.content || '').trim();
          if (c && !HAS_JA_RE.test(c)) {
            copy[copy.length - 1] = { ...last, thinkingOnly: true };
          }
        }
        return copy;
      });
    }

    // ─── 生成メディアのマーカーを実URLで確定 ───
    // LLMが [[gen_audio:...]]/[[gen_image:...]] のファイル名を改変・捏造して
    // 出力することがあるため、ツールが実際に返したURLでマーカーを上書き・補完する。
    if (genMedia && ((genMedia.audios && genMedia.audios.length) || (genMedia.images && genMedia.images.length)
        || (genMedia.models && genMedia.models.length))) {
      setMessages(prev => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (last && last.role === 'assistant') {
          copy[copy.length - 1] = { ...last, content: fixGenMarkers(last.content || '') };
        }
        return copy;
      });
    }
  }

  // ─── 思考のみで終わった最終応答の引き直し ───
  // Qwen3 等の思考型モデルが、出典キーの検討などの思考だけで max_tokens を使い切り、
  // 回答本文に到達しないまま終わることがある (ユーザーには「思考中で停止した」ように
  // 見える)。ツール判断フェーズと同じ対処 (chat_template_kwargs.enable_thinking=false)
  // で思考を止め、回答だけを書かせて1回だけ引き直す。
  // 呼び出し条件は呼び出し元で判定: 最後のメッセージに thinkingOnly が立っていて、
  // かつ rescueFailed (完全に独白) or lengthCapped (思考の途中で打ち切り) の時。
  // ctxExhausted (入力自体が上限超過 → 引き直しても同じ) と loopDetected
  // (controller が abort 済み) の時は呼ばないこと。
  async function retryFinalWithoutThinking({ baseMessages, contextInfo, searchQueries, genMedia, requestBody, controller }) {
    const retryMessages = [
      ...baseMessages,
      {
        role: 'user',
        content:
          '先ほどの応答は思考 (検討過程) だけで終わってしまい、回答が届いていません。\n'
          + '思考・計画・出典キーの検討過程は書かず、最終回答だけを日本語で書いてください。',
      },
    ];
    console.warn('[思考のみ救済] 思考だけで終了 → enable_thinking=false で回答のみを引き直します');
    setMessages(prev => {
      const copy = [...prev];
      const last = copy[copy.length - 1];
      if (last && last.role === 'assistant') {
        copy[copy.length - 1] = {
          ...last,
          content: '',
          agentStatus: '🧠 思考のみで終了したため、思考を止めて回答を生成し直しています...',
          // 前回の終了状態を引き継ぐと引き直し後の表示・判定が汚れるためクリア
          thinkingOnly: false,
          rescueFailed: false,
          lengthCapped: false,
        };
      }
      return copy;
    });
    try {
      const res = await fetchWithRetry('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...requestBody,
          messages: retryMessages,
          stream: true,
          stream_options: { include_usage: true },
          // ツール判断フェーズと同じ: 思考型モデルの思考を明示的に無効化
          // (効かないモデルでも害はない。judgeBudget まわりのコメント参照)
          chat_template_kwargs: { enable_thinking: false },
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        console.warn(`[思考のみ救済] 引き直し失敗: HTTP ${res.status}`);
        return false;
      }
      await streamResponse(res, contextInfo, searchQueries, genMedia, retryMessages);
      return true;
    } catch (e) {
      if (e.name !== 'AbortError') console.warn('[思考のみ救済] 引き直し失敗:', e.message);
      return false;
    }
  }

  // ─── ファイルハンドリング ───
  function handleFiles(files) {
    // FileList / Array / 配列風オブジェクト どれでも受け付ける
    const fileArray = Array.from(files || []);
    for (const file of fileArray) {
      if (!file || typeof file.type !== 'string') continue;
      if (file.type.startsWith('image/')) {
        const reader = new FileReader();
        reader.onload = (e) => {
          const dataUrl = e.target.result;
          const base64 = dataUrl.split(',')[1];
          setChatImages(prev => [...prev, { name: file.name, base64, preview: dataUrl }]);
        };
        reader.readAsDataURL(file);
      } else if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
        // PDF: PDF.js でテキスト抽出してから RAG に登録
        // OCR済みのPDF (テキストレイヤー付き) なら正しく抽出できる。
        // 大きいPDFはページ単位で処理されるのでメモリ効率も良い。
        (async () => {
          try {
            setLoadingMessage(`PDFを解析中: ${file.name}`);
            const text = await extractPdfText(file, (cur, total) => {
              setLoadingMessage(`PDFを解析中: ${file.name} (${cur}/${total}ページ)`);
            });
            setLoadingMessage('');
            addDocument(file.name, text);
          } catch (e) {
            setLoadingMessage('');
            setError(`PDF解析失敗 (${file.name}): ${e.message}`);
          }
        })();
      } else {
        const reader = new FileReader();
        reader.onload = (e) => {
          const content = String(e.target.result || '');
          // 小さいテキスト (数KBのconfig・ソースコード等) はRAG登録せず、
          // メッセージ本文へ直接埋め込む「インライン添付」にする。
          // embedding生成もベクトル検索も不要になり、全文が文脈として届くので
          // 速くて正確 (チャンク分割で文脈が切れない)。閾値は config.json の
          // inlineFileMaxChars / inlineFileTotalMaxChars で調整できる
          const perMax = appConfig.inlineFileMaxChars ?? 12000;
          const totalMax = appConfig.inlineFileTotalMaxChars ?? 24000;
          const curTotal = chatTextFilesRef.current.reduce((s, f) => s + f.text.length, 0);
          const looksBinary = content.includes('\u0000');  // NUL入り = テキストではない
          if (perMax > 0 && !looksBinary
              && content.length <= perMax
              && curTotal + content.length <= totalMax) {
            console.log(`[インライン添付] ${file.name} (${content.length}文字) をチャットに直接添付 (RAG登録なし)`);
            setChatTextFiles(prev => [...prev, { name: file.name, text: content }]);
          } else {
            if (perMax > 0 && !looksBinary) {
              console.log(`[インライン添付] ${file.name} (${content.length}文字) はサイズ超過のためRAG登録へ`);
            }
            addDocument(file.name, content);
          }
        };
        reader.readAsText(file);
      }
    }
  }

  function handleImageFiles(files) {
    for (const file of files) {
      if (!file.type.startsWith('image/')) continue;
      const reader = new FileReader();
      reader.onload = (e) => {
        const dataUrl = e.target.result;
        const base64 = dataUrl.split(',')[1];
        setChatImages(prev => [...prev, { name: file.name, base64, preview: dataUrl }]);
      };
      reader.readAsDataURL(file);
    }
  }

  function handlePaste(e) {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        e.preventDefault();
        const file = item.getAsFile();
        if (file) handleImageFiles([file]);
        return;
      }
    }
  }

  function handleDrop(e) {
    e.preventDefault();
    setDragActive(false);
    handleFiles(e.dataTransfer.files);
  }

  // ─── チャット入力欄へのD&D ───
  // 画像はチャット添付（Vision用）、その他はドキュメントとして取り込む
  async function handleChatDrop(e) {
    e.preventDefault();
    setChatDragActive(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length === 0) return;
    const images = files.filter(f => f.type.startsWith('image/'));
    const others = files.filter(f => !f.type.startsWith('image/'));
    // 画像 → チャット添付（base64化）
    for (const file of images) {
      const reader = new FileReader();
      const dataUrl = await new Promise((resolve, reject) => {
        reader.onload = e => resolve(e.target.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const base64 = dataUrl.split(',')[1];
      setChatImages(prev => [...prev, { name: file.name, base64, preview: dataUrl }]);
    }
    // その他 → handleFiles が振り分け（小さいテキストはチャット直接添付、それ以外はドキュメント登録）
    if (others.length > 0) {
      handleFiles(others);
    }
  }

  // ─── サーバーファイルパネルへのD&D ───
  async function handleServerDrop(e) {
    e.preventDefault();
    setServerDragActive(false);
    const files = Array.from(e.dataTransfer.files || []);
    for (const file of files) {
      await uploadServerFile(file);
    }
  }

  // ─── 応答をMarkdownとしてダウンロード ───
  function downloadMarkdown(content, index) {
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `response_${index + 1}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // ─── 応答をドキュメントに追加 ───
  function addResponseToDocuments(content, index) {
    const name = `AI応答_${index + 1}.md`;
    addDocument(name, content);
  }

  // ─── 自動スクロール ───
  const containerRef = useRef(null);
  const autoScrollRef = useRef(true);    // 自動スクロール有効フラグ
  const lastProgScrollRef = useRef(0);   // 直近のプログラムスクロール位置

  // documentレベルでwheelを捕捉（最も確実）
  useEffect(() => {
    const onWheel = (e) => {
      const el = containerRef.current;
      if (!el) return;
      if (!el.contains(e.target)) return; // チャット領域外は無視

      if (e.deltaY < 0) {
        autoScrollRef.current = false;
      } else if (e.deltaY > 0) {
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        if (atBottom) autoScrollRef.current = true;
      }
    };

    const onKeyDown = (e) => {
      const el = containerRef.current;
      if (!el) return;
      if (['ArrowUp', 'PageUp', 'Home'].includes(e.key)) {
        autoScrollRef.current = false;
      } else if (e.key === 'End') {
        autoScrollRef.current = true;
      }
    };

    let touchStartY = 0;
    const onTouchStart = (e) => {
      touchStartY = e.touches[0]?.clientY || 0;
    };
    const onTouchMove = (e) => {
      const el = containerRef.current;
      if (!el || !el.contains(e.target)) return;
      const cur = e.touches[0]?.clientY || 0;
      if (cur > touchStartY + 5) {
        autoScrollRef.current = false;
      }
    };

    document.addEventListener('wheel', onWheel, { passive: true });
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('touchstart', onTouchStart, { passive: true });
    document.addEventListener('touchmove', onTouchMove, { passive: true });
    return () => {
      document.removeEventListener('wheel', onWheel);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('touchstart', onTouchStart);
      document.removeEventListener('touchmove', onTouchMove);
    };
  }, []);

  // ストリーミング中は rAF で追従（ユーザースクロール検出付き）
  useEffect(() => {
    if (!isLoading) return;
    let raf;
    const tick = () => {
      const el = containerRef.current;
      if (el) {
        // ユーザーが上方向にスクロールした場合のみ停止
        // （下方向の変化は新コンテンツ追加によるものなので無視）
        if (lastProgScrollRef.current > 0 && el.scrollTop < lastProgScrollRef.current - 30) {
          autoScrollRef.current = false;
        }
        if (autoScrollRef.current) {
          el.scrollTop = el.scrollHeight;
          lastProgScrollRef.current = el.scrollTop;
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isLoading]);

  // 新メッセージ追加時（非ストリーミング時）のスクロール
  useEffect(() => {
    if (isLoading) return;
    if (!autoScrollRef.current) return;
    requestAnimationFrame(() => {
      const el = containerRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
        lastProgScrollRef.current = el.scrollTop;
      }
    });
  }, [messages]);

  // ─── サイドバー パネルのリサイズ ───
  // チャット履歴パネルとドキュメントパネルの境界をドラッグして高さを調整。
  // チャット履歴の高さを変えると、残りをドキュメントパネル(flex:1)が埋める。
  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('chatHistoryHeight', String(chatHistoryHeight));
    }
  }, [chatHistoryHeight]);

  const startHistoryResize = useCallback((e) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = chatHistoryHeight;
    const onMove = (ev) => {
      const delta = ev.clientY - startY;
      // 上限はウィンドウ高からドキュメント枠等の最小確保分を引いた値
      const maxH = Math.max(160, window.innerHeight - 260);
      const h = Math.max(120, Math.min(startH + delta, maxH));
      setChatHistoryHeight(h);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    };
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'row-resize';
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, [chatHistoryHeight]);

  // ─── チャット履歴管理 ───
  async function loadChatList() {
    try {
      const res = await fetch('/chats');
      if (res.ok) setChatList(await res.json());
    } catch {}
  }

  // ─── サーバーファイル管理 ───
  async function loadFileList() {
    try {
      const res = await fetch('/files');
      if (res.ok) setFileList((await res.json()).files || []);
    } catch {}
  }

  // ─── Google Drive ───
  // 接続状態を取得。ツール提供の可否判定にも使うのでチャット画面の初期化でも呼ぶ。
  // ─── 外部LLM の状態取得 ───
  // トグル/ボタンの出し分けと、自動エスカレーションの判定 (autoTriggers / giveUpPatterns) に使う
  async function loadCloudLlmStatus() {
    try {
      const res = await fetch('/cloud-llm/status');
      if (!res.ok) { setCloudLlmStatus(null); return null; }
      const st = await res.json();
      setCloudLlmStatus(st);
      return st;
    } catch {
      setCloudLlmStatus(null);
      return null;
    }
  }

  async function loadGdriveStatus() {
    try {
      const res = await fetch('/gdrive/status');
      if (!res.ok) { setGdriveStatus(null); return null; }
      const st = await res.json();
      setGdriveStatus(st);
      return st;
    } catch {
      setGdriveStatus(null);
      return null;
    }
  }

  // フォルダの中身 or 検索結果を読み込む
  async function loadGdriveFiles(folderId = gdriveFolderId, query = '') {
    setGdriveLoading(true);
    setGdriveError('');
    try {
      const url = query
        ? `/gdrive/search?q=${encodeURIComponent(query)}`
        : `/gdrive/files?folderId=${encodeURIComponent(folderId || '')}`;
      const res = await fetch(url);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setGdriveError(data.error || `HTTP ${res.status}`);
        setGdriveFiles([]);
        return;
      }
      setGdriveFiles(data.files || []);
    } catch (e) {
      setGdriveError(e.message);
      setGdriveFiles([]);
    } finally {
      setGdriveLoading(false);
    }
  }

  // フォルダを開く（パンくずを積む）
  function openGdriveFolder(file) {
    const id = file?.id || '';
    const name = file?.name || 'マイドライブ';
    setGdriveFolderId(id);
    setGdriveBreadcrumb(prev => [...prev, { id, name }]);
    setGdriveQuery('');
    loadGdriveFiles(id, '');
  }

  // パンくずの任意の階層へ戻る
  function gdriveNavigateTo(index) {
    const crumb = gdriveBreadcrumb[index];
    if (!crumb) return;
    setGdriveBreadcrumb(gdriveBreadcrumb.slice(0, index + 1));
    setGdriveFolderId(crumb.id);
    setGdriveQuery('');
    loadGdriveFiles(crumb.id, '');
  }

  // OAuth 認可フローを開始（別ウィンドウで同意 → postMessage で戻ってくる）
  async function connectGdrive() {
    setGdriveBusy(true);
    setGdriveError('');
    try {
      const res = await fetch('/gdrive/auth/url');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setGdriveError(data.error || `HTTP ${res.status}`); return; }
      const win = window.open(data.url, 'gdrive-auth', 'width=520,height=680');
      if (!win) {
        setGdriveError('ポップアップがブロックされました。ブラウザの設定で許可してください。');
        return;
      }
      // 認可完了は callback ページからの postMessage で受ける。
      // ポップアップを手動で閉じられた場合に備えてポーリングでも拾う。
      const timer = setInterval(async () => {
        if (win.closed) {
          clearInterval(timer);
          const st = await loadGdriveStatus();
          if (st?.connected) loadGdriveFiles('', '');
        }
      }, 800);
    } catch (e) {
      setGdriveError(e.message);
    } finally {
      setGdriveBusy(false);
    }
  }

  async function disconnectGdrive() {
    if (!confirm('GDrive の連携を解除しますか？\n（保存されているアクセス許可を取り消します）')) return;
    setGdriveBusy(true);
    try {
      const res = await fetch('/gdrive/disconnect', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) setGdriveError(data.error || `HTTP ${res.status}`);
      setGdriveFiles([]);
      setGdriveBreadcrumb([{ id: '', name: 'マイドライブ' }]);
      setGdriveFolderId('');
      await loadGdriveStatus();
    } catch (e) {
      setGdriveError(e.message);
    } finally {
      setGdriveBusy(false);
    }
  }

  // Drive のファイルをサーバー (uploads) に取り込む
  async function importGdriveFile(file) {
    setGdriveBusy(true);
    setGdriveError('');
    try {
      const res = await fetch('/gdrive/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: file.id }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setGdriveError(data.error || `HTTP ${res.status}`); return; }
      loadFileList();
      alert(`サーバーに取り込みました: uploads/${data.path} (${formatBytes(data.size)})`);
    } catch (e) {
      setGdriveError(e.message);
    } finally {
      setGdriveBusy(false);
    }
  }

  // Drive のファイルをそのままブラウザにダウンロード
  function downloadGdriveFile(file) {
    window.open(`/gdrive/files/${encodeURIComponent(file.id)}/content?raw=1`, '_blank');
  }

  // uploads のファイルを Drive にアップロード
  async function uploadToGdrive(relPath) {
    setGdriveBusy(true);
    setGdriveError('');
    try {
      const res = await fetch('/gdrive/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: relPath, folderId: gdriveFolderId || undefined, overwrite: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setGdriveError(data.error || `HTTP ${res.status}`); return; }
      alert(`GDrive にアップロードしました: ${data.name}`);
      if (!gdriveQuery) loadGdriveFiles(gdriveFolderId, '');
    } catch (e) {
      setGdriveError(e.message);
    } finally {
      setGdriveBusy(false);
    }
  }

  // ─── Git (GitHub / Gitea / ローカル git) ───
  // 状態 (リポジトリ一覧・許可フラグ) を取る。トークンはサーバーが返さない
  async function loadGitStatus() {
    try {
      const res = await fetch('/git/status');
      if (!res.ok) { setGitStatus(null); return null; }
      const st = await res.json();
      setGitStatus(st);
      return st;
    } catch {
      setGitStatus(null);
      return null;
    }
  }

  // JSON API の共通呼び出し (エラー時はサーバーのメッセージで例外)
  async function gitApi(url, opts) {
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }
  const gitRepoUrl = (repo, suffix = '') => `/git/repos/${encodeURIComponent(repo)}${suffix}`;
  const gitPost = (url, body) => gitApi(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  });

  // 右パネルの Git タブを開く (未選択なら先頭のリポジトリを開く)
  async function openGitPanel() {
    setRightPanelTab('git');
    setGpuPanelOpen(true);
    const st = await loadGitStatus();
    const repos = st?.repos || [];
    if (repos.length === 0) return;
    const keep = repos.some(r => r.name === gitRepo);
    if (!keep) openGitRepo(repos[0].name);
    else if (gitEntries.length === 0) openGitRepo(gitRepo);
  }

  async function loadGitRepoInfo(repo = gitRepo) {
    if (!repo) return;
    try {
      const [st, br] = await Promise.all([
        gitApi(gitRepoUrl(repo, '/status')),
        gitApi(gitRepoUrl(repo, '/branches')),
      ]);
      setGitRepoInfo(st);
      setGitBranches(br);
    } catch (e) {
      setGitError(e.message);
    }
  }

  async function loadGitDir(repo = gitRepo, dir = gitPath, ref = gitRef) {
    if (!repo) return;
    setGitLoading(true);
    setGitError('');
    try {
      const p = new URLSearchParams({ path: dir || '', ref: ref || '' });
      const data = await gitApi(`${gitRepoUrl(repo, '/files')}?${p.toString()}`);
      setGitEntries(data.entries || []);
      setGitPath(dir || '');
    } catch (e) {
      setGitError(e.message);
      setGitEntries([]);
    } finally {
      setGitLoading(false);
    }
  }

  // リポジトリを切り替える (未 clone ならサーバーが初回に clone するので時間がかかることがある)
  async function openGitRepo(repo) {
    setGitRepo(repo);
    setGitRef('');
    setGitPath('');
    setGitFileView(null);
    setGitSearchResults(null);
    setGitLog(null);
    setGitNotice('');
    setGitError('');
    setGitRepoInfo(null);
    setGitBranches(null);
    await loadGitDir(repo, '', '');
    await loadGitRepoInfo(repo);
    loadGitStatus();   // cloned フラグを更新
  }

  async function openGitFile(filePath, line) {
    setGitBusy(true);
    setGitError('');
    try {
      const p = new URLSearchParams({ path: filePath, ref: gitRef || '' });
      const data = await gitApi(`${gitRepoUrl(gitRepo, '/file')}?${p.toString()}`);
      setGitFileView({ kind: 'file', title: filePath, path: filePath, ref: gitRef, line: line || null, ...data });
    } catch (e) {
      setGitError(e.message);
    } finally {
      setGitBusy(false);
    }
  }

  async function runGitSearch() {
    const q = gitSearchQuery.trim();
    if (!q) { setGitSearchResults(null); return; }
    setGitBusy(true);
    setGitError('');
    try {
      const p = new URLSearchParams({ q, ref: gitRef || '' });
      setGitSearchResults(await gitApi(`${gitRepoUrl(gitRepo, '/search')}?${p.toString()}`));
    } catch (e) {
      setGitError(e.message);
    } finally {
      setGitBusy(false);
    }
  }

  async function loadGitLog() {
    setGitBusy(true);
    setGitError('');
    try {
      const p = new URLSearchParams({ ref: gitRef || '', limit: '30' });
      setGitLog(await gitApi(`${gitRepoUrl(gitRepo, '/log')}?${p.toString()}`));
    } catch (e) {
      setGitError(e.message);
    } finally {
      setGitBusy(false);
    }
  }

  async function showGitCommit(hash) {
    setGitBusy(true);
    setGitError('');
    try {
      const data = await gitApi(gitRepoUrl(gitRepo, `/commits/${encodeURIComponent(hash)}`));
      setGitFileView({ kind: 'commit', title: `commit ${hash}`, content: data.content, truncated: data.truncated });
    } catch (e) {
      setGitError(e.message);
    } finally {
      setGitBusy(false);
    }
  }

  async function showGitDiff() {
    setGitBusy(true);
    setGitError('');
    try {
      const data = await gitApi(gitRepoUrl(gitRepo, '/diff'));
      const extra = data.untracked?.length ? `\n\n# 未追跡の新規ファイル\n${data.untracked.join('\n')}` : '';
      setGitFileView({ kind: 'diff', title: '未コミットの変更', content: (data.content || '(差分なし)') + extra, truncated: data.truncated });
    } catch (e) {
      setGitError(e.message);
    } finally {
      setGitBusy(false);
    }
  }

  // 更新系の操作の共通処理: 実行 → 通知 → 表示の更新
  async function gitAction(fn, { refreshDir = true } = {}) {
    setGitBusy(true);
    setGitError('');
    setGitNotice('');
    try {
      const msg = await fn();
      if (msg) setGitNotice(msg);
      await loadGitRepoInfo(gitRepo);
      if (refreshDir) await loadGitDir(gitRepo, gitPath, gitRef);
      loadGitStatus();
    } catch (e) {
      setGitError(e.message);
    } finally {
      setGitBusy(false);
    }
  }

  const gitPull = () => gitAction(async () => {
    const r = await gitPost(gitRepoUrl(gitRepo, '/pull'));
    return `⬇️ ${r.message || '取得しました'}`;
  });

  async function importGitFile(filePath) {
    setGitBusy(true);
    setGitError('');
    try {
      const r = await gitPost(gitRepoUrl(gitRepo, '/import'), { path: filePath, ref: gitRef || '' });
      setGitNotice(`⬇️ uploads/${r.path} に取り込みました (${formatBytes(r.size)})`);
      loadFileList();
    } catch (e) {
      setGitError(e.message);
    } finally {
      setGitBusy(false);
    }
  }

  function downloadGitFile(filePath) {
    const p = new URLSearchParams({ path: filePath, ref: gitRef || '', raw: '1' });
    const a = document.createElement('a');
    a.href = `${gitRepoUrl(gitRepo, '/file')}?${p.toString()}`;
    a.download = filePath.split('/').pop();
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  const exportToGit = (uploadPath) => gitAction(async () => {
    const dest = (gitPath ? `${gitPath}/` : '') + uploadPath.split('/').pop();
    const r = await gitPost(gitRepoUrl(gitRepo, '/export'), { path: uploadPath, dest });
    return `⬆️ uploads/${uploadPath} を ${r.path} にコピーしました (未コミット)`;
  });

  const commitGit = () => gitAction(async () => {
    const message = gitCommitMsg.trim();
    if (!message) throw new Error('コミットメッセージを入力してください');
    const r = await gitPost(gitRepoUrl(gitRepo, '/commit'), { message });
    if (!r.committed) return r.message;
    setGitCommitMsg('');
    return `✅ ${r.branch} にコミットしました: ${r.commit} (${r.files.length} ファイル)`;
  });

  const pushGit = () => {
    const branch = gitRepoInfo?.branch || '';
    if (!confirm(`ブランチ「${branch}」をリモート (${gitRepoInfo?.url || ''}) に push しますか？`)) return;
    return gitAction(async () => {
      const r = await gitPost(gitRepoUrl(gitRepo, '/push'), { branch });
      return `🚀 ${r.branch} を push しました`;
    }, { refreshDir: false });
  };

  const checkoutGit = (branch, create = false) => gitAction(async () => {
    const r = await gitPost(gitRepoUrl(gitRepo, '/checkout'), { branch, create });
    setGitRef('');
    setGitPath('');
    setGitNewBranch('');
    return `🌿 ブランチ ${r.branch} に${r.created ? '作成して' : ''}切り替えました`;
  });

  async function addGitRepo() {
    setGitBusy(true);
    setGitError('');
    try {
      const f = gitAddForm;
      const body = { name: f.name.trim() };
      if (f.path.trim()) body.path = f.path.trim(); else body.url = f.url.trim();
      for (const k of ['provider', 'branch', 'username', 'token']) if (f[k] && f[k].trim()) body[k] = f[k].trim();
      const r = await gitPost('/git/repos', body);
      setGitAddForm({ name: '', url: '', path: '', provider: '', branch: '', username: '', token: '' });
      setGitAddOpen(false);
      await loadGitStatus();
      setGitNotice(`＋ リポジトリ「${r.repo.name}」を登録しました`);
      openGitRepo(r.repo.name);
    } catch (e) {
      setGitError(e.message);
    } finally {
      setGitBusy(false);
    }
  }

  async function removeGitRepo(name) {
    if (!confirm(`リポジトリ「${name}」の登録を解除しますか？\n（サーバーに clone した作業コピーも削除します。未 push のコミットは失われます）`)) return;
    setGitBusy(true);
    setGitError('');
    try {
      await gitApi(`${gitRepoUrl(name)}?deleteClone=1`, { method: 'DELETE' });
      const st = await loadGitStatus();
      setGitNotice(`リポジトリ「${name}」の登録を解除しました`);
      const next = st?.repos?.[0]?.name || '';
      if (next) openGitRepo(next);
      else { setGitRepo(''); setGitEntries([]); setGitRepoInfo(null); setGitBranches(null); }
    } catch (e) {
      setGitError(e.message);
    } finally {
      setGitBusy(false);
    }
  }

  // ─── 外部APIサーバー管理 ───
  async function loadExternalServers() {
    try {
      const [r1, r2, r3, r4, r5] = await Promise.all([
        fetch('/external-servers'),
        fetch('/external-servers/https-available'),
        fetch('/external-servers/embedding-available'),
        fetch('/external-servers/gdrive-available'),
        fetch('/external-servers/git-available'),
      ]);
      if (r1.ok) {
        const data = await r1.json();
        setExternalServers(data.servers || []);
      }
      if (r2.ok) {
        const data = await r2.json();
        setApiHttpsAvailable(!!data.available);
      }
      let embeddingAvailable = false;
      if (r3.ok) {
        const data = await r3.json();
        embeddingAvailable = !!data.available;
        setApiEmbeddingAvailable(embeddingAvailable);
        setApiEmbeddingReason(data.reason || '');
        // 利用不可ならツール選択から rag を自動的に外す
        if (!embeddingAvailable) {
          setApiFormTools(prev => prev.filter(t => t !== 'rag'));
        }
      }
      if (r4.ok) {
        const data = await r4.json();
        setApiGdriveAvailable(!!data.available);
        setApiGdriveReason(data.reason || '');
        // 利用不可ならツール選択から gdrive を自動的に外す
        if (!data.available) setApiFormTools(prev => prev.filter(t => t !== 'gdrive'));
      }
      if (r5 && r5.ok) {
        const data = await r5.json();
        setApiGitAvailable(!!data.available);
        setApiGitReason(data.reason || '');
        if (!data.available) setApiFormTools(prev => prev.filter(t => t !== 'git'));
      }
      return { embeddingAvailable };
    } catch {
      return { embeddingAvailable: false };
    }
  }

  // 永続RAG (サーバー側 ml/rag/) の利用可否と登録ドキュメント数を確認
  // embedding が利用可能 + 登録ドキュメント > 0 のとき、通常チャットでも
  // search_persistent_documents ツールが自動的にLLMに提供される
  // embeddingAvailable は loadExternalServers から渡される (重複fetch回避)
  async function loadPersistentRagInfo(embeddingAvailable) {
    try {
      // embedding が使えないなら RAG ドキュメントの取得自体スキップ
      if (!embeddingAvailable) {
        setPersistentRagAvailable(false);
        setPersistentRagDocs([]);
        setPersistentRagCategories([]);
        return;
      }
      const docRes = await fetch('/rag/documents');
      const docs = docRes.ok ? await docRes.json() : { documents: [] };
      const list = docs.documents || [];
      const available = list.length > 0;
      setPersistentRagAvailable(available);
      setPersistentRagDocs(list);
      // カテゴリ一覧 (プルダウンの選択肢)。失敗しても資料一覧は使えるので握りつぶす
      try {
        const catRes = await fetch('/rag/categories');
        if (catRes.ok) setPersistentRagCategories((await catRes.json()).categories || []);
      } catch {}
      if (available) {
        console.log(`[永続RAG] 利用可能: ${list.length}件 (${list.map(d => d.filename).join(', ')})`);
      }
    } catch {}
  }

  async function startApiServer() {
    if (apiBusy) return;
    setError('');
    if (!apiFormModel) {
      setError('モデルを選択してください');
      return;
    }
    if (!apiFormPort || apiFormPort < 1 || apiFormPort > 65535) {
      setError('ポートは1-65535で指定してください');
      return;
    }
    setApiBusy(true);
    setLoadingMessage(`外部APIサーバーを起動中... (${apiFormHost}:${apiFormPort})`);
    try {
      const res = await fetch('/external-servers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelName: apiFormModel,
          host: apiFormHost,
          port: apiFormPort,
          apiKey: apiFormKey || undefined,
          type: 'chat',
          https: apiFormHttps,
          agentMode: apiFormAgentMode,
          tools: apiFormAgentMode ? apiFormTools : undefined,
          chatSystemPrompt: apiFormAgentMode ? apiFormChatPrompt : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setApiFormKey(''); // 入力フォームのAPIキーをクリア（自動生成されたものは一覧に表示される）
      // サーバー側で一部ツールが無効化された場合は警告表示
      if (data.warnings && data.warnings.length > 0) {
        setError(`⚠️ ${data.warnings.join('\n')}`);
      }
      await loadExternalServers();
    } catch (e) {
      setError(`外部APIサーバー起動失敗: ${e.message}`);
    } finally {
      setApiBusy(false);
      setLoadingMessage('');
    }
  }

  async function stopApiServer(id) {
    if (!confirm('この外部APIサーバーを削除しますか？\n（設定もすべて削除されます）')) return;
    setApiBusy(true);
    try {
      await fetch(`/external-servers/${id}`, { method: 'DELETE' });
      await loadExternalServers();
    } catch (e) {
      setError(`削除失敗: ${e.message}`);
    } finally {
      setApiBusy(false);
    }
  }

  // プロセスのみ停止（設定は保持。再起動可能）
  async function toggleApiServerProcess(id, running) {
    setApiBusy(true);
    try {
      const url = running ? `/external-servers/${id}/stop` : `/external-servers/${id}/start`;
      const r = await fetch(url, { method: 'POST' });
      if (!r.ok) {
        const data = await r.json().catch(() => ({}));
        throw new Error(data.error || 'failed');
      }
      await loadExternalServers();
    } catch (e) {
      setError(`${running ? '停止' : '起動'}失敗: ${e.message}`);
    } finally {
      setApiBusy(false);
    }
  }

  async function deleteServerFile(path) {
    if (!confirm(`ファイル「${path}」を削除しますか？`)) return;
    try {
      await fetch(`/files/${encodeURI(path)}`, { method: 'DELETE' });
      loadFileList();
    } catch {}
  }

  async function downloadServerFile(path) {
    try {
      const res = await fetch(`/files/${encodeURI(path)}`);
      if (!res.ok) return;
      const ct = res.headers.get('Content-Type') || '';
      let blob;
      if (ct.startsWith('application/json')) {
        // テキストファイル: { content: "..." } 形式
        const data = await res.json();
        blob = new Blob([data.content || ''], { type: 'text/plain' });
      } else {
        // バイナリファイル: 直接ストリーム配信
        blob = await res.blob();
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = path.split('/').pop();
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError('ダウンロードに失敗: ' + e.message);
    }
  }

  async function uploadServerFile(file) {
    if (file.size > 10 * 1024 * 1024) {
      setError('ファイルサイズが10MBを超えています');
      return;
    }
    try {
      // バイナリファイル（画像・PDF・zip等）はFormDataで送信、テキストはJSONで
      const ext = (file.name.split('.').pop() || '').toLowerCase();
      const binaryExts = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'pdf',
                          'zip', 'tar', 'gz', '7z', 'rar', 'mp3', 'mp4', 'wav', 'webm',
                          'mov', 'avi', 'parquet', 'xlsx', 'xls', 'docx', 'pptx', 'odt',
                          'sqlite', 'db', 'wasm', 'so', 'dll', 'exe', 'bin'];
      const isBinary = binaryExts.includes(ext) || !file.type.startsWith('text/');

      let res;
      if (isBinary) {
        // FormDataでバイナリ送信
        const fd = new FormData();
        fd.append('file', file);
        res = await fetch(`/files/${encodeURI(file.name)}`, {
          method: 'POST',
          body: fd,
        });
      } else {
        // テキストはJSON送信（従来通り）
        const text = await file.text();
        res = await fetch(`/files/${encodeURI(file.name)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: text }),
        });
      }

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error || 'アップロードに失敗しました');
        return;
      }
      loadFileList();
    } catch (e) {
      setError(e.message);
    }
  }

  // ─── マイク音声認識 (Web Speech API) ───
  const speechRecognitionRef = useRef(null);

  function startRecording() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      setError('このブラウザは音声認識に対応していません（Chrome/Edge推奨）');
      return;
    }
    try {
      const recognition = new SR();
      recognition.lang = 'ja-JP';
      recognition.continuous = true;         // 止めるまで認識継続
      recognition.interimResults = true;     // 確定前の中間結果も取得
      recognition.maxAlternatives = 1;
      recognition._stopped = false;          // 停止フラグ
      recognition._silenceTimer = null;      // 無音検出タイマー

      // 認識開始時点の入力欄内容を保持（追記モード）
      let baseText = '';
      setInput(prev => { baseText = prev; return prev; });
      let finalText = '';

      // 無音タイマーをリセット（3秒無音で自動送信）
      const resetSilenceTimer = () => {
        if (recognition._silenceTimer) clearTimeout(recognition._silenceTimer);
        recognition._silenceTimer = setTimeout(() => {
          // 無音3秒 → 入力内容で判断
          const combined = (finalText || '').trim();
          const hasContent = (baseText + ' ' + combined).trim().length > 0;
          recognition._stopped = true;
          try { recognition.abort(); } catch {}
          try { recognition.stop(); } catch {}
          setIsRecording(false);
          if (hasContent) {
            // 自動送信（次のtickでinputが確定してから）
            setTimeout(() => sendMessageRef.current?.(), 50);
          }
        }, 3000);
      };

      recognition.onresult = (event) => {
        if (recognition._stopped) return;
        let interim = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const transcript = event.results[i][0].transcript;
          if (event.results[i].isFinal) {
            finalText += transcript;
          } else {
            interim += transcript;
          }
        }
        const combined = (finalText + interim).trim();
        setInput(baseText ? `${baseText} ${combined}` : combined);

        // 発話があった → 無音タイマーをリセット
        if (combined) resetSilenceTimer();
      };

      recognition.onerror = (event) => {
        if (event.error === 'no-speech') return;
        if (event.error === 'aborted') return;
        if (event.error === 'not-allowed') {
          setError('マイクの使用が許可されていません');
        } else if (event.error === 'network') {
          setError('音声認識サーバーに接続できません（Google依存）');
        } else {
          setError('音声認識エラー: ' + event.error);
        }
        if (recognition._silenceTimer) clearTimeout(recognition._silenceTimer);
        setIsRecording(false);
      };

      recognition.onend = () => {
        if (recognition._silenceTimer) clearTimeout(recognition._silenceTimer);
        setIsRecording(false);
        speechRecognitionRef.current = null;
      };

      recognition.start();
      speechRecognitionRef.current = recognition;
      setIsRecording(true);
      // 開始直後にタイマー発動（無発話時は3秒後に停止）
      resetSilenceTimer();
    } catch (e) {
      setError('音声認識の開始に失敗: ' + e.message);
    }
  }

  function stopRecording() {
    if (speechRecognitionRef.current) {
      speechRecognitionRef.current._stopped = true;
      if (speechRecognitionRef.current._silenceTimer) clearTimeout(speechRecognitionRef.current._silenceTimer);
      try { speechRecognitionRef.current.abort(); } catch {}
      try { speechRecognitionRef.current.stop(); } catch {}
    }
    setIsRecording(false);
  }

  function toggleRecording() {
    if (isRecording) stopRecording();
    else startRecording();
  }

  // ─── 音声合成 (Web Speech API) ───
  function stripMarkdownForSpeech(text) {
    if (!text) return '';
    return text
      // コードブロックを「コード省略」に置換
      .replace(/```[\s\S]*?```/g, '（コード省略）')
      .replace(/`[^`]+`/g, '')
      // 画像・リンクは alt/文字部分だけ
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      // 見出し記号・箇条書き記号・強調記号を除去
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^\s*[-*+]\s+/gm, '')
      .replace(/^\s*\d+\.\s+/gm, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1')
      // HTMLタグ除去
      .replace(/<[^>]+>/g, '')
      // 連続空白を1つに
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function toggleSpeak(content, idx) {
    if (!window.speechSynthesis) return;
    // 現在読み上げ中なら停止
    if (speakingIndex === idx) {
      window.speechSynthesis.cancel();
      setSpeakingIndex(-1);
      return;
    }
    // 他のメッセージを読み上げ中なら一旦止める
    window.speechSynthesis.cancel();

    const text = stripMarkdownForSpeech(content);
    if (!text) return;

    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'ja-JP';
    utter.rate = 1.1;   // やや速め
    utter.pitch = 1.0;
    utter.volume = 1.0;

    // 日本語ボイスがあれば優先選択
    const voices = window.speechSynthesis.getVoices();
    const jaVoice = voices.find(v => v.lang === 'ja-JP') || voices.find(v => v.lang.startsWith('ja'));
    if (jaVoice) utter.voice = jaVoice;

    utter.onend = () => setSpeakingIndex(-1);
    utter.onerror = () => setSpeakingIndex(-1);

    setSpeakingIndex(idx);
    window.speechSynthesis.speak(utter);
  }

  // sendMessageを常に最新状態で音声認識から呼び出せるようにref保持
  useEffect(() => { sendMessageRef.current = sendMessage; });
  useEffect(() => { setChatImagesRef.current = setChatImages; });

  // Python実行結果の画像をチャット入力欄に添付するグローバル関数
  // （vanilla JSのターミナルUIから呼び出す）
  useEffect(() => {
    window.attachImageToChat = async (filename) => {
      try {
        // filename が "plots/xxx.png" なら /plots/xxx.png、それ以外は /files/xxx.png
        const url = filename.startsWith('plots/')
          ? '/' + filename
          : '/files/' + encodeURIComponent(filename);
        const res = await fetch(url);
        if (!res.ok) {
          setError('画像取得失敗: ' + filename);
          return;
        }
        const blob = await res.blob();
        // BlobをbaseDataURLに変換
        const reader = new FileReader();
        reader.onload = (e) => {
          const dataUrl = e.target.result;
          const base64 = dataUrl.split(',')[1];
          const displayName = filename.replace(/^plots\//, '');
          setChatImagesRef.current?.(prev => [
            ...prev,
            { name: displayName, base64, preview: dataUrl }
          ]);
          // 入力欄付近にスクロール
          const inputEl = document.querySelector('.input-area, textarea');
          if (inputEl) inputEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        };
        reader.readAsDataURL(blob);
      } catch (e) {
        setError('画像添付エラー: ' + e.message);
      }
    };
    return () => { delete window.attachImageToChat; };
  }, []);

  // 新規チャット/ページ離脱時に音声停止
  useEffect(() => {
    return () => {
      if (window.speechSynthesis) window.speechSynthesis.cancel();
    };
  }, []);

  // ─── 思考停止からの続き生成 ───
  // ═══════════════════════════════════════════════════════════════
  // 外部LLM (有料API) フォールバック
  // ───────────────────────────────────────────────────────────────
  // ローカルLLMで限界 (コンテキスト不足 / 出力打ち切り / 思考のみ / 空応答 / ループ /
  // 「分かりません」/ 推論エラー) の時に、同じ会話を外部の大きなLLMに投げて回答をもらう。
  // 入口は3つ:
  //   1. 🌩️ トグルON … sendMessage の最終回答を最初から外部LLMに書かせる (ツールはローカル)
  //   2. 「🌩️ 外部LLMに聞き直す」ボタン … 最後の回答を外部LLMの回答で置き換える
  //   3. 自動エスカレーション (cloudLlm.autoEscalate) … 1 の後に限界を検知したら 2 を自動で行う
  // どの経路も送信先は /cloud/v1/chat/completions (サーバーがプロバイダ差を吸収し、
  // llama-server と同じ OpenAI 互換 SSE で返す)。API キーはブラウザに来ない。
  // ═══════════════════════════════════════════════════════════════

  function cloudLlmLabel(st) {
    st = st || cloudLlmStatus;
    if (!st) return '外部LLM';
    return `${st.label || st.provider}${st.model ? ` / ${st.model}` : ''}`;
  }

  // 送信前の確認。会話の内容が手元のサーバーの外に出る操作なので、
  // confirmBeforeSend (既定 true) ならセッション中1回だけ明示的に聞く。
  // 設定不足の時は理由をエラー表示して false (呼び出し元はローカルに戻す)
  function confirmCloudSend() {
    const st = cloudLlmStatus;
    if (!st?.enabled) {
      setError('外部LLM は無効です。config.json の cloudLlm.enabled を true にしてください');
      return false;
    }
    if (!st.configured) {
      const missing = !st.hasApiKey ? 'API キー (cloudLlm.apiKey か環境変数)'
        : !st.model ? 'model (cloudLlm.model)'
        : 'baseUrl (cloudLlm.baseUrl)';
      setError(`外部LLM (${st.label}) の設定が足りません: ${missing} が未設定です`);
      return false;
    }
    if (st.confirmBeforeSend === false || cloudConfirmedRef.current) return true;
    const policyNote = st.ragPolicy === 'abstract'
      ? 'RAG の資料は送らず、ローカルLLMが機密を伏せて一般化した質問だけを送ります（cloudLlm.ragPolicy=abstract）。'
      : st.ragPolicy === 'send'
        ? '⚠️ RAG の資料（検索結果の本文）も送ります（cloudLlm.ragPolicy=send）。'
        : 'RAG の資料（登録資料・添付ドキュメントの検索結果）は送りません（cloudLlm.ragPolicy=redact）。';
    const ok = window.confirm(
      `この会話の内容（質問・履歴・添付・Web検索やツールの結果）を外部サービス「${cloudLlmLabel(st)}」に送信します。\n`
      + policyNote + '\n'
      + '送信した内容は手元のサーバーの外に出ます。有料APIの場合は課金されます。\n\n'
      + '続行しますか？（このセッション中は再確認しません）'
    );
    if (ok) cloudConfirmedRef.current = true;
    return ok;
  }

  // 「ローカルが限界だった」の判定。msg は最終回答の assistant メッセージ。
  // 戻り値は理由 (CLOUD_REASON_LABELS のキー) か null。
  // autoTriggers で個別に無効化できる。giveUp は短い回答にだけ適用する
  // (長い回答の中の「〜は分かりません」1文で丸ごと外部に投げ直さないため)
  function detectLocalLimit(msg) {
    if (!msg || msg.role !== 'assistant' || msg.cloudLlm) return null;
    const st = cloudLlmStatus;
    const t = st?.autoTriggers || {};
    if (msg.ctxExhausted && t.ctxExhausted !== false) return 'ctxExhausted';
    if (msg.loopDetected && t.loopDetected !== false) return 'loopDetected';
    if (msg.thinkingOnly && (msg.rescueFailed || msg.lengthCapped) && t.thinkingOnly !== false) return 'thinkingOnly';
    if (msg.lengthCapped && t.lengthCapped !== false) return 'lengthCapped';
    const content = (msg.content || '').trim();
    if (!content && t.emptyResponse !== false) return 'emptyResponse';
    if (t.giveUp !== false && content && content.length <= (st?.giveUpMaxChars || 400)) {
      const pats = Array.isArray(st?.giveUpPatterns) ? st.giveUpPatterns : [];
      for (const p of pats) {
        try { if (new RegExp(p, 'i').test(content)) return 'giveUp'; } catch {}
      }
    }
    return null;
  }

  // ─── RAG (機密資料) を外部に出さないための道具 ───
  // 判定規則はサーバー (cloud_llm.js normalizeMessages) と同じ。サーバー側でも必ず掛かるが、
  // ブラウザ側でも伏せておくと「何件伏せたか」をバッジに出せ、abstract モードの材料も取れる
  function cloudPrivateTools() {
    const t = cloudLlmStatus?.privateTools;
    return Array.isArray(t) ? t : ['search_documents', 'search_persistent_documents', 'read_document'];
  }
  function cloudPrivateMarkers() {
    const m = cloudLlmStatus?.privateMarkers;
    return Array.isArray(m) && m.length ? m : ['【前のターンで実際に読んだ資料】', '【参考資料'];
  }
  function isCloudPrivateText(text) {
    const t = String(typeof text === 'string' ? text : (Array.isArray(text) ? text.filter(p => p?.type === 'text').map(p => p.text).join('\n') : '')).trimStart();
    return cloudPrivateMarkers().some(mk => t.startsWith(mk));
  }
  // messages から「資料由来の内容」を伏せたコピーと、伏せた本文 (abstract の材料) を返す
  function redactPrivateForCloud(messages) {
    const privateTools = cloudPrivateTools();
    const callNames = new Map();
    for (const m of messages) {
      if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) if (tc?.id) callNames.set(tc.id, tc.function?.name || '');
      }
    }
    const out = [];
    const privateTexts = [];
    for (const m of messages) {
      if (!m) continue;
      if (m.role === 'tool') {
        const fn = m.name || callNames.get(m.tool_call_id) || '';
        if (privateTools.includes(fn) || isCloudPrivateText(m.content)) {
          privateTexts.push(String(m.content || ''));
          out.push({ ...m, content: '[資料の検索結果は機密のため外部には送っていません]' });
          continue;
        }
      } else if ((m.role === 'system' || m.role === 'user') && isCloudPrivateText(m.content)) {
        privateTexts.push(String(m.content || ''));
        continue;
      }
      out.push(m);
    }
    return { messages: out, privateTexts, redacted: privateTexts.length };
  }

  // 外部LLM向けの最小限のシステムプロンプト。ツール案内や添付ドキュメント名 (sp.documents の
  // docList) は外部には不要で、ファイル名自体が機密になり得るので載せない
  function buildCloudSystemPrompt() {
    const now = new Date();
    const dateStr = now.toLocaleDateString('ja-JP', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
    const sp = appConfig.systemPrompts || {};
    const fillTemplate = (str, vars) => (str || '').replace(/\{(\w+)\}/g, (_, k) => vars[k] != null ? vars[k] : '');
    let systemPrompt = fillTemplate(sp.base || '', { date: dateStr });
    if (sp.math) systemPrompt += '\n\n' + sp.math;
    systemPrompt += '\n\n## この応答での制約\n'
      + '- この応答ではツールを呼び出せません。検索クエリやツール名だけを書かず、必ずユーザーへの回答本文を書いてください。\n'
      + '- 会話中の「ツール実行結果」は、すでに手元で実行した結果です。追加の検索はできないので、その結果と自分の知識で答えてください。';
    return applyRolePrompt(systemPrompt, chatRole);
  }

  // ローカルLLMへの短い非ストリーム呼び出し (abstract モードの一般化質問づくり用)。
  // 思考型モデルが思考だけで予算を食い潰さないよう enable_thinking=false にする
  async function localCompletion(messages, { maxTokens = 512, temperature = 0.2, signal } = {}) {
    const res = await fetchWithRetry('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: chatModel,
        messages,
        stream: false,
        temperature,
        max_tokens: maxTokens,
        cache_prompt: true,
        chat_template_kwargs: { enable_thinking: false },
      }),
      signal,
    });
    if (!res.ok) throw new Error(`ローカルLLM API Error: ${res.status}`);
    const data = await res.json();
    return String(data.choices?.[0]?.message?.content || '')
      .replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').trim();
  }

  // 履歴から外部LLM向けの messages を組み立てる (continueGeneration の履歴構築と同じ規則:
  // コンパクション済みなら最後のマーカー以前は要約に置き換え、画像は content 配列で渡す)。
  // failed = 置き換える対象のローカル回答。検索で得た資料 (contexts / ragSources) は
  // 履歴に残らないので、ここで「参考資料」として直前に差し込む。
  // ツール結果そのもの (Python の出力等) は取れないため、外部LLMは資料と自分の知識で答える
  function buildCloudRequestMessages(upTo, failed) {
    const systemPrompt = buildCloudSystemPrompt();

    let markerIdx = -1;
    for (let i = upTo.length - 1; i >= 0; i--) {
      if (upTo[i].role === 'compaction') { markerIdx = i; break; }
    }
    const summary = markerIdx >= 0
      ? [{ role: 'system', content: `【これまでの会話の要約】\n以下はコンテキスト節約のため要約された、それ以前の会話の内容です。\n\n${upTo[markerIdx].content}` }]
      : [];
    const history = summary.concat(upTo.slice(markerIdx + 1)
      .filter(m => m.role === 'user' || m.role === 'assistant')
      .map(m => {
        const hasImages = m.images && m.images.length > 0;
        const contentText = expandInlineTextFiles(m, m.content);
        if (!hasImages) return { role: m.role, content: contentText };
        const content = [];
        if (contentText) content.push({ type: 'text', text: contentText });
        for (const img of m.images) {
          const dataUrl = img.base64.startsWith('data:') ? img.base64 : `data:image/png;base64,${img.base64}`;
          content.push({ type: 'image_url', image_url: { url: dataUrl } });
        }
        return { role: m.role, content };
      }));

    // ローカル検索で得た資料を「参考資料」として最後の質問の直前に差し込む。
    // ragPolicy=redact では最初から入れない (abstract では一般化の材料として入れ、送信前に伏せる。
    // send では外部にもそのまま渡る)
    const refs = [];
    const ragPolicy = cloudLlmStatus?.ragPolicy || 'redact';
    const seen = new Set();
    if (ragPolicy !== 'redact') for (const c of (failed?.contexts || [])) {
      const key = `${c.docName}|${(c.chunk || '').slice(0, 80)}`;
      if (seen.has(key) || !c.chunk) continue;
      seen.add(key);
      refs.push(`[資料: ${c.docName}]\n${c.chunk}`);
    }
    if (ragPolicy !== 'redact') for (const src of (failed?.ragSources || [])) {
      const key = `${src.filename}|${src.pageText}`;
      if (seen.has(key) || !src.text) continue;
      seen.add(key);
      refs.push(`[資料: ${src.label || src.filename}${src.pageText ? ` p.${src.pageText}` : ''}]\n${src.text}`);
    }
    if (refs.length > 0) {
      let refText = refs.join('\n\n');
      if (refText.length > 40000) refText = refText.slice(0, 40000) + '\n…(省略)';
      const note = {
        role: 'system',
        content: '【参考資料 (ローカルの検索結果)】\n以下はユーザーの資料からローカル検索で得た抜粋です。回答に使う場合は資料名を添えてください。\n\n' + refText,
      };
      let lastUser = history.length - 1;
      while (lastUser >= 0 && history[lastUser].role !== 'user') lastUser--;
      history.splice(Math.max(0, lastUser), 0, note);
    }

    const msgs = [{ role: 'system', content: systemPrompt }, ...history];
    // 履歴が assistant で終わっている (置き換え対象より後にメッセージが無いのが普通だが念のため)
    if (msgs[msgs.length - 1].role !== 'user') {
      msgs.push({ role: 'user', content: '先ほどの質問への回答をお願いします。' });
    }
    return msgs;
  }

  // 外部LLMの SSE (サーバーが OpenAI 互換に揃えて返す) を messages[idx] に流し込む。
  // streamResponse は llama.cpp 向けの救済 (コンテキスト判定・思考の昇格) を含み、
  // 外部モデルには当てはまらないので、ここは素直に content / reasoning だけ拾う
  async function streamCloudInto(res, idx, { keepStatus = false } = {}) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let content = '';
    let thinking = '';
    let buffer = '';
    let usage = null;
    let finish = null;
    const flush = () => setMessages(prev => {
      const cur = prev[idx];
      if (!cur) return prev;
      const copy = [...prev];
      // <think> タグ形式の思考 (ローカルモデルの突き合わせ段階で出る) は思考欄へ
      let c = content, t = thinking;
      const tm = c.match(/^\s*<think>([\s\S]*?)(<\/think>)?([\s\S]*)$/);
      if (tm) { t = (t ? t + '\n' : '') + tm[1].trim(); c = tm[2] ? tm[3].replace(/^\s+/, '') : ''; }
      copy[idx] = { ...cur, content: c, thinking: t, agentStatus: keepStatus ? cur.agentStatus : null };
      return copy;
    });
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split('\n\n');
      buffer = events.pop() || '';
      for (const event of events) {
        const dataLines = event.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6));
        if (dataLines.length === 0) continue;
        const dataStr = dataLines.join('\n');
        if (dataStr === '[DONE]') continue;
        let json;
        try { json = JSON.parse(dataStr); } catch { continue; }
        // サーバーはプロバイダのエラーを data 内の error で知らせる (ヘッダ送信後なので)
        if (json.error) throw new Error(json.error.message || String(json.error));
        const delta = json.choices?.[0]?.delta || {};
        if (delta.reasoning_content) thinking += delta.reasoning_content;
        if (delta.content) content += delta.content;
        if (json.choices?.[0]?.finish_reason) finish = json.choices[0].finish_reason;
        if (json.usage) usage = { promptTokens: json.usage.prompt_tokens || 0, completionTokens: json.usage.completion_tokens || 0 };
        flush();
      }
    }
    flush();
    return { content, thinking, usage, lengthCapped: finish === 'length' };
  }

  // 外部LLMに問い合わせて messages[idx] を回答で置き換える (共通本体)。
  // localAttempt = 置き換える前のローカル回答 (バッジから見られるよう残す)。
  // genMedia = ローカルのツールが生成した画像/音声 (外部LLMがマーカーを書かなくても末尾に補う)
  async function runCloudAnswer({ idx, requestMessages, reason, localAttempt, localThinking, controller, genMedia }) {
    const st = cloudLlmStatus || {};
    const ragPolicy = st.ragPolicy || 'redact';
    // RAG の資料を伏せる (send 以外)。伏せた本文は abstract の材料にだけ使い、外部には出さない
    const redaction = ragPolicy === 'send'
      ? { messages: requestMessages, privateTexts: [], redacted: 0 }
      : redactPrivateForCloud(requestMessages);
    const meta = {
      provider: st.provider, label: st.label || st.provider, model: st.model,
      reason, localAttempt: localAttempt || '', localThinking: localThinking || '',
      ragPolicy, redacted: redaction.redacted,
      pending: true,
    };
    setMessages(prev => {
      const cur = prev[idx];
      if (!cur) return prev;
      const copy = [...prev];
      copy[idx] = {
        ...cur,
        content: '', thinking: '',
        agentStatus: `🌩️ 外部LLM (${cloudLlmLabel(st)}) に問い合わせ中...`,
        cloudLlm: meta,
        // ローカルの終了状態は置き換え後の表示・判定を汚すのでクリア
        ctxExhausted: false, ctxErrorDetail: '', lengthCapped: false, loopDetected: false,
        thinkingOnly: false, rescueFailed: false, tokenInfo: null,
      };
      return copy;
    });
    console.log(`[外部LLM] ${cloudLlmLabel(st)} へ問い合わせ (理由: ${reason}, ragPolicy=${ragPolicy}, messages=${requestMessages.length}件, 伏せた資料=${redaction.redacted}件)`);

    const setStatus = (text) => setMessages(prev => {
      const cur = prev[idx];
      if (!cur) return prev;
      const copy = [...prev];
      copy[idx] = { ...cur, agentStatus: text };
      return copy;
    });
    const postCloud = async (messagesToSend, { keepStatus = false } = {}) => {
      const res = await fetch('/cloud/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: messagesToSend,
          stream: true,
          max_tokens: appConfig.chatMaxTokens || 8192,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        let msg = `API Error: ${res.status}`;
        try { const j = await res.json(); if (j?.error) msg = j.error; } catch {}
        throw new Error(msg);
      }
      return streamCloudInto(res, idx, { keepStatus });
    };

    let out;
    try {
      if (ragPolicy === 'abstract') {
        // ─── abstract: 資料は送らず、ローカルLLMが機密を伏せた「一般化した質問」を作って送る ───
        // 1) ローカルで一般化  2) 外部に一般化質問だけを送る  3) ローカルで資料と突き合わせて最終回答
        const lastUser = [...requestMessages].reverse().find(m => m.role === 'user' && !isCloudPrivateText(m.content));
        const question = typeof lastUser?.content === 'string' ? lastUser.content
          : (lastUser?.content || []).filter(p => p?.type === 'text').map(p => p.text).join('\n');
        let context = redaction.privateTexts.join('\n\n');
        if (context.length > 40000) context = context.slice(0, 40000) + '\n…(省略)';
        const fill = (tpl, vars) => String(tpl || '').replace(/\{(\w+)\}/g, (_, k) => vars[k] != null ? vars[k] : '');

        setStatus('🔒 機密情報を伏せた一般化質問をローカルLLMで作成中...');
        const generalQuestion = await localCompletion([
          { role: 'user', content: fill(st.abstractPrompt, { question, context: context || '(資料なし)' }) },
        ], { maxTokens: 768, signal: controller.signal });
        if (!generalQuestion) throw new Error('一般化した質問を作れなかったため、外部には何も送っていません');
        meta.sentQuestion = generalQuestion;
        console.log(`[外部LLM] 一般化した質問: ${generalQuestion}`);

        setStatus(`🌩️ 外部LLM (${cloudLlmLabel(st)}) に一般化した質問で問い合わせ中...`);
        const general = await postCloud([
          { role: 'system', content: buildCloudSystemPrompt() },
          { role: 'user', content: generalQuestion },
        ], { keepStatus: true });
        meta.generalAnswer = general.content;
        out = general;

        if (st.abstractCompose !== false && context) {
          // 外部の一般的な回答と手元の資料をローカルで突き合わせる。外部には何も追加送信しない
          setStatus('🔒 外部LLMの回答と手元の資料をローカルLLMで突き合わせ中...');
          const sp = appConfig.systemPrompts || {};
          let composeSystem = buildCloudSystemPrompt();
          if (sp.rag) composeSystem += '\n\n' + sp.rag;
          const composeUser = fill(st.composePrompt, { question, context, generalQuestion, generalAnswer: general.content });
          const res = await fetchWithRetry('/v1/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: chatModel,
              messages: [{ role: 'system', content: composeSystem }, { role: 'user', content: composeUser }],
              stream: true,
              stream_options: { include_usage: true },
              temperature: appConfig.temperature,
              top_k: appConfig.topK,
              top_p: appConfig.topP,
              max_tokens: appConfig.agentContext?.largePredict || appConfig.chatMaxTokens || 8192,
              cache_prompt: true,
            }),
            signal: controller.signal,
          });
          if (!res.ok) throw new Error(`ローカルLLM API Error: ${res.status}`);
          const composed = await streamCloudInto(res, idx, { keepStatus: true });
          if (composed.content.trim()) {
            out = { ...general, content: composed.content, thinking: composed.thinking, lengthCapped: composed.lengthCapped };
            meta.composed = true;
          } else {
            // 突き合わせが空 (思考のみ等) なら外部の一般的な回答をそのまま見せる
            console.warn('[外部LLM] ローカルの突き合わせが空 → 外部の一般的な回答をそのまま表示');
            setMessages(prev => {
              const cur = prev[idx];
              if (!cur) return prev;
              const copy = [...prev];
              copy[idx] = { ...cur, content: general.content, thinking: general.thinking };
              return copy;
            });
          }
        }
      } else {
        out = await postCloud(redaction.messages);
      }
    } catch (e) {
      // 失敗・中断でも「問い合わせ中」のまま残さない (バッジと聞き直しボタンの出し分けに効く)。
      // 本文の扱い (ローカル回答に戻す / エラー追記) は呼び出し元が決める
      setMessages(prev => {
        const cur = prev[idx];
        if (!cur) return prev;
        const copy = [...prev];
        copy[idx] = {
          ...cur,
          agentStatus: null,
          cloudLlm: { ...meta, pending: false, ...(e.name === 'AbortError' ? {} : { error: e.message }) },
        };
        return copy;
      });
      throw e;
    }

    // ツールが生成した画像/音声のマーカーを補完 (streamResponse の fixGenMarkers の簡易版)
    let finalContent = out.content;
    for (const a of (genMedia?.audios || [])) {
      if (!finalContent.includes(a.url)) finalContent += `\n\n[[gen_audio:${a.url}|${encodeURIComponent(a.text || '')}]]`;
    }
    for (const im of (genMedia?.images || [])) {
      if (!finalContent.includes(im.url)) finalContent += `\n\n[[gen_image:${im.url}|${encodeURIComponent(im.prompt || '')}]]`;
    }
    for (const md of (genMedia?.models || [])) {
      if (!finalContent.includes(md.url)) finalContent += `\n\n${modelMarker(md)}`;
    }
    setMessages(prev => {
      const cur = prev[idx];
      if (!cur) return prev;
      const copy = [...prev];
      copy[idx] = {
        ...cur,
        content: finalContent,
        cloudLlm: { ...meta, pending: false, usage: out.usage, lengthCapped: out.lengthCapped },
        agentStatus: out.lengthCapped
          ? (meta.composed
            ? '✂️ ローカルLLM の最大出力トークンに達したため途中で終了しました。'
            : '✂️ 外部LLM の最大出力トークン (config の cloudLlm.maxTokens) に達したため途中で終了しました。')
          : null,
      };
      return copy;
    });
    markChatDirty();
    loadCloudLlmStatus();   // 利用回数の表示を更新
    return out;
  }

  // 「外部LLMに聞き直す」: messages[idx] (最後の assistant) を外部LLMの回答で置き換える。
  // opts.controller が渡された時は sendMessage の途中 (自動エスカレーション) からの呼び出しで、
  // isLoading / abortRef は呼び出し元が管理する
  async function escalateToCloud(idx, reason, opts = {}) {
    const own = !opts.controller;
    if (own && isLoading) return;
    if (!confirmCloudSend()) return false;
    const snapshot = await peekMessages();
    const target = snapshot[idx];
    if (!target || target.role !== 'assistant') return false;
    const controller = opts.controller || new AbortController();
    if (own) {
      setIsLoading(true);
      abortRef.current = controller;
      setError('');
    }
    try {
      const requestMessages = buildCloudRequestMessages(snapshot.slice(0, idx), target);
      await runCloudAnswer({
        idx, requestMessages, reason,
        localAttempt: target.content || '', localThinking: target.thinking || '',
        controller,
      });
      return true;
    } catch (e) {
      if (e.name === 'AbortError') {
        setMessages(prev => {
          const cur = prev[idx];
          if (!cur) return prev;
          const copy = [...prev];
          copy[idx] = { ...cur, agentStatus: null, cloudLlm: cur.cloudLlm ? { ...cur.cloudLlm, pending: false } : undefined };
          return copy;
        });
      } else {
        // 失敗したらローカルの回答を戻し、失敗理由をバッジに残す
        console.warn(`[外部LLM] 失敗: ${e.message}`);
        setMessages(prev => {
          const cur = prev[idx];
          if (!cur) return prev;
          const copy = [...prev];
          copy[idx] = {
            ...cur,
            content: target.content || '',
            thinking: target.thinking || '',
            agentStatus: null,
            cloudLlm: { ...(cur.cloudLlm || {}), pending: false, error: e.message },
          };
          return copy;
        });
        setError(`外部LLM: ${e.message}`);
      }
      return false;
    } finally {
      if (own) finishGeneration(controller);
    }
  }

  // sendMessage の最後に呼ぶ自動エスカレーション。
  // cloudLlm.autoEscalate が true で、最後の回答にローカルの限界の印があれば外部LLMに聞き直す
  async function maybeAutoEscalate(controller) {
    const st = cloudLlmStatus;
    if (!st?.enabled || !st.configured || !st.autoEscalate) return;
    if (cloudLlmEnabled) return;   // 既に外部LLMで回答している
    const snapshot = await peekMessages();
    const idx = snapshot.length - 1;
    const reason = detectLocalLimit(snapshot[idx]);
    if (!reason) return;
    console.warn(`[外部LLM] ローカルの限界を検知 (${reason}) → 自動で外部LLMに聞き直します`);
    await escalateToCloud(idx, reason, { controller });
  }

  // ローカル推論がエラーで落ちた時 (llama-server 停止・タイムアウト等) の自動エスカレーション。
  // assistant の受け皿がまだ無ければ作ってから聞き直す
  async function maybeEscalateAfterError(controller) {
    const st = cloudLlmStatus;
    if (!st?.enabled || !st.configured || !st.autoEscalate || st.autoTriggers?.error === false) return;
    if (cloudLlmEnabled) return;
    const snapshot = await peekMessages();
    let idx = snapshot.length - 1;
    if (idx < 0) return;
    if (snapshot[idx].cloudLlm) return;   // 外部LLM自体のエラー。二重に投げない
    if (snapshot[idx].role !== 'assistant') {
      if (snapshot[idx].role !== 'user') return;
      setMessages(prev => [...prev, { role: 'assistant', content: '', thinking: '' }]);
      idx += 1;
    }
    console.warn('[外部LLM] ローカル推論のエラー → 自動で外部LLMに聞き直します');
    await escalateToCloud(idx, 'error', { controller });
  }

  async function continueGeneration(idx) {
    const target = messages[idx];
    if (!target || target.role !== 'assistant') return;

    // 続きも保存対象にする。開き直したチャットで続きを生成した場合、ここで印を
    // 立てないと、次に何か送信するまで続きが保存されない (リロードで消える)
    markChatDirty();
    setIsLoading(true);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const now = new Date();
      const dateStr = now.toLocaleDateString('ja-JP', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
      // システムプロンプトは config.systemPrompts.base を使用（{date}を展開）
      const sp = appConfig.systemPrompts || {};
      const fillTemplate = (str, vars) => (str || '').replace(/\{(\w+)\}/g, (_, k) => vars[k] != null ? vars[k] : '');
      let systemPrompt = fillTemplate(sp.base || '', { date: dateStr });
      // 続きの生成でも数式の書き方は保つ（前半だけ LaTeX で後半が地の文になると、
      // 1つの回答の中で数式の見た目が食い違う）
      if (sp.math) systemPrompt += '\n\n' + sp.math;

      // idxまでの会話履歴 + thinking情報を引き継ぎ、続きを促す
      // コンパクション済みの会話では、最後のマーカーより前は要約で置き換える
      // （通常送信時と同じ扱いにしてコンテキスト溢れを防ぐ）
      const upTo = messages.slice(0, idx);
      let contMarkerIdx = -1;
      for (let i = upTo.length - 1; i >= 0; i--) {
        if (upTo[i].role === 'compaction') { contMarkerIdx = i; break; }
      }
      const contSummary = contMarkerIdx >= 0
        ? [{ role: 'system', content: `【これまでの会話の要約】\n以下はコンテキスト節約のため要約された、それ以前の会話の内容です。\n\n${upTo[contMarkerIdx].content}` }]
        : [];
      const history = contSummary.concat(upTo.slice(contMarkerIdx + 1)
        .filter(m => m.role !== 'compaction')
        .map(m => {
        const hasImages = m.images && m.images.length > 0;
        // インライン添付ファイルは表示用 content に含まれないので、送信前に全文を展開する
        const contentText = expandInlineTextFiles(m, m.content);
        if (!hasImages) return { role: m.role, content: contentText };
        // OpenAI互換: content配列形式
        const content = [];
        if (contentText) content.push({ type: 'text', text: contentText });
        for (const img of m.images) {
          const dataUrl = img.base64.startsWith('data:')
            ? img.base64
            : `data:image/png;base64,${img.base64}`;
          content.push({ type: 'image_url', image_url: { url: dataUrl } });
        }
        return { role: m.role, content };
      }));

      // 途中までの思考+応答を「部分応答」として追加し、続きを書くよう促す
      const partial = [target.thinking ? `<think>${target.thinking}</think>` : '', target.content || ''].filter(Boolean).join('\n').trim();
      // 中断応答の続きでも、ユーザー設定の役割を維持する
      const nudgeMessages = [
        { role: 'system', content: applyRolePrompt(systemPrompt, chatRole) },
        ...history,
      ];
      if (partial) {
        nudgeMessages.push({ role: 'assistant', content: partial });
        nudgeMessages.push({ role: 'user', content: '思考が途中で止まっています。続きから応答を完成させてください。必要な思考は手短に済ませ、ユーザーへの回答を必ず出力してください。' });
      } else {
        nudgeMessages.push({ role: 'user', content: '先ほどの質問への回答をお願いします。簡潔に答えてください。' });
      }

      const llamaOptions = {
        max_tokens: appConfig.agentContext?.largePredict || appConfig.chatMaxTokens || 8192,
        top_k: appConfig.topK,
        top_p: appConfig.topP,
        temperature: appConfig.temperature,
        // 繰り返し/思考ループ対策
        repeat_penalty: appConfig.repeatPenalty,
        repeat_last_n: appConfig.repeatLastN,
        presence_penalty: appConfig.presencePenalty,
        frequency_penalty: appConfig.frequencyPenalty,
        dry_multiplier: appConfig.dryMultiplier,
        dry_base: appConfig.dryBase,
        dry_allowed_length: appConfig.dryAllowedLength,
        dry_penalty_last_n: appConfig.dryPenaltyLastN,
        cache_prompt: true,
        // 続き生成もユーザーに見せる最終応答なので、繰り返しペナルティを外す
        // (relaxSamplersAlways。理由は sendMessage の relaxSamplers のコメント参照)
        ...(appConfig.relaxSamplersAlways !== false ? {
          repeat_penalty: 1.0,
          dry_multiplier: 0,
          presence_penalty: 0,
          frequency_penalty: 0,
        } : {}),
      };

      const res = await fetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: chatModel,
          messages: nudgeMessages,
          stream: true,
          stream_options: { include_usage: true },
          ...llamaOptions,
        }),
        signal: controller.signal,
      });

      if (!res.ok) throw new Error(`API Error: ${res.status}`);

      // 既存メッセージに追記するため、いったん読み込みしながら直接更新
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let addedContent = '';
      let addedThinking = '';
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split('\n\n');
        buffer = events.pop() || '';
        for (const event of events) {
          const dataLines = event.split('\n')
            .filter(l => l.startsWith('data: '))
            .map(l => l.slice(6));
          if (dataLines.length === 0) continue;
          const dataStr = dataLines.join('\n');
          if (dataStr === '[DONE]') continue;
          try {
            const json = JSON.parse(dataStr);
            const delta = json.choices?.[0]?.delta || {};
            if (delta.reasoning_content) addedThinking += delta.reasoning_content;
            if (delta.content) addedContent += delta.content;

            // <think>タグ形式も処理
            let displayAddedContent = addedContent;
            let displayAddedThinking = addedThinking;
            const thinkMatch = addedContent.match(/^<think>([\s\S]*?)(<\/think>)?([\s\S]*)$/);
            if (thinkMatch) {
              const tagThinking = thinkMatch[1] || '';
              const closed = !!thinkMatch[2];
              const afterThink = thinkMatch[3] || '';
              displayAddedThinking = (addedThinking + tagThinking).trim();
              displayAddedContent = closed ? afterThink.trim() : '';
            }

            // 既存メッセージに追記
            setMessages(prev => {
              const copy = [...prev];
              const orig = copy[idx];
              copy[idx] = {
                ...orig,
                content: (target.content || '') + displayAddedContent,
                thinking: (target.thinking || '') + (displayAddedThinking ? '\n\n[続き]\n' + displayAddedThinking : ''),
              };
              return copy;
            });
          } catch {}
        }
      }
      // 最後まで書けたので「中断された応答」の印を外す
      // (途中で止めた場合は stopGeneration が付け直す)
      setMessages(prev => {
        if (!prev[idx]?.interrupted) return prev;
        const copy = [...prev];
        copy[idx] = { ...copy[idx], interrupted: false };
        return copy;
      });
    } catch (e) {
      if (e.name !== 'AbortError') setError(e.message);
    } finally {
      finishGeneration(controller);
    }
  }

  // ─── チャットの保存 ───
  // 画面の今の状態を保存用のスナップショットにする。
  // latestChatRef は描画のたびに更新するので、古い描画で登録されたハンドラ
  // (popstate / pagehide) からも「今の状態」を保存できる
  function snapshotChat() {
    return {
      id: chatId,
      title: chatTitle,
      messages,
      role: chatRole || '',
      documents,
      // チャット欄トグルの状態もチャットごとに保存する
      // (「この会話は資料を読む会話」「この会話はDrive作業」のような使い分けを
      //  チャットを切り替えても維持するため)
      toggles: {
        webSearch: webSearchEnabled,
        persistentRag: persistentRagEnabled,          // 旧形式 (後方互換のため残す)
        persistentRagCategory,                        // 新形式: 'off'/'all'/''/カテゴリ名
        gdrive: gdriveEnabled,
        git: gitEnabled,
        cloudLlm: cloudLlmEnabled,
      },
    };
  }
  latestChatRef.current = snapshotChat();

  // スナップショットをサーバーへ保存する。戻り値: 保存できたら true。
  // 保存は直列に流す (切替時の保存と自動保存が前後して、古い内容で上書きしないため)。
  // unloading: ページを閉じる途中の保存。後続の処理が走る保証が無いので、キューを
  //   通さず今すぐ送る。keepalive (ページが消えても送信を続ける) は本文 64KB までという
  //   ブラウザの制限があるため、収まる時だけ付ける
  function saveChatSnapshot(snap, { unloading = false } = {}) {
    const msgs = snap.messages || [];
    const docs = snap.documents || [];
    if (msgs.length === 0 && docs.length === 0) return Promise.resolve(false);
    const body = JSON.stringify({
      title: snap.title || deriveChatTitle(msgs) || '無題',
      messages: msgs,
      role: snap.role || '',
      documents: docs.map(d => ({ name: d.name, text: d.text, chunks: d.chunks, embeddings: d.embeddings })),
      toggles: snap.toggles,
    });
    const post = (keepalive) => fetch(`/chats/${snap.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive,
    });
    if (unloading) {
      post(new Blob([body]).size < 60000).catch(() => {});
      return Promise.resolve(true);
    }
    const run = async () => {
      try {
        const res = await post(false);
        if (!res.ok) {
          let msg = `HTTP ${res.status}`;
          try { msg = (await res.json()).error || msg; } catch {}
          throw new Error(msg);
        }
        loadChatList();
        return true;
      } catch (e) {
        // 黙って失敗すると「保存されたはずの会話が無い」ことに後で気付く
        console.warn(`[チャット保存] ${snap.id} の保存に失敗:`, e.message);
        setError(`チャットを保存できませんでした: ${e.message}`);
        return false;
      }
    };
    const queued = saveQueueRef.current.then(run, run);
    saveQueueRef.current = queued;
    return queued;
  }

  // 今の画面の状態で保存する (messages / title だけ差し替え可)
  function saveChat(id, msgs, title) {
    return saveChatSnapshot({ ...latestChatRef.current, id, messages: msgs, title });
  }

  // ─── チャットを離れる直前の保存 ───
  // 未保存の変更 (生成中に止めた質問と途中までの応答、デバウンス待ちの自動保存) を
  // 保存に回し、離れる時点の最新 messages を返す。保存の完了は待たない。
  // これが無いと、自動保存 (生成中は停止・完了後も1.5秒待ち) が走る前に画面が
  // 切替先のチャットで上書きされ、最後のやり取りが消える
  async function flushCurrentChat() {
    if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = null; }
    // 描画待ちの更新 (ストリームの最後の数文字・停止時の後始末) も含めて読む。
    // 古い描画のハンドラから呼ばれても読めるよう、世代ガードを通さず直接読む
    const latest = await new Promise(resolve => {
      setMessagesRaw(prev => { resolve(prev); return prev; });
    });
    if (messagesDirtyRef.current) {
      messagesDirtyRef.current = false;
      saveChatSnapshot({ ...latestChatRef.current, messages: latest });
    }
    return latest;
  }

  // 表示中のチャットを切り離す。以降、このチャットで動いていた処理からの
  // setMessages は画面にも保存にも反映されない (世代ガード)
  function detachCurrentChat(latestMessages) {
    detachedMsgsRef.current = latestMessages || [];
    chatGenRef.current += 1;
    messagesDirtyRef.current = false;
    if (window.speechSynthesis) window.speechSynthesis.cancel();
    setSpeakingIndex(-1);
    setShowRoleEditor(false);
  }

  // opts.saveCurrent: 離れる前に今のチャットを保存するか (削除したチャットから離れる時は false)
  async function loadChat(id, { saveCurrent = true } = {}) {
    // 読み込み中に別のチャットが選ばれたら、古い方の結果は捨てる
    // (応答が前後すると、選んだのと違うチャットが開く)
    const seq = ++chatLoadSeqRef.current;
    setChatLoading(true);
    try {
      const [res, latest] = await Promise.all([
        fetch(`/chats/${id}`),
        saveCurrent ? flushCurrentChat() : Promise.resolve([]),
      ]);
      if (!res.ok) throw new Error(`Chat not found: ${id}`);
      const data = await res.json();
      if (seq !== chatLoadSeqRef.current) return;
      detachCurrentChat(latest);
      setChatId(id);
      setChatTitle(data.title || '');
      setChatRole(data.role || '');
      setMessagesRaw(data.messages || []);
      setDocuments(data.documents || []);
      // チャット欄トグルの復元。保存されていない古いチャットは既定値に戻す
      // (残したままだと直前に開いていたチャットの状態を引き継いでしまう)
      // 保存が無い項目は settings.json の前回状態 (無ければ config の既定値) に戻す
      const tg = data.toggles || {};
      const dflt = getDefaultToggles();
      setWebSearchEnabled(tg.webSearch !== undefined ? !!tg.webSearch : dflt.webSearch);
      // 永続RAG: 新形式 (カテゴリ) を優先し、旧形式 (ON/OFF) は 'all'/'off' に読み替える
      if (tg.persistentRagCategory !== undefined) setPersistentRagCategory(String(tg.persistentRagCategory));
      else if (tg.persistentRag !== undefined) setPersistentRagCategory(tg.persistentRag ? 'all' : 'off');
      else setPersistentRagCategory(dflt.persistentRagCategory);
      setGdriveEnabled(tg.gdrive !== undefined ? !!tg.gdrive : dflt.gdrive);
      setGitEnabled(tg.git !== undefined ? !!tg.git : dflt.git);
      setCloudLlmEnabled(!!tg.cloudLlm);   // 課金が絡むので保存が無ければ OFF
    } finally {
      if (seq === chatLoadSeqRef.current) setChatLoading(false);
    }
  }

  async function newChat({ saveCurrent = true } = {}) {
    const seq = ++chatLoadSeqRef.current;   // 読み込み途中の loadChat があれば無効にする
    const latest = saveCurrent ? await flushCurrentChat() : [];
    if (seq !== chatLoadSeqRef.current) return;
    detachCurrentChat(latest);
    setChatLoading(false);
    setChatId(newChatId());
    setChatTitle('');
    setChatRole('');
    setCloudLlmEnabled(false);   // 外部LLM (課金) は新規チャットでは常に OFF から
    setMessagesRaw([]);
    setDocuments([]);
    setChatTextFiles([]);  // 送信前のインライン添付も破棄
    // チャット欄トグルは「最後に使った状態」(settings.json) に戻す。
    // settings.json に保存が無い (初回起動) 場合は config の既定値。
    // 新規チャットでも前回の 🌐/📚 の使い方をそのまま引き継ぐ (チャットモデルと同じ扱い)
    const dflt = getDefaultToggles();
    setPersistentRagCategory(dflt.persistentRagCategory);
    setWebSearchEnabled(dflt.webSearch);
    setGdriveEnabled(dflt.gdrive);
    setGitEnabled(dflt.git);
  }

  async function deleteChat(id) {
    // 生成中のチャットを消すと、進行中のストリームが行き場を失う
    if (id === chatId && !confirmLeaveWhileGenerating('このチャットを削除')) return;
    try {
      if (id === chatId) {
        // 消すチャットの保存待ち (デバウンス中の自動保存) を捨てる。
        // 残すと、削除の直後に保存が走ってチャットが復活する
        if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = null; }
        messagesDirtyRef.current = false;
      }
      // 送信済みの保存が削除の後に届かないよう、保存キューが空くのを待ってから消す
      await saveQueueRef.current;
      const res = await fetch(`/chats/${id}`, { method: 'DELETE' });
      if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
      if (chatIdRef.current === id) await newChat({ saveCurrent: false });
      loadChatList();
    } catch (e) {
      setError(`チャットを削除できませんでした: ${e.message}`);
    }
  }

  // 初回読み込み（コンフィグ確認 → 認証判定）
  useEffect(() => {
    (async () => {
      try {
        const cfgRes = await fetch('/config');
        if (cfgRes.ok) {
          const cfg = await cfgRes.json();
          setAppConfig(prev => ({ ...prev, ...cfg }));
          // Web検索ON/OFFのデフォルト値はconfig.webSearchを反映
          setWebSearchEnabled(cfg.webSearch !== false);
          // 登録資料の検索は既定「使用しない」。毎チャットで検索したい運用向けに
          // config.ragEnabledByDefault: true で初期値を「すべての資料」にできる
          setPersistentRagCategory(cfg.ragEnabledByDefault === true ? 'all' : 'off');
          document.title = cfg.appName || 'OpenGeekLLMChat';
          if (cfg.accentColor) {
            const hex = cfg.accentColor;
            const r = parseInt(hex.slice(1,3),16), g = parseInt(hex.slice(3,5),16), b = parseInt(hex.slice(5,7),16);
            document.documentElement.style.setProperty('--accent', hex);
            document.documentElement.style.setProperty('--accent-dim', `rgba(${r},${g},${b},0.12)`);
            document.documentElement.style.setProperty('--accent-glow', `rgba(${r},${g},${b},0.25)`);
          }
          if (cfg.hasPassword) {
            setHasPassword(true);
            // 既存のセッションCookieが有効なら自動ログイン
            if (cfg.authenticated) setAuthenticated(true);
          } else {
            setHasPassword(false);
            setAuthenticated(true);
          }
        }
      } catch {}
    })();
  }, []);

  // 認証後にデータ読み込み
  const settingsLoadedRef = useRef(false);
  useEffect(() => {
    if (!authenticated) return;
    // 並行: チャット履歴・ファイル一覧・外部APIサーバー一覧・設定・永続RAG情報
    loadChatList();
    loadFileList();
    // Google Drive の接続状態 (ツール提供の可否判定に使う)
    loadGdriveStatus();
    // Git の利用可否とリポジトリ一覧 (ツール提供の可否判定に使う)
    loadGitStatus();
    // 外部LLM (有料API) の設定状態
    loadCloudLlmStatus();
    // 外部APIサーバー情報を取得 → embedding 可否を永続RAG判定に渡す (fetch重複回避)
    loadExternalServers().then(({ embeddingAvailable }) => {
      loadPersistentRagInfo(embeddingAvailable);
    });
    // URLに chat ID があればそのチャットを読み込み（失敗したらルートへリダイレクト）
    // 実際の読み込みは下の settings.json 取得後に行う (トグル未保存のチャットの初期値に
    // settings.json の前回トグル状態を使うため、順序を固定する)
    const urlId = getChatIdFromUrl();
    if (urlId) {
      // chatLoading=true で表示を待たせる
      setChatLoading(true);
    }
    (async () => {
      try {
        const [cfgRes, setRes] = await Promise.all([fetch('/config'), fetch('/settings')]);
        let cfg = null;
        if (cfgRes.ok) cfg = await cfgRes.json();
        if (setRes.ok) {
          const s = await setRes.json();
          if (s.chatModel) setChatModel(s.chatModel);
          else if (cfg?.defaultModel) setChatModel(cfg.defaultModel);
          // 前回マルチLLMワークフローを選んでいたら復元する
          // （存在しないIDだった場合は fetchOrchInfo 側で解除される）
          if (s.orchWorkflow) setOrchWorkflowId(s.orchWorkflow);
          // チャット欄トグル (🌐 Web検索 / 📚 登録資料 / Drive) の前回状態を復元する。
          // URL で既存チャットを開いている場合はそのチャットに保存された toggles が
          // 優先されるので、ここで上書きしない (loadChat 側で未保存項目の初期値として使う)
          if (s.toggles && typeof s.toggles === 'object') {
            savedTogglesRef.current = s.toggles;
            if (!urlId) {
              const dflt = getDefaultToggles(cfg || appConfig);
              setWebSearchEnabled(dflt.webSearch);
              setPersistentRagCategory(dflt.persistentRagCategory);
              setGdriveEnabled(dflt.gdrive);
              setGitEnabled(dflt.git);
            }
          }
        } else if (cfg?.defaultModel) {
          setChatModel(cfg.defaultModel);
        }
      } catch {}
      if (urlId) {
        loadChat(urlId)
          .catch(() => {
            // チャットが存在しない → ルートへリダイレクト（完全リロード）
            window.location.replace('/');
          });
      }
      // 設定読み込み完了後にフラグを立てる（自動保存を有効にする）
      setTimeout(() => { settingsLoadedRef.current = true; }, 1000);
    })();
  }, [authenticated]);

  // Google Drive の認可ポップアップからの完了通知を受ける
  // (callback ページが window.opener.postMessage({type:'gdrive-auth'}) を投げてくる)
  useEffect(() => {
    const onMessage = async (e) => {
      if (e.origin !== window.location.origin) return;   // 別オリジンからのメッセージは無視
      if (e.data?.type !== 'gdrive-auth') return;
      if (e.data.ok === false) {
        // 認可ポップアップ側で失敗（拒否・state切れ・ログイン切れ等）。パネルにも理由を出す
        setGdriveError(e.data.message || 'GDrive の連携に失敗しました');
        setRightPanelTab('gdrive');
        setGpuPanelOpen(true);
        await loadGdriveStatus();
        return;
      }
      setGdriveError('');
      const st = await loadGdriveStatus();
      if (st?.connected) {
        setGdriveEnabled(true);
        loadGdriveFiles('', '');
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // chatId変更時にURLを更新（pushState）
  // - 新規/既存チャット切替で /chat/<id> に書き換え
  // - ブラウザの戻る・進むに対応するため popstate も監視
  useEffect(() => {
    if (!authenticated) return;
    const desiredPath = `/chat/${chatId}`;
    if (window.location.pathname !== desiredPath) {
      window.history.pushState({ chatId }, '', desiredPath);
    }
  }, [chatId, authenticated]);

  // 生成中のページ離脱 (リロード・タブを閉じる・別ページへのリンク) を確認する。
  // 表示される文言はブラウザ標準のもので、こちらからは変えられない
  // (Chrome/Firefox とも独自メッセージは無視する仕様)。
  // preventDefault と returnValue の両方を設定するのは、仕様の新旧どちらの
  // ブラウザでもダイアログを出すため
  useEffect(() => {
    const onBeforeUnload = (e) => {
      if (!isLoadingRef.current) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // ブラウザの戻る・進むボタン対応
  // ハンドラは毎回の描画で差し替える (ref 経由)。登録時の描画の loadChat / newChat を
  // 握ったままだと、古い画面状態 (添付ドキュメント・トグル) で保存してしまう
  const onPopStateRef = useRef(null);
  onPopStateRef.current = () => {
    const urlId = getChatIdFromUrl();
    // 戻る/進むは popstate が飛んできた時点で既にURLが変わっているので、
    // 事前に止められない。中止を選んだ場合はURLを押し戻して元のチャットに留まる
    if (isLoadingRef.current && !confirmLeaveWhileGenerating('チャットを移動')) {
      window.history.pushState({ chatId }, '', `/chat/${chatId}`);
      return;
    }
    if (urlId && urlId !== chatId) {
      loadChat(urlId).catch(() => {
        // ロード失敗（存在しないIDなど）→ ルートへリダイレクト
        window.location.replace('/');
      });
    } else if (!urlId) {
      // URLが / になったら新規チャット
      newChat();
    }
  };
  useEffect(() => {
    if (!authenticated) return;
    const onPopState = () => onPopStateRef.current();
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [authenticated]);

  // グローバル設定の自動保存（変更時、設定読み込み完了後のみ）
  // チャットモデル・ワークフローに加えて、チャット欄トグル (🌐 Web検索 / 📚 登録資料カテゴリ /
  // Drive) の「最後に使った状態」も保存する。チャットを切り替えてトグルが変わった場合も
  // その状態が「最後に使った状態」として残る (次の新規チャットの初期値になる)。
  // 🌩️ 外部LLM (課金) は新規チャットで常に OFF にする方針のため保存しない。
  useEffect(() => {
    if (!settingsLoadedRef.current) return;
    const toggles = {
      webSearch: webSearchEnabled,
      persistentRagCategory,
      gdrive: gdriveEnabled,
      git: gitEnabled,
    };
    savedTogglesRef.current = toggles;
    const t = setTimeout(async () => {
      try {
        await fetch('/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chatModel, orchWorkflow: orchWorkflowId, toggles }),
        });
      } catch {}
    }, 500);
    return () => clearTimeout(t);
  }, [chatModel, orchWorkflowId, webSearchEnabled, persistentRagCategory, gdriveEnabled, gitEnabled]);

  // chatModel変更時、llama-serverのチャットモデルをロード（リスタート）
  useEffect(() => {
    if (!settingsLoadedRef.current) return;
    if (!chatModel) return;
    if (isLoading) return;  // 生成中はモデル切替しない
    let aborted = false;
    (async () => {
      try {
        // 現在ロード中モデルを確認、同じならスキップ
        const sres = await fetch('/models');
        if (!sres.ok) return;
        const sdata = await sres.json();
        // 既にロード中、または自動アンロードされた同じモデルなら何もしない
        // （リクエスト時に自動再ロードされるため）
        if (sdata.current === chatModel) return;
        if (sdata.autoUnloaded === chatModel) return;
        if (aborted) return;
        // モデル切替を要求
        setLoadingMessage(`モデル「${chatModel}」をロード中`);
        setError('');
        const res = await fetch('/models/load', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: chatModel }),
        });
        if (aborted) return;
        setLoadingMessage('');
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          // 詳細 (他に読み込まれているモデル・GPU使用量) は起動失敗のバナーに出す
          setError(`モデル切替失敗: ${String(data.error || res.status).split('\n')[0]}`);
          setDismissedStartErrorAt(null);
          fetchModels();
        } else {
          setError('');
        }
      } catch (e) {
        if (!aborted) {
          setLoadingMessage('');
          setError(`モデル切替エラー: ${e.message}`);
        }
      }
    })();
    return () => { aborted = true; };
  }, [chatModel, isLoading]);

  // モデル未ロード/起動中の状態をオレンジトーストで自動表示
  useEffect(() => {
    if (!authenticated || !connected) return;
    // ユーザーが手動でモデル切替中（既にloadingMessage設定済み）は上書きしない
    if (loadingMessage && loadingMessage.includes('をロード中') && !loadingMessage.includes('再ロード中')) return;
    // 起動に失敗している間は「ロード中」を出さない (失敗はバナーで表示する)
    if (modelStartError && !modelStarting) {
      if (loadingMessage === 'モデルを起動中' || loadingMessage === 'モデルをロード中'
          || (loadingMessage && (loadingMessage.includes('を再ロード中') || loadingMessage.includes('をロードします')))) {
        setLoadingMessage('');
      }
      return;
    }
    // 初回ロード待ち or アイドルアンロード状態（実際に起動中ではない）→ トースト不要
    // 実際に起動中(modelStarting=true)になってからトーストを出す
    if (firstLoadPending || (autoUnloadedName && !modelStarting)) {
      // 古い表示は消す
      if (loadingMessage && (loadingMessage.includes('を再ロード中') || loadingMessage.includes('をロードします'))) {
        setLoadingMessage('');
      }
      return;
    }
    if (modelStarting) {
      // ロード中: autoUnloadedName が分かれば「再ロード中」、なければ「起動中」
      if (autoUnloadedName) {
        setLoadingMessage(`モデル「${autoUnloadedName}」を再ロード中`);
      } else {
        setLoadingMessage(`モデルを起動中`);
      }
    } else if (!modelReady && availableModels.length > 0) {
      setLoadingMessage(`モデルをロード中`);
    } else {
      // ロード完了したら自動表示はクリア（ユーザー操作のloadingMessageは別経路）
      if (loadingMessage === 'モデルを起動中'
          || loadingMessage === 'モデルをロード中'
          || (loadingMessage && (loadingMessage.includes('を再ロード中') || loadingMessage.includes('をロードします')))) {
        setLoadingMessage('');
      }
    }
  }, [modelReady, modelStarting, autoUnloadedName, firstLoadPending, modelStartError, authenticated, connected, availableModels.length]);

  // 新規チャットで最初のユーザーメッセージから自動タイトル生成
  useEffect(() => {
    if (chatTitle) return;  // 既にタイトルがあれば何もしない
    if (isLoading) return;  // 生成中は待つ
    if (messages.length === 0) return;
    const title = deriveChatTitle(messages);
    if (title) setChatTitle(title);
  }, [messages, isLoading, chatTitle]);

  // メッセージ・ドキュメント・チャット欄トグル変更時に自動保存（1.5秒デバウンス）
  // ただし「履歴を開いただけ」では保存しない（並び順を維持するため）
  // messagesDirtyRef が true のときだけ保存する
  // (トグルのクリックは onClick 側で dirty を立てる。ロード時の復元 setState では
  //  dirty が立たないので、開いただけのチャットが保存し直されることはない)
  useEffect(() => {
    if (messages.length === 0 && documents.length === 0) return;
    if (isLoading) return;
    if (!messagesDirtyRef.current) return;  // dirty でなければ保存しない
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      messagesDirtyRef.current = false;  // 保存に回したらクリア
      saveChat(chatId, messages, chatTitle);
    }, 1500);
    return () => { if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = null; } };
    // デバウンス中にチャットを切り替えた場合、このタイマーは取り消されるが、
    // 切替側 (flushCurrentChat) が dirty を見て保存する
  }, [messages, documents, isLoading, chatRole, webSearchEnabled, persistentRagCategory, gdriveEnabled, gitEnabled, cloudLlmEnabled]);

  // ページを離れる時 (リロード・タブを閉じる・別ページへ移動) に未保存分を保存する。
  // 生成中の離脱で質問と途中までの応答が消えるのを防ぐ (自動保存は生成中は走らない)
  useEffect(() => {
    const onPageHide = () => {
      if (!messagesDirtyRef.current) return;
      const snap = latestChatRef.current;
      if (!snap) return;
      messagesDirtyRef.current = false;
      saveChatSnapshot(
        isLoadingRef.current ? { ...snap, messages: settleInterruptedMessages(snap.messages) } : snap,
        { unloading: true });
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, []);

  // ─── 起動失敗したモデルを手動で起動し直す (バナーの「再試行」) ───
  // /models/load はサーバー側の「失敗直後は自動で起動し直さない」制限を受けない
  async function retryModelStart() {
    const name = modelStartError?.model;
    if (!name) return;
    setModelStartError(null);
    setModelStarting(true);
    setLoadingMessage(`モデル「${name}」をロード中`);
    try {
      const res = await fetch('/models/load', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) setDismissedStartErrorAt(null);
    } catch (e) {
      setError(`モデル起動エラー: ${e.message}`);
    } finally {
      setLoadingMessage('');
      fetchModels();
    }
  }

  // ─── エラー自動消去 ───
  useEffect(() => {
    if (error) {
      const t = setTimeout(() => setError(''), 5000);
      return () => clearTimeout(t);
    }
  }, [error]);

  const totalChunks = documents.reduce((s, d) => s + d.chunks.length, 0);

  // ─── ログイン処理 ───
  const [loginPassword, setLoginPassword] = useState('');
  const [loginError, setLoginError] = useState('');
  const [loginLoading, setLoginLoading] = useState(false);

  async function handleLogin(e) {
    if (e) e.preventDefault();
    setLoginLoading(true);
    setLoginError('');
    try {
      const res = await fetch('/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: loginPassword }),
      });
      const data = await res.json();
      if (data.ok) {
        setAuthenticated(true);
      } else {
        setLoginError(data.error || 'パスワードが正しくありません');
      }
    } catch {
      setLoginError('接続に失敗しました');
    } finally {
      setLoginLoading(false);
    }
  }

  // ─── ログイン画面 ───
  if (hasPassword === null) {
    // 読み込み中
    return (
      <div className="login-screen">
        <div className="login-card">
          <div className="login-icon" />
          <div className="login-sub">読み込み中...</div>
        </div>
      </div>
    );
  }

  if (hasPassword && !authenticated) {
    return (
      <div className="login-screen">
        <div className="login-card">
          <div className="login-icon" />
          <div className="login-title">{appConfig.appName}</div>
          <div className="login-sub">続行するにはパスワードを入力してください</div>
          <form onSubmit={handleLogin}>
            <input
              className="login-input"
              type="password"
              placeholder="パスワード"
              value={loginPassword}
              onChange={e => setLoginPassword(e.target.value)}
              autoFocus
            />
            <button className="login-btn" type="submit" disabled={loginLoading}>
              {loginLoading ? '認証中...' : 'ログイン'}
            </button>
          </form>
          {loginError && <div className="login-error">{loginError}</div>}
        </div>
      </div>
    );
  }

  return (
    <div className="app-layout">
      {/* ── Sidebar Overlay ── */}
      <div className={`sidebar-overlay ${sidebarOpen ? 'open' : ''}`} onClick={() => setSidebarOpen(false)} />

      {/* ── Sidebar ── */}
      <div className={`sidebar ${sidebarOpen ? 'open' : ''}`}>
        <button className="sidebar-close-btn" onClick={() => setSidebarOpen(false)} title="サイドバーを閉じる">×</button>
        <div className="sidebar-header">
          <div className="logo">
            <div className="logo-icon"></div>
            <div className="logo-text">{appConfig.logoMain} <span>{appConfig.logoSub}</span></div>
          </div>
          <div className="settings-group">
            <div className="setting-row">
              <span className="setting-label">
                チャットモデル
                {isLoading && <span className="setting-locked-hint" title="生成中はモデルを切り替えられません">🔒</span>}
                {!isLoading && chatModelLock && (
                  <span className="setting-locked-hint"
                    title={`外部API ${chatModelLock.servers.map(x => `#${x.id} (ポート ${x.port})`).join(', ')} がこのモデルを共用中です。`
                      + '別のモデルに切り替えると、外部APIはこのモデルを別の llama-server (LLM プールのワーカー) に移して使い続けます。'
                      + 'VRAM が足りないモデルには切り替えられません。'}>
                    🔗 外部APIと共用中
                  </span>
                )}
              </span>
              {/* 単一モデルと、マルチLLMワークフロー(config.jsonで定義)を同じ場所から選ぶ。
                  ワークフローは値を "wf:<id>" にして通常のモデル名と区別する */}
              <select
                className="setting-input"
                value={orchWorkflowId ? `wf:${orchWorkflowId}` : chatModel}
                onChange={e => {
                  const v = e.target.value;
                  if (v.startsWith('wf:')) setOrchWorkflowId(v.slice(3));
                  else { setOrchWorkflowId(''); setChatModel(v); }
                }}
                disabled={isLoading}
                title={isLoading ? '生成中はモデルを切り替えられません。停止してからやり直してください。' : ''}
              >
                {availableModels.length === 0 && <option value="">未接続</option>}
                {availableModels.map(m => {
                  const info = availableModelsInfo.find(x => x.name === m);
                  const label = info && info.ctx
                    ? `${m} (${info.ctx.toLocaleString()})`
                    : m;
                  // 外部APIが共用中で、切り替えると外部APIのモデルを移せない (VRAM 不足等) モデルは選べない
                  // (サーバー側でも 409 で止める)
                  const blockedReason = chatModelLock?.blocked?.[m];
                  return <option key={m} value={m} disabled={!!blockedReason}>{blockedReason ? `${label} — 切替不可: ${blockedReason}` : label}</option>;
                })}
                {orchInfo.enabled && (orchInfo.workflows || []).length > 0 && (
                  <optgroup label="🎼 マルチLLM（ワークフロー）">
                    {orchInfo.workflows.map(w => (
                      <option key={w.id} value={`wf:${w.id}`} title={w.description || ''}>
                        {w.name}（{(w.nodes || []).filter(n => n.type !== 'output').length}モデル）
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
              {orchWorkflowId && (
                <div className="orch-selected-hint">
                  {(orchInfo.workflows.find(w => w.id === orchWorkflowId) || {}).description
                    || '複数モデルが連携して回答します'}
                  <span className="orch-selected-note">ツール実行・画像添付は使えません</span>
                </div>
              )}
            </div>
            <div className="nav-link-row">
              <a className="tuning-link" href="/tuning.html" title="ファインチューニング管理画面を開く"
                onClick={e => { if (!confirmLeaveWhileGenerating('他の画面へ移動')) e.preventDefault(); }}>
                🧠 ファインチューニング
              </a>
              {appConfig.ml?.enabled && (
                <a className="tuning-link" href="/ml.html" title="機械学習データテーブル管理を開く"
                  onClick={e => { if (!confirmLeaveWhileGenerating('他の画面へ移動')) e.preventDefault(); }}>
                  🤖 機械学習
                </a>
              )}
              {(appConfig.ocr?.enabled || appConfig.htmlRag?.enabled) && (
                <a className="tuning-link" href="/rag.html" title="PDFのOCR登録とHTML/Webページ登録で永続RAGにドキュメントを追加する画面を開く"
                  onClick={e => { if (!confirmLeaveWhileGenerating('他の画面へ移動')) e.preventDefault(); }}>
                  📚 永続RAG(OCR、HTML登録)
                </a>
              )}
            </div>
          </div>
        </div>

        {/* ── Chat History ── */}
        <div className="chat-history-panel" style={{ height: chatHistoryHeight }}>
          <div className="chat-history-header">
            <span className="chat-history-title">チャット履歴</span>
            <button className="new-chat-btn" onClick={() => {
              if (!confirmLeaveWhileGenerating('新しいチャットを開始')) return;
              newChat(); if (window.innerWidth <= 768) setSidebarOpen(false);
            }}>+ 新規</button>
          </div>
          <div className="chat-history-list">
            {chatList.length === 0 ? (
              <div className="chat-history-empty">履歴なし</div>
            ) : (
              chatList.map(c => (
                <div
                  key={c.id}
                  className={`chat-history-item ${c.id === chatId ? 'active' : ''}`}
                  onClick={() => {
                    if (!confirmLeaveWhileGenerating('チャットを移動')) return;
                    loadChat(c.id).catch(e => {
                      setError(`チャットを開けませんでした: ${e.message}`);
                      loadChatList();   // 他の端末で消されたチャットが一覧に残っていた等
                    });
                    if (window.innerWidth <= 768) setSidebarOpen(false);
                  }}
                >
                  <div className="chat-history-item-info">
                    <div className="chat-history-item-title">{c.title}</div>
                    <div className="chat-history-item-meta">
                      {c.messageCount}件{c.docCount > 0 ? ` · ${c.docCount}文書` : ''} · {c.updatedAt ? new Date(c.updatedAt).toLocaleDateString('ja-JP') : ''}
                    </div>
                  </div>
                  <button
                    className="chat-history-item-copy"
                    onClick={async e => {
                      e.stopPropagation();
                      const url = `${window.location.origin}/chat/${c.id}`;
                      try {
                        await navigator.clipboard.writeText(url);
                        setError('');
                        setLoadingMessage(`✓ URLをコピーしました: ${url}`);
                        setTimeout(() => setLoadingMessage(''), 2000);
                      } catch {
                        setError(`URL: ${url}`);
                      }
                    }}
                    title="このチャットのURLをコピー"
                  >🔗</button>
                  <button
                    className="chat-history-item-delete"
                    onClick={e => { e.stopPropagation(); deleteChat(c.id); }}
                  >×</button>
                </div>
              ))
            )}
          </div>
        </div>

        {/* ── リサイズハンドル（チャット履歴 / ドキュメントの境界） ── */}
        <div
          className="sidebar-resize-handle"
          onPointerDown={startHistoryResize}
          title="ドラッグして高さを調整"
          role="separator"
          aria-orientation="horizontal"
        />

        {/* Server Files input (hidden, used by right sidebar button) */}
        <input
          type="file"
          ref={serverFileInputRef}
          style={{ display: 'none' }}
          onChange={e => { if (e.target.files[0]) uploadServerFile(e.target.files[0]); e.target.value = ''; }}
        />

        {/* ── Documents ── */}
        <div className="docs-panel">
          <div className="docs-header">
            <div className="docs-header-top">
              <div className="docs-title">
                ドキュメント
                {documents.length > 0 && <span className="docs-count">{documents.length}件 / {totalChunks}チャンク</span>}
              </div>
            </div>
            <div className="docs-actions">
              <button className="upload-btn" onClick={() => fileInputRef.current?.click()}>
                + アップロード
              </button>
              {documents.length > 0 && (
                <button className="upload-btn" style={{ background: 'var(--red-dim)', color: 'var(--red)' }} onClick={() => setDocuments([])}>
                  すべて削除
                </button>
              )}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              style={{ display: 'none' }}
              onChange={e => { handleFiles(e.target.files); e.target.value = ''; }}
            />
          </div>

          <div
            className={`docs-list ${dragActive ? 'drag-active' : ''}`}
            onDragOver={e => { e.preventDefault(); setDragActive(true); }}
            onDragLeave={e => {
              // 子要素間の遷移ではdragLeaveが発火するため、子に入った場合は無視
              if (e.currentTarget.contains(e.relatedTarget)) return;
              setDragActive(false);
            }}
            onDrop={handleDrop}
          >
            {documents.length === 0 && embeddingJobs.length === 0 && (
              <div className="docs-empty">
                <div className="docs-empty-icon">📂</div>
                <div className="docs-empty-text">
                  ファイルをここにドロップ
                </div>
                <div className="docs-empty-sub">txt, md, csv, json, コードファイル, PDF, 画像 対応</div>
              </div>
            )}
            {embeddingJobs.map((job) => (
              <div key={job.id} className="doc-item loading">
                <div className="doc-info">
                  <div className="doc-icon loading-icon"></div>
                  <div className="doc-meta">
                    <div className="doc-name">{job.name}</div>
                    <div className="doc-progress">
                      <div className="doc-progress-bar" style={{ width: `${(job.current / job.total) * 100}%` }} />
                    </div>
                    <div className="doc-progress-text">
                      Embedding生成中... {job.current}/{job.total} チャンク
                    </div>
                  </div>
                </div>
              </div>
            ))}
            {documents.map((doc, i) => (
              <div key={i} className="doc-item">
                <div className="doc-info">
                  <div className="doc-icon">📄</div>
                  <div className="doc-meta">
                    <div className="doc-name">{doc.name}</div>
                    <div className="doc-stats">{doc.chunks.length}チャンク · {(doc.text.length / 1000).toFixed(1)}K文字</div>
                  </div>
                </div>
                <button className="doc-remove" onClick={() => { setDocuments(prev => prev.filter((_, j) => j !== i)); markChatDirty(); }}>×</button>
              </div>
            ))}
          </div>
        </div>
        <a
          className="sidebar-settings-btn"
          href="/editconfig.html"
          title="config.json 編集"
          onClick={e => { if (!confirmLeaveWhileGenerating('他の画面へ移動')) e.preventDefault(); }}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="3"></circle>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
          </svg>
          <span>設定</span>
        </a>
      </div>

      {/* ── Chat Area ── */}
      <div className="chat-area">
        {chatLoading && (
          <div className="chat-loading-overlay">
            <div className="chat-loading-spinner" />
            <div className="chat-loading-text">チャットを読み込み中…</div>
          </div>
        )}
        <div className="chat-header">
          <div className="chat-header-left">
            <button className="menu-btn" onClick={() => setSidebarOpen(!sidebarOpen)}>☰</button>
            <div className={`status-dot ${connected ? 'connected' : ''}`} />
            <span className="chat-header-title">
              {!connected ? 'llama.cpp未接続'
                : orchWorkflowId
                  ? `🎼 ${(orchInfo.workflows.find(w => w.id === orchWorkflowId) || {}).name || 'マルチLLM'}`
                  : chatModel || 'モデル未選択'}
            </span>
            {messages.length > 0 && (
              <>
                <div className="chat-header-divider" />
                <input
                  className="chat-title-editable"
                  type="text"
                  value={chatTitle}
                  onChange={e => setChatTitle(e.target.value)}
                  onBlur={() => {
                    if (chatId && messages.length > 0) saveChat(chatId, messages, chatTitle || '無題');
                  }}
                  onKeyDown={e => {
                    if (e.key === 'Enter') e.target.blur();
                    if (e.key === 'Escape') e.target.blur();
                  }}
                  placeholder="タイトル未設定"
                  title="クリックで編集"
                />
                {chatRole && (
                  <button
                    className="role-indicator-btn"
                    onClick={() => setShowRoleEditor(v => !v)}
                    title={`役割設定済み:\n${chatRole}\n\nクリックで表示/編集`}
                  >
                    🎭
                  </button>
                )}
              </>
            )}
          </div>
          <div className="chat-header-right">
            <button className={`clear-btn ${gpuPanelOpen && rightPanelTab === 'files' ? 'gpu-btn-active' : ''}`} onClick={() => { setRightPanelTab('files'); setGpuPanelOpen(rightPanelTab !== 'files' || !gpuPanelOpen); loadFileList(); }}>
              📁 ファイル{fileList.length > 0 && ` (${fileList.length})`}
            </button>
            <button className={`clear-btn ${gpuPanelOpen && rightPanelTab === 'gpu' ? 'gpu-btn-active' : ''}`} onClick={() => { setRightPanelTab('gpu'); setGpuPanelOpen(rightPanelTab !== 'gpu' || !gpuPanelOpen); }}>
              {gpuData.some(g => g.gpus?.length > 0) && <span className="gpu-header-dot" />}
              GPU
            </button>
          </div>
        </div>

        <div className="messages-container" ref={containerRef}>
          {/* メッセージ送信後の役割編集モーダル */}
          {messages.length > 0 && showRoleEditor && (
            <div className="role-modal-overlay" onClick={() => setShowRoleEditor(false)}>
              <div className="role-modal" onClick={e => e.stopPropagation()}>
                <div className="role-modal-header">
                  <span>🎭 LLMの役割・指示</span>
                  <button className="role-modal-close" onClick={() => setShowRoleEditor(false)}>×</button>
                </div>
                <textarea
                  className="role-editor-textarea"
                  value={chatRole}
                  onChange={e => { setChatRole(e.target.value); markChatDirty(); }}
                  placeholder="例: あなたは熟練のPythonエンジニアです。"
                  rows={8}
                  autoFocus
                />
                <div className="role-editor-actions">
                  <button className="role-btn-cancel" onClick={() => { setChatRole(''); markChatDirty(); setShowRoleEditor(false); }}>クリア</button>
                  <button className="role-btn-save" onClick={() => setShowRoleEditor(false)}>確定</button>
                </div>
                <div className="role-editor-hint">
                  💡 役割は次のメッセージから反映されます。チャット履歴に保存されます。
                </div>
              </div>
            </div>
          )}
          {/* 出典ビューア: LLMに実際に渡された本文と、元PDFの該当ページを並べて出す。
              モデルの要約ではなく生の引用元を見せるので、原典との突き合わせがその場でできる */}
          {sourceViewer && (
            <div className="role-modal-overlay" onClick={() => setSourceViewer(null)}>
              <div className="src-modal" onClick={e => e.stopPropagation()}>
                <div className="role-modal-header">
                  <span>
                    <span className="rag-source-key">{sourceViewer.key}</span>
                    {' '}{sourceViewer.filename.replace(/\.md$/, '')}
                    {sourceViewer.pageText && ` p.${sourceViewer.pageText}`}
                  </span>
                  <button className="role-modal-close" onClick={() => setSourceViewer(null)}>×</button>
                </div>
                <div className="src-modal-body">
                  <div className="src-pane">
                    <div className="src-pane-title">
                      LLMに渡された本文
                      <button className="src-copy-btn"
                        onClick={() => navigator.clipboard?.writeText(sourceViewer.text || '')}>コピー</button>
                    </div>
                    <div className="src-text">{sourceViewer.text || '(本文が保存されていません)'}</div>
                  </div>
                  <div className="src-pane">
                    <div className="src-pane-title">
                      元のPDF
                      {/* 元PDFは永続RAGの管理フォルダ (uploads/ragfiles、認証付き配信) に置かれている */}
                      {sourceViewer.pdf && (
                        <a className="src-copy-btn"
                          href={`${ragFileUrl(sourceViewer.pdf)}${sourceViewer.pdfPage ? `#page=${sourceViewer.pdfPage}` : ''}`}
                          target="_blank" rel="noreferrer noopener">別タブで開く</a>
                      )}
                    </div>
                    {sourceViewer.pdf ? (
                      <iframe
                        className="src-pdf"
                        title="出典PDF"
                        src={`${ragFileUrl(sourceViewer.pdf)}${sourceViewer.pdfPage ? `#page=${sourceViewer.pdfPage}&view=FitH` : ''}`}
                      />
                    ) : (
                      <div className="src-text">この資料には対応するPDFがありません。</div>
                    )}
                  </div>
                </div>
                <div className="role-editor-hint">
                  💡 ページ番号はPDFの物理ページです（本に印刷されたノンブルとずれることがあります）。
                  PDFが表示されない場合は、元のPDFがサーバーから削除されています。
                </div>
              </div>
            </div>
          )}
          {messages.length === 0 ? (
            <div className="welcome-screen">
              <div className="welcome-icon"></div>
              <div className="welcome-title">{appConfig.appName}</div>
              <div className="welcome-sub">
                {appConfig.welcomeMessage}
              </div>
              <div className="welcome-hints">
                {appConfig.welcomeHints.map(h => (
                  <div key={h} className="hint-chip" onClick={() => { setInput(h); inputRef.current?.focus(); }}>{h}</div>
                ))}
              </div>
              {/* 役割設定UI */}
              <div className="role-editor-section">
                {!showRoleEditor && !chatRole && (
                  <button className="role-editor-toggle" onClick={() => setShowRoleEditor(true)}>
                    🎭 LLMに役割を与える（任意）
                  </button>
                )}
                {!showRoleEditor && chatRole && (
                  <div className="role-display" onClick={() => setShowRoleEditor(true)} title="クリックして編集">
                    <span className="role-badge">🎭 役割設定済み</span>
                    <div className="role-preview">{chatRole.length > 100 ? chatRole.slice(0, 100) + '…' : chatRole}</div>
                  </div>
                )}
                {showRoleEditor && (
                  <div className="role-editor">
                    <div className="role-editor-label">
                      🎭 LLMの役割・指示（システムプロンプトに追加されます）
                    </div>
                    <textarea
                      className="role-editor-textarea"
                      value={chatRole}
                      onChange={e => { setChatRole(e.target.value); markChatDirty(); }}
                      placeholder="例:&#10;・あなたは熟練のPythonエンジニアです。コードレビューで具体的な改善案を提示してください。&#10;・あなたは小学生向けに優しく説明する先生です。専門用語は避けて例え話を使ってください。&#10;・回答は必ず3行以内、関西弁で。"
                      rows={6}
                    />
                    <div className="role-editor-actions">
                      <button className="role-btn-cancel" onClick={() => { setChatRole(''); markChatDirty(); setShowRoleEditor(false); }}>クリア</button>
                      <button className="role-btn-save" onClick={() => setShowRoleEditor(false)}>確定</button>
                    </div>
                    <div className="role-editor-hint">
                      💡 役割を与えると応答スタイルが大きく変わります。チャット中はヘッダー左の「役割」表示から再編集できます。
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            messages.map((msg, i) => msg.role === 'compaction' ? (
              /* コンパクション区切り: これより上は要約されてモデルに送られる */
              <div key={i} className="compaction-divider">
                <details>
                  <summary>📦 コンテキスト圧縮: ここまでの会話は要約してモデルに送信されます（クリックで要約を表示）</summary>
                  <div className="compaction-summary">{msg.content}</div>
                </details>
              </div>
            ) : (
              <div key={i} className={`message ${msg.role}`}>
                <div
                  className={`msg-avatar ${msg.role === 'assistant' ? 'assistant-av' : 'user-av'}`}
                  style={msg.role !== 'assistant' && appConfig.userIcon
                    ? { backgroundImage: `url("${appConfig.userIcon}")`, backgroundSize: 'cover', backgroundPosition: 'center' }
                    : undefined}
                >
                  {msg.role === 'assistant' ? '' : (appConfig.userIcon ? '' : 'U')}
                </div>
                <div className="msg-content">
                  {msg.thinking && (
                    <ThinkingBlock
                      thinking={msg.thinking}
                      isStreaming={isLoading && i === messages.length - 1}
                    />
                  )}
                  {(msg.searchQueries?.length > 0 || msg.agentStatus) && (
                    <div className="agent-activity">
                      <div className="agent-activity-header">
                        <span className={`agent-activity-dot ${msg.agentStatus ? '' : 'done'}`} />
                        {msg.agentStatus || `${msg.searchQueries.length}回検索完了`}
                      </div>
                      {msg.searchQueries?.map((sq, si) => (
                        <div key={si} className="agent-search-item">
                          {/* 画像/音声生成はクエリ文に説明があるため、2行目のアイコンは省略（重複防止） */}
                          {sq.type !== 'image' && sq.type !== 'audio' && sq.type !== 'model3d' && (
                            <span className="agent-search-icon">{sq.type === 'web' ? '🌐' : sq.type === 'file' ? '📁' : sq.type === 'data' ? '🗂️' : sq.type === 'gdrive' ? '☁️' : sq.type === 'git' ? '🐙' : '🔍'}</span>
                          )}
                          <span className="agent-search-query">{sq.query}</span>
                          {sq.resultCount != null && (
                            <span className="agent-search-result">{sq.resultCount}件</span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                  {/* 永続RAGの出典対応表。回答中の【S1】がどの資料の何ページかを示す。
                      モデルの出力ではなく検索結果のデータから描くので、
                      資料名が書き崩されることがない */}
                  {(() => {
                    if (msg.role !== 'assistant') return null;
                    const body = String(msg.content || '');
                    // 本文が使っている出典キーを拾い、対応表に無いものを警告する。
                    // 検索していないのにモデルが【S5】等を捏造することがあり、
                    // 出典が付いているぶん却って信頼できるように見えてしまうため。
                    const known = new Set((msg.ragSources || []).map(s => s.key));
                    const used = new Set((body.match(/【\s*(S\d+)\s*】/g) || [])
                      .map(m => m.replace(/[【】\s]/g, '')));
                    const unknown = [...used].filter(k => !known.has(k));
                    // 本文に出てくる .md のうち、登録されていないファイル名。
                    // 「テラメカクス/走行力学.md」のような、それらしいだけの
                    // 存在しないファイル名を名指しで潰す。
                    // 判定はカテゴリで絞らず全登録資料で行う (過去メッセージは別カテゴリの
                    // 資料を引いていることがある)。カテゴリ付きの "フォルダ/名前.md" は
                    // 名前だけで書かれることもあるので basename も登録名に含める
                    const knownMd = new Set(persistentRagDocs.flatMap(d => {
                      const n = String(d.filename || '');
                      const base = n.split('/').pop();
                      return base !== n ? [n, base] : [n];
                    }));
                    const fakeMd = mdNamesIn(body).filter(n => !knownMd.has(n));
                    // 検索していないのに資料を引いたような書きぶりをしている
                    // ragSearched が付く前に保存されたチャットもあるので、
                    // 出典対応表が付いていれば検索済みとみなす
                    const searched = !!msg.ragSearched || !!msg.ragSources?.length;
                    // 📚トグルがOFFの時は検索しないのが正しい動作なので、
                    // 「未検索」警告は出さない（OFFなのに毎回警告が出ると意味を失う）
                    const notSearched =
                      persistentRagAvailable && persistentRagDocCount > 0 && persistentRagEnabled &&
                      !searched && !(isLoading && i === messages.length - 1);
                    const citeyWithoutSearch = notSearched && CITATION_SHAPE_RE.test(body);
                    // 出典めいた語が無くても内容を作ることはある。まとまった長さの
                    // 回答には「検索したのか」を必ず出す。短い相槌までは出さない
                    const quietNotSearched = notSearched && !citeyWithoutSearch && body.length >= 120;
                    // 数式の照合。ストリーミング中は毎トークン走ってしまうので、
                    // 書き終わってから一度だけ判定する
                    const mathCheck = (isLoading && i === messages.length - 1)
                      ? null : checkMathAgainstSources(body, msg.ragSources);
                    const hasWarn = unknown.length > 0 || fakeMd.length > 0 || citeyWithoutSearch;
                    if (!msg.ragSources?.length && !hasWarn) {
                      return quietNotSearched
                        ? <div className="rag-nosearch">🔍 登録資料は未検索 — この回答はモデルの知識だけで書かれています</div>
                        : null;
                    }
                    return (
                      <div className="rag-sources">
                        <div className="rag-sources-title">📚 出典</div>
                        {(msg.ragSources || []).map(s => (
                          <button
                            key={s.key}
                            className="rag-source-item"
                            onClick={() => setSourceViewer(s)}
                            title="クリックで引用元の本文とPDFを表示"
                          >
                            <span className="rag-source-key">{s.key}</span>
                            <span className="rag-source-name" title={s.filename}>{s.filename.replace(/\.md$/, '')}</span>
                            {s.pageText && <span className="rag-source-page">p.{s.pageText}</span>}
                            <span className="rag-source-open">🔍</span>
                          </button>
                        ))}
                        {citeyWithoutSearch && (
                          <div className="rag-source-warn">
                            ⚠️ この回答はサーバー登録資料を<strong>検索していません</strong>。
                            資料名・ページ・著者名が書かれていても裏付けはなく、モデルの記憶によるものです。
                            「◯◯について、登録資料を検索して出典を示してください」と聞き直してください。
                          </div>
                        )}
                        {unknown.length > 0 && (
                          <div className="rag-source-warn">
                            ⚠️ 本文に、検索結果に無い出典キー（{unknown.join(', ')}）が使われています。
                            該当箇所は資料の裏付けが無く、モデルの知識で書かれた可能性があります。
                          </div>
                        )}
                        {fakeMd.length > 0 && (
                          <div className="rag-source-warn">
                            ⚠️ 本文に、登録されていないファイル名（{fakeMd.join(', ')}）が書かれています。
                            このファイルは存在しません。
                          </div>
                        )}
                        {mathCheck && (
                          <div className={mathCheck.unmatched.length ? 'rag-source-warn' : 'rag-math-ok'}>
                            {mathCheck.unmatched.length > 0 && (
                              <>⚠️ 数式{mathCheck.total}本のうち{mathCheck.unmatched.length}本が、取得した資料の本文と一致しません。
                                本文中の該当する式に印を付け、資料側の式と並べています。</>
                            )}
                            {mathCheck.unmatched.length === 0 && mathCheck.matched.length > 0 && (
                              <>🧮 数式{mathCheck.matched.length}本は取得した資料の本文どおりです
                                <span className="rag-math-note">（資料自体の正しさまでは保証しません）</span></>
                            )}
                            {mathCheck.unmatched.length === 0 && mathCheck.unverified.length > 0 && (
                              <div className="rag-math-note">
                                {mathCheck.unverified.length}本は資料側に対応する式が見つからず、照合できませんでした。
                                誤りとは限りません（資料のOCRが数式を取れていない場合もここに入ります）。
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                  {msg.orchestra && <OrchestraPanel orch={msg.orchestra} />}
                  {/* 外部LLM (有料API) の回答であることを明示する。どこに何を送ったかが
                      分からないと「手元に残す」原則の例外を使った自覚が持てないため */}
                  {msg.cloudLlm && (
                    <div className={`cloud-llm-badge ${msg.cloudLlm.error ? 'error' : ''} ${msg.cloudLlm.pending ? 'pending' : ''}`}>
                      <div className="cloud-llm-badge-main">
                        🌩️ {msg.cloudLlm.error ? '外部LLMへの問い合わせに失敗 (ローカルの回答を表示中)'
                          : msg.cloudLlm.pending ? '外部LLMに問い合わせ中'
                          : '外部LLMの回答'}
                        {' '}<span className="cloud-llm-badge-model">{msg.cloudLlm.label}{msg.cloudLlm.model ? ` / ${msg.cloudLlm.model}` : ''}</span>
                      </div>
                      <div className="cloud-llm-badge-sub">
                        理由: {CLOUD_REASON_LABELS[msg.cloudLlm.reason] || msg.cloudLlm.reason}
                        {msg.cloudLlm.usage ? ` · 入力 ${(msg.cloudLlm.usage.promptTokens || 0).toLocaleString()} / 出力 ${(msg.cloudLlm.usage.completionTokens || 0).toLocaleString()} トークン` : ''}
                        {msg.cloudLlm.error ? ` · ⚠️ ${msg.cloudLlm.error}` : ''}
                      </div>
                      {/* RAG (機密資料) をどう扱ったか。「何を外に出したか」が見えないと安心して使えない */}
                      {msg.cloudLlm.ragPolicy && (
                        <div className="cloud-llm-badge-sub">
                          {msg.cloudLlm.ragPolicy === 'abstract'
                            ? `🔒 資料は送らず、ローカルで一般化した質問だけを送信${msg.cloudLlm.composed ? '（回答は資料とローカルで突き合わせ済み）' : ''}`
                            : msg.cloudLlm.ragPolicy === 'send'
                              ? '⚠️ 資料の検索結果も送信（ragPolicy=send）'
                              : `🔒 資料の検索結果は送信していません${msg.cloudLlm.redacted ? `（${msg.cloudLlm.redacted}件を伏せた）` : ''}`}
                        </div>
                      )}
                      {msg.cloudLlm.sentQuestion && (
                        <details className="cloud-llm-local">
                          <summary>外部に送った一般化した質問</summary>
                          <div className="cloud-llm-local-body">{msg.cloudLlm.sentQuestion}</div>
                        </details>
                      )}
                      {msg.cloudLlm.generalAnswer && msg.cloudLlm.composed && (
                        <details className="cloud-llm-local">
                          <summary>外部LLMの一般的な回答（突き合わせ前）</summary>
                          <div className="cloud-llm-local-body">{msg.cloudLlm.generalAnswer}</div>
                        </details>
                      )}
                      {msg.cloudLlm.localAttempt && !msg.cloudLlm.error && !msg.cloudLlm.pending && (
                        <details className="cloud-llm-local">
                          <summary>置き換える前のローカルLLMの回答</summary>
                          <div className="cloud-llm-local-body">{msg.cloudLlm.localAttempt}</div>
                        </details>
                      )}
                    </div>
                  )}
                  {msg.role === 'assistant' ? (
                    <div className="msg-bubble">
                      <MarkdownContent
                        content={msg.content}
                        mathSources={(isLoading && i === messages.length - 1) ? null : msg.ragSources}
                      />
                    </div>
                  ) : (
                    <React.Fragment>
                      {msg.images && msg.images.length > 0 && (
                        <div className="msg-images">
                          {msg.images.map((img, imgIdx) => (
                            <img
                              key={imgIdx}
                              src={img.preview || `data:image/jpeg;base64,${img.base64}`}
                              alt={img.name}
                              className="msg-image-thumb"
                              onClick={() => setLightboxSrc(img.preview || `data:image/jpeg;base64,${img.base64}`)}
                            />
                          ))}
                        </div>
                      )}
                      {msg.textFiles && msg.textFiles.length > 0 && (
                        <div className="msg-textfiles">
                          {msg.textFiles.map((f, fi) => (
                            <span
                              key={fi}
                              className="textfile-chip"
                              title={`${f.name}（${(f.text || '').length.toLocaleString()}文字）— 全文をメッセージに添付済み`}
                            >
                              📄 {f.name}
                            </span>
                          ))}
                        </div>
                      )}
                      <div className="msg-bubble user-bubble">{msg.content}</div>
                    </React.Fragment>
                  )}
                  {/* コンテキスト不足で生成が途中終了した時の警告と復帰手段。
                      黙って切れると原因が分からないので、数値と対処をその場に出す */}
                  {msg.ctxExhausted && (
                    <div className="ctx-error">
                      <div className="ctx-error-title">⚠️ コンテキストサイズ不足</div>
                      <div className="ctx-error-body">{msg.ctxErrorDetail}</div>
                      <div className="ctx-error-actions">
                        <button
                          className="ctx-error-btn"
                          onClick={compactContextNow}
                          disabled={isLoading}
                          title="過去の会話をLLMで要約して1つにまとめ、コンテキストの空きを作ります"
                        >
                          📦 コンテキストを圧縮
                        </button>
                        {i === messages.length - 1 && (
                          <button
                            className="ctx-error-btn ctx-error-btn-ghost"
                            onClick={() => continueGeneration(i)}
                            disabled={isLoading}
                            title="途中で終わった回答の続きを生成します"
                          >
                            🔄 続きを生成
                          </button>
                        )}
                        {i === messages.length - 1 && cloudLlmStatus?.enabled && (
                          <button
                            className="ctx-error-btn ctx-error-btn-ghost"
                            onClick={() => escalateToCloud(i, 'ctxExhausted')}
                            disabled={isLoading}
                            title={`この質問を外部LLM (${cloudLlmLabel()}) に聞き直します。会話の内容が外部に送信されます`}
                          >
                            🌩️ 外部LLMで回答
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                  {msg.role === 'assistant' && !(isLoading && i === messages.length - 1) && (msg.content || msg.thinking || msg.loopDetected || msg.lengthCapped || msg.interrupted) && (
                    <div className="msg-actions">
                      {msg.content && (
                        <>
                          <button className="msg-action-btn" onClick={() => downloadMarkdown(msg.content, i)}>
                            📥 ダウンロード
                          </button>
                          <button className="msg-action-btn" onClick={() => addResponseToDocuments(msg.content, i)}>
                            📄 ドキュメントに追加
                          </button>
                          <button className="msg-action-btn" title="この往復を編集してファインチューニングの教師データに登録します"
                            onClick={() => setSampleDialog({ messages, index: i })}>
                            🧠 学習データに登録
                          </button>
                          {(typeof window !== 'undefined' && window.speechSynthesis) && (
                            <button className="msg-action-btn" onClick={() => toggleSpeak(msg.content, i)}>
                              {speakingIndex === i ? '⏹️ 停止' : '🔊 読み上げ'}
                            </button>
                          )}
                        </>
                      )}
                      {/* 思考のみで本応答が空 or 応答が途中で切れた場合に「続ける」ボタン。
                          max_tokens で切れた時 (lengthCapped) は thinking が無くても出す。
                          ループ検出時 (loopDetected) も同様: 本文側でループした場合は
                          content があり thinking が空なので、この条件に入れないと
                          「ボタンで回答を要求できます」の案内だけ出てボタンが無い状態になる。
                          停止・チャット切替で中断した応答 (interrupted) も、本文だけで
                          thinking が無いことがあるので同じ理由で条件に入れる */}
                      {i === messages.length - 1 && !msg.ctxExhausted && (!msg.content || msg.thinking || msg.lengthCapped || msg.loopDetected || msg.interrupted) && (
                        <button className="msg-action-btn continue-btn" onClick={() => continueGeneration(i)}>
                          {msg.loopDetected ? '⚠️ 思考ループを中断・回答を要求'
                            : msg.lengthCapped ? '✂️ 途中で終了 — 続きを生成'
                            : '🔄 続きを生成'}
                        </button>
                      )}
                      {/* 外部LLM (有料API) に聞き直す。最後の回答にだけ出す (履歴の途中を
                          置き換えると以降の文脈が変わるため)。ローカルの限界の印がある時は強調 */}
                      {i === messages.length - 1 && cloudLlmStatus?.enabled && !msg.cloudLlm?.pending && (
                        <button
                          className={`msg-action-btn cloud-btn ${detectLocalLimit(msg) ? 'suggest' : ''}`}
                          title={`この質問を外部LLM (${cloudLlmLabel()}) に聞き直します。会話の内容が外部に送信されます`}
                          onClick={() => escalateToCloud(i, 'manual')}
                        >
                          🌩️ {msg.cloudLlm ? '外部LLMにもう一度聞く' : '外部LLMに聞き直す'}
                        </button>
                      )}
                    </div>
                  )}
                  {msg.contexts && (() => {
                    // 資料の出どころによって出せる情報が違う:
                    //   ・RAG検索  → 類似度スコアあり
                    //   ・GDrive   → 直接読み込みなのでスコアなし。代わりにファイル名とリンク
                    // スコアが無いものに「類似度: NaN%」と出さないよう、数値がある時だけ表示する。
                    const grouped = {};
                    msg.contexts.forEach(c => {
                      const key = c.docName;
                      const score = typeof c.score === 'number' && isFinite(c.score) ? c.score : null;
                      if (!grouped[key]) {
                        grouped[key] = { bestScore: score, count: 1, source: c.source || null, url: c.url || null };
                      } else {
                        grouped[key].count++;
                        if (score !== null && (grouped[key].bestScore === null || score > grouped[key].bestScore)) {
                          grouped[key].bestScore = score;
                        }
                        if (!grouped[key].url && c.url) grouped[key].url = c.url;
                      }
                    });
                    const entries = Object.entries(grouped);
                    return (
                      <div className="msg-context">
                        <div className="msg-context-label">参照した資料</div>
                        {entries.map(([name, info], j) => (
                          <div key={j} style={{ marginTop: j > 0 ? 6 : 0 }}>
                            {info.source && <span className="msg-context-source">{info.source}</span>}
                            {info.url
                              ? <a className="msg-context-link" href={info.url} target="_blank" rel="noreferrer" title="GDrive で開く">{name}</a>
                              : <strong>{name}</strong>}
                            {info.bestScore !== null && ` (類似度: ${(info.bestScore * 100).toFixed(1)}%)`}
                            {info.count > 1 && ` — ${info.count}チャンク参照`}
                          </div>
                        ))}
                      </div>
                    );
                  })()}
                  {msg.tokenInfo && !(isLoading && i === messages.length - 1) && (() => {
                    const total = msg.tokenInfo.promptTokens + msg.tokenInfo.completionTokens;
                    const pct = numCtx > 0 ? Math.round(total / numCtx * 100) : 0;
                    const barColor = pct >= 90 ? 'var(--red)' : pct >= 70 ? 'var(--orange)' : 'var(--green)';
                    return (
                      <div className="token-info">
                        <div className="token-info-items">
                          {msg.tokenInfo.messageTokens != null ? (
                            <>
                              {/* 入力(prompt_tokens)の内訳。文字数見積もりで按分した概算値 */}
                              <div className="token-info-item" title="会話メッセージ（履歴＋今回の質問）のトークン数（概算）">
                                <span className="token-info-label">メッセージ:</span>
                                <span className="token-info-value">{msg.tokenInfo.messageTokens.toLocaleString()}</span>
                              </div>
                              <div className="token-info-item" title="システムプロンプト（役割・ツール案内など）のトークン数（概算）">
                                <span className="token-info-label">システム:</span>
                                <span className="token-info-value">{msg.tokenInfo.systemTokens.toLocaleString()}</span>
                              </div>
                              {msg.tokenInfo.toolTokens > 0 && (
                                <div className="token-info-item" title="ツール呼び出し・実行結果（Web検索/RAG等）のトークン数（概算）">
                                  <span className="token-info-label">ツール:</span>
                                  <span className="token-info-value">{msg.tokenInfo.toolTokens.toLocaleString()}</span>
                                </div>
                              )}
                            </>
                          ) : (
                            <div className="token-info-item">
                              <span className="token-info-label">入力:</span>
                              <span className="token-info-value">{msg.tokenInfo.promptTokens.toLocaleString()}</span>
                            </div>
                          )}
                          <div className="token-info-item">
                            <span className="token-info-label">出力:</span>
                            <span className="token-info-value">{msg.tokenInfo.completionTokens.toLocaleString()}</span>
                          </div>
                          <div className="token-info-item">
                            <span className="token-info-label">計:</span>
                            <span className="token-info-value">{total.toLocaleString()}</span>
                          </div>
                        </div>
                        <div className="token-info-item">
                          <span className="token-info-label">{pct}%</span>
                          <div className="ctx-bar-wrap">
                            <div className="ctx-bar-fill" style={{ width: `${Math.min(pct, 100)}%`, background: barColor }} />
                          </div>
                          <span
                            className="token-info-label"
                            title={`選択中モデルのコンテキストサイズ: ${numCtx.toLocaleString()}トークン`}
                          >
                            {(numCtx / 1024).toFixed(0)}K
                          </span>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              </div>
            ))
          )}
          {isLoading && messages[messages.length - 1]?.role !== 'assistant' && (
            <div className="message assistant">
              <div className="msg-avatar assistant-av"></div>
              <div className="thinking-indicator">
                <div className="thinking-dots"><span /><span /><span /></div>
                考え中...
              </div>
            </div>
          )}
          <div ref={messagesEndRef} />
        </div>

        <div
          className={`input-area ${chatDragActive ? 'drag-active' : ''}`}
          onDragOver={e => {
            // ファイルがドラッグされている場合のみ反応
            if (e.dataTransfer.types.includes('Files')) {
              e.preventDefault();
              setChatDragActive(true);
            }
          }}
          onDragLeave={e => {
            if (e.currentTarget.contains(e.relatedTarget)) return;
            setChatDragActive(false);
          }}
          onDrop={handleChatDrop}
        >
          <div className="input-card">
            {chatImages.length > 0 && (
              <div className="image-preview-bar">
                {chatImages.map((img, idx) => (
                  <div key={idx} className="image-preview-item">
                    <img src={img.preview} alt={img.name} />
                    <button className="image-preview-remove" onClick={() => setChatImages(prev => prev.filter((_, j) => j !== idx))}>×</button>
                  </div>
                ))}
              </div>
            )}
            {chatTextFiles.length > 0 && (
              <div className="textfile-preview-bar">
                {chatTextFiles.map((f, idx) => (
                  <div
                    key={idx}
                    className="textfile-chip"
                    title={`${f.name}（${f.text.length.toLocaleString()}文字）\n送信時にメッセージへ全文が添付されます（RAG登録なし）`}
                  >
                    <span className="textfile-chip-name">📄 {f.name}</span>
                    <span className="textfile-chip-size">{(f.text.length / 1000).toFixed(1)}K</span>
                    <button
                      className="textfile-chip-remove"
                      onClick={() => setChatTextFiles(prev => prev.filter((_, j) => j !== idx))}
                    >×</button>
                  </div>
                ))}
              </div>
            )}
            <textarea
              ref={inputRef}
              className="input-box"
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); } }}
              onPaste={handlePaste}
              placeholder={connected ? 'メッセージを入力...（画像も貼り付け可）' : 'llama.cppサーバーに接続してください...'}
              rows={1}
              disabled={!connected}
              onInput={e => { e.target.style.height = 'auto'; e.target.style.height = Math.min(e.target.scrollHeight, 200) + 'px'; }}
            />
            <div className="input-toolbar">
              <div className="input-toolbar-left">
                {/* ドキュメントと画像で入口を分けない。handleFiles が種類で振り分け、
                    画像はVision添付、小さいテキストはチャット直接添付 (インライン)、
                    大きいテキスト・PDFはドキュメント(RAG)登録になる */}
                <button className="toolbar-btn" title="ドキュメント・画像を追加" onClick={() => fileInputRef.current?.click()}>
                  📎
                </button>
                {(typeof window !== 'undefined' && (window.SpeechRecognition || window.webkitSpeechRecognition)) && (
                  <button
                    className={`toolbar-btn ${isRecording ? 'mic-recording' : ''}`}
                    title={isRecording ? '録音停止' : 'マイク録音（Web Speech API・日本語）'}
                    onClick={toggleRecording}
                  >
                    {isRecording ? '🔴' : '🎤'}
                  </button>
                )}
                {appConfig.webSearch !== false && (
                  <button
                    className={`toolbar-btn web-search-toggle ${webSearchEnabled ? 'active' : ''}`}
                    title={webSearchEnabled ? 'Web検索: ON（クリックでOFF）' : 'Web検索: OFF（クリックでON）'}
                    onClick={() => { setWebSearchEnabled(v => !v); markChatDirty(); }}
                  >
                    🌐
                  </button>
                )}
                {/* 永続RAG: サーバーに資料が登録されている時だけ出す。
                    ON/OFFトグルではなくカテゴリのプルダウン
                    (使用しない / すべての資料 / カテゴリ… / 未分類) で検索範囲を選ぶ */}
                {persistentRagAvailable && persistentRagDocs.length > 0 && (
                  <select
                    className={`toolbar-btn rag-toggle rag-category-select ${persistentRagEnabled ? 'active' : ''}`}
                    value={persistentRagCategory}
                    title={persistentRagEnabled
                      ? `登録資料の検索: ${persistentRagCategory === 'all' ? 'すべての資料' : (persistentRagCategory === '' ? '未分類' : `カテゴリ「${persistentRagCategory}」`)}（${persistentRagDocCount}件が対象）`
                      : `登録資料の検索: 使用しない（プルダウンで検索対象を選択 / 登録済み: ${persistentRagDocs.length}件）`}
                    onChange={(e) => { setPersistentRagCategory(e.target.value); markChatDirty(); }}
                  >
                    <option value="off">📚 使用しない</option>
                    <option value="all">📚 すべての資料 ({persistentRagDocs.length})</option>
                    {persistentRagCategories.map(c => (
                      <option key={c.name} value={c.name} disabled={c.docCount === 0}>
                        📚 {c.name} ({c.docCount})
                      </option>
                    ))}
                    {/* 未分類はカテゴリの有無に関係なく、対象の資料があれば常に出す
                        (既存の登録資料はすべて未分類なので、カテゴリを作る前でも選べるように) */}
                    {persistentRagUncategorized > 0 && (
                      <option value="">📚 未分類 ({persistentRagUncategorized})</option>
                    )}
                    {/* 保存済みチャットが選んでいたカテゴリが削除された場合の受け皿
                        (選択肢に無い value を握ると表示が空になるため) */}
                    {persistentRagCategory !== 'off' && persistentRagCategory !== 'all' && persistentRagCategory !== ''
                      && !persistentRagCategories.some(c => c.name === persistentRagCategory) && (
                      <option value={persistentRagCategory}>📚 {persistentRagCategory} (削除済み)</option>
                    )}
                  </select>
                )}
                {/* Google Drive: 設定で有効な時だけ出す。未接続ならクリックで接続パネルへ誘導 */}
                {appConfig.googleDrive?.enabled && (
                  <button
                    className={`toolbar-btn gdrive-toggle ${gdriveStatus?.connected && gdriveEnabled ? 'active' : ''}`}
                    title={
                      !gdriveStatus?.connected
                        ? 'GDrive: 未接続（クリックで接続パネルを開く）'
                        : gdriveEnabled
                          ? `GDrive: ON（クリックでOFF）${gdriveStatus.account ? ` / ${gdriveStatus.account}` : ''}`
                          : 'GDrive: OFF（クリックでON）'
                    }
                    onClick={() => {
                      if (!gdriveStatus?.connected) {
                        setRightPanelTab('gdrive');
                        setGpuPanelOpen(true);
                        loadGdriveStatus();
                        return;
                      }
                      setGdriveEnabled(v => !v);
                      markChatDirty();
                    }}
                  >
                    ☁️
                  </button>
                )}
                {/* Git: 設定で有効な時だけ出す。リポジトリ未登録ならクリックで Git パネルへ誘導 */}
                {appConfig.git?.enabled && (
                  <button
                    className={`toolbar-btn git-toggle ${gitStatus?.available && gitEnabled ? 'active' : ''}`}
                    title={
                      !gitStatus?.available
                        ? `Git: 利用不可（${gitStatus?.reason || 'クリックで Git パネルを開く'}）`
                        : gitEnabled
                          ? `Git: ON（クリックでOFF） / ${gitStatus.repos.map(r => r.name).join(', ')}`
                          : 'Git: OFF（クリックでON）'
                    }
                    onClick={() => {
                      if (!gitStatus?.available) {
                        openGitPanel();
                        return;
                      }
                      setGitEnabled(v => !v);
                      markChatDirty();
                    }}
                  >
                    🐙
                  </button>
                )}
                {/* 外部LLM (有料API): 設定で有効な時だけ出す。ON の間は最終回答を外部LLMが書く
                    (ツール判断・検索・Python はローカルのまま)。未設定ならクリックで理由を表示 */}
                {appConfig.cloudLlm?.enabled && (
                  <button
                    className={`toolbar-btn cloud-llm-toggle ${cloudLlmEnabled ? 'active' : ''}`}
                    title={
                      !cloudLlmStatus?.configured
                        ? `外部LLM (${appConfig.cloudLlm.label || appConfig.cloudLlm.provider}): 未設定（config.json の cloudLlm に API キーと model を設定）`
                        : cloudLlmEnabled
                          ? `外部LLM (${cloudLlmLabel()}): ON — ツール実行はローカル、最終回答は外部LLM（クリックでOFF）`
                          : `外部LLM (${cloudLlmLabel()}): OFF — ローカルが限界の時だけボタン/自動で使う（クリックでON）`
                    }
                    onClick={() => {
                      if (!cloudLlmStatus?.configured) { confirmCloudSend(); return; }
                      setCloudLlmEnabled(v => !v);
                      markChatDirty();
                    }}
                  >
                    🌩️
                  </button>
                )}
              </div>
              {isLoading ? (
                <button className="stop-btn" onClick={stopGeneration} title="生成を停止">
                  <div className="stop-icon" />
                </button>
              ) : (
                <button
                  className="send-btn"
                  onClick={sendMessage}
                  disabled={(!input.trim() && chatImages.length === 0 && chatTextFiles.length === 0) || !connected || embeddingJobs.length > 0
                    || (!orchWorkflowId && !modelReady && !firstLoadPending && !autoUnloadedName)}
                  title={
                    orchWorkflowId ? '送信時に必要なモデルを順次ロードします'
                    : modelStartError && !modelStarting && !modelReady ? `モデルを起動できません: ${modelStartError.summary}`
                    : firstLoadPending ? '送信時にモデルをロードします'
                    : autoUnloadedName && !modelReady ? '送信時にモデルを再ロードします'
                    : !modelReady ? (modelStarting ? 'モデル起動中です' : 'モデルがロードされていません')
                    : embeddingJobs.length > 0 ? 'ドキュメントのEmbedding生成中です。完了までお待ちください'
                    : ''
                  }
                >
                  ➤
                </button>
              )}
            </div>
          </div>
          <div className="input-hint">Shift + Enter で改行</div>
        </div>
      </div>

      {/* ── Right Sidebar: GPU Monitor / Server Files ── */}
      <div className={`right-sidebar-overlay ${gpuPanelOpen ? 'open' : ''}`} onClick={() => setGpuPanelOpen(false)} />
      <div className={`right-sidebar ${gpuPanelOpen ? 'open' : ''}`}>
        <div className="right-sidebar-header">
          <div className="gpu-panel-title" style={{ margin: 0 }}>
            {rightPanelTab === 'gpu' && <>{gpuData.some(g => g.gpus?.length > 0) && <span className="gpu-live-dot" />} GPU モニター</>}
            {rightPanelTab === 'files' && <>📁 サーバーファイル</>}
            {rightPanelTab === 'gdrive' && <>☁️ GDrive</>}
            {rightPanelTab === 'git' && <>🐙 Git</>}
            {rightPanelTab === 'api' && <>🌐 外部APIサーバー</>}
          </div>
          <button className="clear-btn" onClick={() => setGpuPanelOpen(false)}>✕</button>
        </div>
        <div className="gpu-panel-body">
          <div className="right-panel-tabs">
            <button className={`right-panel-tab ${rightPanelTab === 'gpu' ? 'active' : ''}`} onClick={() => setRightPanelTab('gpu')}>
              {gpuData.some(g => g.gpus?.length > 0) && <span className="gpu-header-dot" />}
              GPU
            </button>
            <button className={`right-panel-tab wide ${rightPanelTab === 'files' ? 'active' : ''}`} onClick={() => { setRightPanelTab('files'); loadFileList(); }}>
              📁 ファイル{fileList.length > 0 && ` (${fileList.length})`}
            </button>
            {appConfig.googleDrive?.enabled && (
              <button
                className={`right-panel-tab ${rightPanelTab === 'gdrive' ? 'active' : ''}`}
                onClick={async () => {
                  setRightPanelTab('gdrive');
                  const st = await loadGdriveStatus();
                  if (st?.connected && gdriveFiles.length === 0) loadGdriveFiles(gdriveFolderId, gdriveQuery);
                }}
              >
                ☁️ GDrive
              </button>
            )}
            {appConfig.git?.enabled && (
              <button
                className={`right-panel-tab ${rightPanelTab === 'git' ? 'active' : ''}`}
                onClick={openGitPanel}
              >
                🐙 Git
              </button>
            )}
            <button className={`right-panel-tab ${rightPanelTab === 'api' ? 'active' : ''}`} onClick={() => { setRightPanelTab('api'); loadExternalServers(); }}>
              🌐 API{externalServers.length > 0 && ` (${externalServers.length})`}
            </button>
          </div>

          {rightPanelTab === 'gpu' && (
            <>
              {(() => {
                const lv = gpuData.find(g => g.llamaVersion)?.llamaVersion;
                if (!lv) return null;
                // ビルド番号があれば b11820 (commit)、無ければ版表記 (0.7.0-dev 等)、どちらも無ければ生の行。
                // 版表記はビルド番号と別に小さく添える (0.7.0-dev は開発中ずっと同じなので、
                // 更新できたかはビルド番号で見分ける)
                const commit = lv.commit ? ` (${lv.commit})` : '';
                const label = lv.build ? `b${lv.build}${commit}`
                  : lv.version ? `${lv.version}${commit}`
                  : lv.raw;
                return (
                  <div className="llama-version-card" title={lv.raw}>
                    <span className="llama-version-icon">🦙</span>
                    <span className="llama-version-label">llama.cpp</span>
                    {lv.build && lv.version && <span className="llama-version-semver">{lv.version}</span>}
                    <span className="llama-version-value">{label}</span>
                  </div>
                );
              })()}
              {tokenSpeed && (
                <div className="inference-speed-card">
                  <div className="inference-speed-label">推論速度（直近平均）</div>
                  <div>
                    <span className="inference-speed-value">{tokenSpeed.tokPerSec.toFixed(1)}</span>
                    <span className="inference-speed-unit">tok/s</span>
                  </div>
                  <div className="inference-speed-meta">
                    直近 {tokenSpeed.totalTokens.toLocaleString()} トークン / {tokenSpeed.samples} 回
                  </div>
                </div>
              )}
              {/* VRAM強制解放: 学習を回したい・他アプリにGPUを譲りたいときに使う */}
              {(() => {
                const t = releaseTargets;
                const loaded = [];
                if (t?.chat) loaded.push({ icon: '💬', text: t.chat });
                if (t?.embedding) loaded.push({ icon: '📐', text: 'Embedding' });
                for (const w of (t?.pool || [])) loaded.push({ icon: '🎼', text: w });
                if (t?.image) loaded.push({ icon: '🖼️', text: typeof t.image === 'string' ? t.image : '画像生成' });
                if (t?.tts) loaded.push({ icon: '🔊', text: '音声合成' });
                if (t?.model3d) loaded.push({ icon: '🧊', text: '3Dモデル生成' });
                return (
                  <div className="vram-release-card">
                    <div className="vram-release-head">
                      <span className="vram-release-title">VRAM使用中のモデル</span>
                      <span className="vram-release-count">{loaded.length}</span>
                    </div>
                    {loaded.length === 0 ? (
                      <div className="vram-release-empty">なし（すべてアンロード済み）</div>
                    ) : (
                      <div className="vram-release-list">
                        {loaded.map((x, i) => (
                          <div key={i} className="vram-release-item">
                            <span>{x.icon}</span>
                            <span className="vram-release-name">{x.text}</span>
                          </div>
                        ))}
                      </div>
                    )}
                    {t?.external > 0 && (
                      <div className="vram-release-note">
                        外部APIサーバー {t.external}台は対象外（🌐 API タブから個別に停止できます）
                      </div>
                    )}
                    <button className="vram-release-btn"
                      onClick={releaseVram}
                      disabled={releasing || loaded.length === 0}
                      title={loaded.length === 0
                        ? '解放できるモデルがありません'
                        : 'ロード中のモデルを全てアンロードしてVRAMを空けます'}>
                      {releasing ? '解放中...' : '🧹 強制的にVRAMを解放'}
                    </button>
                    {releaseResult && (
                      <div className="vram-release-result">
                        ✓ {releaseResult.released.length > 0
                          ? releaseResult.released.join(' / ')
                          : '対象なし'}
                        {releaseResult.freedMB > 0 && (
                          <div className="vram-release-freed">
                            {(releaseResult.vramBeforeMB / 1024).toFixed(1)}GB →
                            {' '}{(releaseResult.vramAfterMB / 1024).toFixed(1)}GB
                            （{(releaseResult.freedMB / 1024).toFixed(1)}GB 解放）
                          </div>
                        )}
                        {releaseResult.errors.length > 0 && (
                          <div className="vram-release-err">⚠️ {releaseResult.errors.join(' / ')}</div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })()}
              {(() => {
                const allGpus = gpuData.reduce((s, g) => s + (g.gpus?.length || 0), 0);
                if (allGpus === 0) return <div className="gpu-offline">GPU 未検出</div>;
                return gpuData.map((group, bi) => (
                  <div key={bi} className="gpu-host-group">
                    {gpuData.length > 1 && (
                      <div className="gpu-host-label">
                        <span className={`gpu-host-dot ${group.gpus?.length > 0 ? 'online' : 'offline'}`} />
                        {group.label} ({group.host})
                      </div>
                    )}
                    {(group.gpus || []).map((gpu, gi) => {
                      const vramPct = gpu.vramPct || 0;
                      const tempClass = gpu.temp >= 90 ? 'hot' : gpu.temp >= 70 ? 'warn' : 'normal';
                      const hotspotClass = gpu.tempHotspot >= 100 ? 'hot' : gpu.tempHotspot >= 80 ? 'warn' : 'normal';
                      const usageClass = gpu.usage >= 90 ? 'hot' : gpu.usage >= 60 ? 'warn' : 'normal';
                      const vramColor = vramPct >= 90 ? 'var(--red)' : vramPct >= 70 ? 'var(--orange)' : 'var(--green)';
                      return (
                        <div key={gi} className="gpu-card">
                          <div className="gpu-card-label">
                            <span className="gpu-card-id">{gpu.id}</span>
                            {gpu.name && <span className="gpu-card-name">{gpu.name}</span>}
                          </div>
                          <div className="gpu-stats-grid">
                            <div className="gpu-stat">
                              <div className="gpu-stat-label">使用率</div>
                              <div className={`gpu-stat-value ${usageClass}`}>{gpu.usage}%</div>
                            </div>
                            <div className="gpu-stat">
                              <div className="gpu-stat-label">温度 (Edge)</div>
                              <div className={`gpu-stat-value ${tempClass}`}>{gpu.temp}°C</div>
                            </div>
                            <div className="gpu-stat">
                              <div className="gpu-stat-label">電力</div>
                              <div className="gpu-stat-value normal">{gpu.power}W</div>
                            </div>
                            {gpu.tempHotspot > 0 && (
                              <div className="gpu-stat">
                                <div className="gpu-stat-label">温度 (Hotspot)</div>
                                <div className={`gpu-stat-value ${hotspotClass}`}>{gpu.tempHotspot}°C</div>
                              </div>
                            )}
                            <div className="gpu-stat">
                              <div className="gpu-stat-label">SCLK</div>
                              <div className="gpu-stat-value normal">{gpu.sclk || 'N/A'}{gpu.sclk ? 'MHz' : ''}</div>
                            </div>
                            <div className="gpu-stat">
                              <div className="gpu-stat-label">MCLK</div>
                              <div className="gpu-stat-value normal">{gpu.mclk || 'N/A'}{gpu.mclk ? 'MHz' : ''}</div>
                            </div>
                          </div>
                          <div className="gpu-stat" style={{ marginTop: 8 }}>
                            <div className="gpu-stat-label">VRAM {gpu.vramUsedMB || 0}MB / {gpu.vramTotalMB || 0}MB ({vramPct}%)</div>
                            <div className="gpu-vram-bar">
                              <div className="gpu-vram-fill" style={{ width: `${vramPct}%`, background: vramColor }} />
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ));
              })()}
            </>
          )}

          {rightPanelTab === 'files' && (
            <div
              className={`files-panel-body ${serverDragActive ? 'drag-active' : ''}`}
              onDragOver={e => {
                if (e.dataTransfer.types.includes('Files')) {
                  e.preventDefault();
                  setServerDragActive(true);
                }
              }}
              onDragLeave={e => {
                if (e.currentTarget.contains(e.relatedTarget)) return;
                setServerDragActive(false);
              }}
              onDrop={handleServerDrop}
            >
              <button className="files-upload-btn" onClick={() => serverFileInputRef.current?.click()}>
                + ファイルをアップロード
              </button>
              {fileList.length === 0 ? (
                <div className="files-empty">
                  <div className="docs-empty-icon">📂</div>
                  <div>ファイルがありません</div>
                  <div className="docs-empty-sub">ここにファイルをドロップ</div>
                </div>
              ) : (
                fileList.map(f => (
                  <div key={f.path} className="server-file-item" onClick={() => downloadServerFile(f.path)} title="クリックでダウンロード">
                    <div className="server-file-info">
                      <div className="server-file-name">{f.path}</div>
                      <div className="server-file-meta">
                        {formatBytes(f.size)} · {f.modified ? new Date(f.modified).toLocaleDateString('ja-JP') + ' ' + new Date(f.modified).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : ''}
                      </div>
                    </div>
                    <button
                      className="server-file-delete"
                      onClick={e => { e.stopPropagation(); deleteServerFile(f.path); }}
                      title="削除"
                    >×</button>
                  </div>
                ))
              )}
            </div>
          )}

          {rightPanelTab === 'gdrive' && (
            <div className="gdrive-panel-body">
              {/* ── 接続状態 ── */}
              <div className="gdrive-status-card">
                <div className="gdrive-status-row">
                  <span className={`gdrive-status-dot ${gdriveStatus?.connected ? 'ok' : 'ng'}`} />
                  <span className="gdrive-status-text">
                    {gdriveStatus?.connected
                      ? `接続中${gdriveStatus.account ? `: ${gdriveStatus.account}` : ''}`
                      : '未接続'}
                  </span>
                  {gdriveStatus?.connected && (
                    <span className={`gdrive-mode-badge ${gdriveStatus.allowWrite ? 'rw' : 'ro'}`}>
                      {gdriveStatus.allowWrite ? '読み書き可' : '読み取り専用'}
                    </span>
                  )}
                </div>
                {!gdriveStatus?.connected && gdriveStatus?.reason && (
                  <div className="gdrive-status-hint">{gdriveStatus.reason}</div>
                )}
                {gdriveStatus?.rootFolderId && (
                  <div className="gdrive-status-hint">
                    アクセス範囲を限定中 (rootFolderId: {gdriveStatus.rootFolderId})
                  </div>
                )}
                <div className="gdrive-status-actions">
                  {gdriveStatus?.connected ? (
                    <>
                      <button className="gdrive-btn" disabled={gdriveBusy} onClick={() => loadGdriveFiles(gdriveFolderId, gdriveQuery)}>
                        🔄 更新
                      </button>
                      {gdriveStatus.authMode === 'oauth' && (
                        <button className="gdrive-btn danger" disabled={gdriveBusy} onClick={disconnectGdrive}>
                          連携解除
                        </button>
                      )}
                    </>
                  ) : gdriveStatus?.authMode === 'serviceAccount' ? (
                    <span className="gdrive-status-hint">
                      サービスアカウント方式です。config.json の googleDrive.serviceAccountKeyFile を設定して再起動してください。
                    </span>
                  ) : (
                    <button
                      className="gdrive-btn primary"
                      disabled={gdriveBusy || !gdriveStatus?.hasClientId}
                      onClick={connectGdrive}
                      title={gdriveStatus?.hasClientId ? '' : 'config.json の googleDrive.clientId / clientSecret を設定してください'}
                    >
                      🔗 GDrive に接続
                    </button>
                  )}
                </div>
              </div>

              {gdriveError && <div className="gdrive-error">{gdriveError}</div>}

              {gdriveStatus?.connected && (
                <>
                  {/* ── 検索 ── */}
                  <div className="gdrive-search-row">
                    <input
                      className="gdrive-search-input"
                      placeholder="GDrive 内を検索（ファイル名・本文）"
                      value={gdriveQuery}
                      onChange={e => setGdriveQuery(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') loadGdriveFiles(gdriveFolderId, gdriveQuery); }}
                    />
                    <button className="gdrive-btn" onClick={() => loadGdriveFiles(gdriveFolderId, gdriveQuery)}>🔍</button>
                    {gdriveQuery && (
                      <button className="gdrive-btn" onClick={() => { setGdriveQuery(''); loadGdriveFiles(gdriveFolderId, ''); }}>✕</button>
                    )}
                  </div>

                  {/* ── パンくず ── */}
                  {!gdriveQuery && (
                    <div className="gdrive-breadcrumb">
                      {gdriveBreadcrumb.map((c, i) => (
                        <React.Fragment key={`${c.id}-${i}`}>
                          {i > 0 && <span className="gdrive-breadcrumb-sep">/</span>}
                          <button
                            className={`gdrive-breadcrumb-item ${i === gdriveBreadcrumb.length - 1 ? 'current' : ''}`}
                            onClick={() => gdriveNavigateTo(i)}
                          >
                            {c.name}
                          </button>
                        </React.Fragment>
                      ))}
                    </div>
                  )}

                  {/* ── ファイル一覧 ── */}
                  {gdriveLoading ? (
                    <div className="gdrive-loading">読み込み中...</div>
                  ) : gdriveFiles.length === 0 ? (
                    <div className="files-empty">
                      <div className="docs-empty-icon">☁️</div>
                      <div>{gdriveQuery ? '該当するファイルがありません' : 'このフォルダは空です'}</div>
                    </div>
                  ) : (
                    gdriveFiles.map(f => (
                      <div key={f.id} className="gdrive-file-item">
                        <div
                          className="gdrive-file-main"
                          onClick={() => { if (f.isFolder) openGdriveFolder(f); }}
                          title={f.isFolder ? 'クリックで開く' : f.name}
                          style={{ cursor: f.isFolder ? 'pointer' : 'default' }}
                        >
                          <span className="gdrive-file-icon">
                            {f.isFolder ? '📁'
                              : f.mimeType?.includes('spreadsheet') ? '📊'
                              : f.mimeType?.includes('presentation') ? '📽️'
                              : f.mimeType?.includes('document') ? '📝'
                              : f.mimeType?.startsWith('image/') ? '🖼️'
                              : f.mimeType === 'application/pdf' ? '📕'
                              : '📄'}
                          </span>
                          <div className="gdrive-file-info">
                            <div className="gdrive-file-name">{f.name}</div>
                            <div className="gdrive-file-meta">
                              {f.size ? formatBytes(f.size) : (f.isFolder ? 'フォルダ' : '—')}
                              {f.modifiedTime && ` · ${new Date(f.modifiedTime).toLocaleDateString('ja-JP')}`}
                            </div>
                          </div>
                        </div>
                        {!f.isFolder && (
                          <div className="gdrive-file-actions">
                            <button
                              className="gdrive-icon-btn"
                              disabled={gdriveBusy}
                              title="サーバー (uploads) に取り込む"
                              onClick={() => importGdriveFile(f)}
                            >⬇️</button>
                            <button
                              className="gdrive-icon-btn"
                              title="ダウンロード"
                              onClick={() => downloadGdriveFile(f)}
                            >💾</button>
                            {f.webViewLink && (
                              <a
                                className="gdrive-icon-btn"
                                href={f.webViewLink}
                                target="_blank"
                                rel="noreferrer"
                                title="GDrive で開く"
                              >↗️</a>
                            )}
                          </div>
                        )}
                      </div>
                    ))
                  )}

                  {/* ── uploads → GDrive アップロード ── */}
                  {gdriveStatus.allowWrite && fileList.length > 0 && (
                    <div className="gdrive-upload-section">
                      <div className="gdrive-section-title">サーバーのファイルをこのフォルダにアップロード</div>
                      <select
                        className="gdrive-upload-select"
                        defaultValue=""
                        disabled={gdriveBusy}
                        onChange={e => {
                          const v = e.target.value;
                          e.target.value = '';
                          if (v) uploadToGdrive(v);
                        }}
                      >
                        <option value="">-- uploads からファイルを選択 --</option>
                        {fileList.map(f => (
                          <option key={f.path} value={f.path}>{f.path} ({formatBytes(f.size)})</option>
                        ))}
                      </select>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {rightPanelTab === 'git' && (() => {
            const repos = gitStatus?.repos || [];
            const cur = repos.find(r => r.name === gitRepo) || null;
            const info = gitRepoInfo && gitRepoInfo.repo === gitRepo ? gitRepoInfo : null;
            const crumbs = gitPath ? gitPath.split('/') : [];
            const refOptions = gitBranches ? [
              ...gitBranches.local.map(b => ({ v: b.name, label: `🌿 ${b.name}${b.current ? ' (現在)' : ''}` })),
              ...gitBranches.remote.map(b => ({ v: b.name, label: `☁️ ${b.name}` })),
              ...gitBranches.tags.map(t => ({ v: t.name, label: `🏷️ ${t.name}` })),
            ] : [];
            return (
            <div className="gdrive-panel-body git-panel-body">
              {/* ── 状態 ── */}
              <div className="gdrive-status-card">
                <div className="gdrive-status-row">
                  <span className={`gdrive-status-dot ${gitStatus?.available ? 'ok' : 'ng'}`} />
                  <span className="gdrive-status-text">
                    {gitStatus?.available ? `${repos.length} リポジトリ` : '利用不可'}
                    {gitStatus?.gitVersion && <span className="git-version"> · {gitStatus.gitVersion.replace(/^git version /, 'git ')}</span>}
                  </span>
                  <span className={`gdrive-mode-badge ${gitStatus?.allowWrite ? 'rw' : 'ro'}`}>
                    {gitStatus?.allowPush ? '読み書き・push 可' : gitStatus?.allowWrite ? '読み書き可' : '読み取り専用'}
                  </span>
                </div>
                {!gitStatus?.available && gitStatus?.reason && (
                  <div className="gdrive-status-hint">{gitStatus.reason}</div>
                )}
                {repos.length > 0 && (
                  <div className="gdrive-search-row">
                    <select
                      className="gdrive-upload-select git-repo-select"
                      value={gitRepo}
                      disabled={gitBusy || gitLoading}
                      onChange={e => openGitRepo(e.target.value)}
                    >
                      {!gitRepo && <option value="">-- リポジトリを選択 --</option>}
                      {repos.map(r => (
                        <option key={r.name} value={r.name}>
                          {r.name} [{r.provider}]{r.cloned ? '' : ' (未取得)'}
                        </option>
                      ))}
                    </select>
                    {cur?.kind === 'url' && (
                      <button className="gdrive-btn" disabled={gitBusy || !gitRepo} onClick={gitPull} title="リモートから取得 (未取得なら clone、以降は fetch + fast-forward)">
                        ⬇️ pull
                      </button>
                    )}
                    <button className="gdrive-btn" disabled={gitBusy || !gitRepo} onClick={() => { loadGitRepoInfo(gitRepo); loadGitDir(gitRepo, gitPath, gitRef); }} title="表示を更新">🔄</button>
                  </div>
                )}
                {cur && (
                  <div className="gdrive-status-hint git-repo-meta">
                    <div className="git-repo-url" title={cur.url || cur.path}>{cur.url || cur.path}</div>
                    {info && (
                      <div>
                        🌿 {info.branch || '(detached)'}
                        {info.hasUpstream && ` · ↑${info.ahead} ↓${info.behind}`}
                        {info.head && ` · ${info.head.hash.slice(0, 7)} ${info.head.subject}`}
                        {!info.clean && <> · <a href="#" onClick={e => { e.preventDefault(); showGitDiff(); }}>未コミット {info.changeCount} 件</a></>}
                      </div>
                    )}
                    {cur.description && <div>{cur.description}</div>}
                    <div>
                      {cur.canPush ? '読み書き・push 可' : cur.canWrite ? '読み書き可 (push 不可)' : '読み取り専用'}
                      {cur.hasToken && ' · 🔑 トークン設定済み'}
                      {cur.source === 'user' && gitStatus?.allowAddRepo && (
                        <> · <a href="#" onClick={e => { e.preventDefault(); removeGitRepo(cur.name); }}>登録解除</a></>
                      )}
                    </div>
                  </div>
                )}
                {gitStatus?.allowAddRepo && (
                  <div className="gdrive-status-actions">
                    <button className="gdrive-btn" disabled={gitBusy} onClick={() => setGitAddOpen(v => !v)}>
                      {gitAddOpen ? '✕ 閉じる' : '＋ リポジトリを追加'}
                    </button>
                  </div>
                )}
                {gitAddOpen && (
                  <div className="git-add-form">
                    <input className="gdrive-search-input" placeholder="名前 (英数字 . _ -)" value={gitAddForm.name}
                      onChange={e => setGitAddForm(f => ({ ...f, name: e.target.value }))} />
                    <input className="gdrive-search-input" placeholder="URL (https://github.com/owner/repo.git / git@host:owner/repo.git)" value={gitAddForm.url}
                      disabled={!!gitAddForm.path} onChange={e => setGitAddForm(f => ({ ...f, url: e.target.value }))} />
                    <input className="gdrive-search-input" placeholder="または サーバー上のローカルリポジトリのパス" value={gitAddForm.path}
                      disabled={!!gitAddForm.url} onChange={e => setGitAddForm(f => ({ ...f, path: e.target.value }))} />
                    <div className="gdrive-search-row">
                      <select className="gdrive-upload-select" value={gitAddForm.provider} onChange={e => setGitAddForm(f => ({ ...f, provider: e.target.value }))}>
                        <option value="">種類 (自動判定)</option>
                        <option value="github">GitHub</option>
                        <option value="gitea">Gitea / Forgejo</option>
                        <option value="gitlab">GitLab</option>
                        <option value="bitbucket">Bitbucket</option>
                        <option value="local">ローカル</option>
                        <option value="generic">その他</option>
                      </select>
                      <input className="gdrive-search-input" placeholder="ブランチ (省略可)" value={gitAddForm.branch}
                        onChange={e => setGitAddForm(f => ({ ...f, branch: e.target.value }))} />
                    </div>
                    {!gitAddForm.path && (
                      <div className="gdrive-search-row">
                        <input className="gdrive-search-input" placeholder="ユーザー名 (省略可)" value={gitAddForm.username} autoComplete="off"
                          onChange={e => setGitAddForm(f => ({ ...f, username: e.target.value }))} />
                        <input className="gdrive-search-input" type="password" placeholder="アクセストークン (非公開なら)" value={gitAddForm.token} autoComplete="new-password"
                          onChange={e => setGitAddForm(f => ({ ...f, token: e.target.value }))} />
                      </div>
                    )}
                    <div className="gdrive-status-hint">
                      トークンはサーバーの {'git_repos.json'} (chmod 600) に保存され、ブラウザや LLM には返りません。
                      GitHub は Fine-grained PAT (Contents: Read{gitStatus?.allowWrite ? ' and write' : ''})、Gitea はアクセストークン (repository 権限) を使ってください。
                    </div>
                    <button className="gdrive-btn primary" disabled={gitBusy || !gitAddForm.name.trim() || !(gitAddForm.url.trim() || gitAddForm.path.trim())} onClick={addGitRepo}>
                      登録する
                    </button>
                  </div>
                )}
              </div>

              {gitError && <div className="gdrive-error">{gitError}</div>}
              {gitNotice && <div className="git-notice">{gitNotice}</div>}

              {cur && (
                <>
                  {/* ── 閲覧する ref と検索 ── */}
                  <div className="gdrive-search-row">
                    <select
                      className="gdrive-upload-select"
                      value={gitRef}
                      disabled={gitBusy || gitLoading}
                      onChange={e => { const v = e.target.value; setGitRef(v); setGitFileView(null); setGitSearchResults(null); setGitLog(null); loadGitDir(gitRepo, '', v); }}
                      title="閲覧するブランチ・タグ (作業コピー = 未コミットの変更を含む現在の内容)"
                    >
                      <option value="">📝 作業コピー</option>
                      {refOptions.map(o => <option key={o.v} value={o.v}>{o.label}</option>)}
                    </select>
                    <button className="gdrive-btn" disabled={gitBusy} onClick={() => (gitLog ? setGitLog(null) : loadGitLog())}>
                      🕘 履歴
                    </button>
                  </div>
                  <div className="gdrive-search-row">
                    <input
                      className="gdrive-search-input"
                      placeholder="リポジトリ内を検索（中身・ファイル名）"
                      value={gitSearchQuery}
                      onChange={e => setGitSearchQuery(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') runGitSearch(); }}
                    />
                    <button className="gdrive-btn" disabled={gitBusy} onClick={runGitSearch}>🔍</button>
                    {gitSearchResults && (
                      <button className="gdrive-btn" onClick={() => { setGitSearchQuery(''); setGitSearchResults(null); }}>✕</button>
                    )}
                  </div>

                  {/* ── ファイル/コミット/差分の表示 ── */}
                  {gitFileView && (
                    <div className="git-file-view">
                      <div className="git-file-view-header">
                        <span className="git-file-view-title" title={gitFileView.title}>
                          {gitFileView.kind === 'file' ? '📄' : gitFileView.kind === 'commit' ? '🧾' : '±'} {gitFileView.title}
                          {gitFileView.line ? ` :${gitFileView.line}` : ''}
                        </span>
                        {gitFileView.kind === 'file' && (
                          <>
                            <button className="gdrive-icon-btn" disabled={gitBusy} title="サーバー (uploads) に取り込む" onClick={() => importGitFile(gitFileView.path)}>⬇️</button>
                            <button className="gdrive-icon-btn" title="ダウンロード" onClick={() => downloadGitFile(gitFileView.path)}>💾</button>
                          </>
                        )}
                        <button className="gdrive-icon-btn" title="閉じる" onClick={() => setGitFileView(null)}>✕</button>
                      </div>
                      {gitFileView.binary
                        ? <div className="gdrive-status-hint">バイナリファイルです ({formatBytes(gitFileView.size)})。⬇️ で uploads に取り込むか 💾 でダウンロードしてください。</div>
                        : <pre className="git-file-content">{gitFileView.content}{gitFileView.truncated ? '\n… (長いので途中まで)' : ''}</pre>}
                    </div>
                  )}

                  {/* ── 検索結果 ── */}
                  {gitSearchResults && (
                    <div className="git-list">
                      <div className="gdrive-section-title">
                        「{gitSearchResults.query}」 {gitSearchResults.total} 件{gitSearchResults.truncated ? ` (先頭 ${gitSearchResults.hits.length} 件)` : ''}
                      </div>
                      {gitSearchResults.fileNameHits?.map(f => (
                        <div key={`n-${f}`} className="git-list-item" onClick={() => openGitFile(f)}>📄 {f}</div>
                      ))}
                      {gitSearchResults.hits.map((h, i) => (
                        <div key={`h-${i}`} className="git-list-item" onClick={() => openGitFile(h.path, h.line)} title={h.text}>
                          <span className="git-list-path">{h.path}:{h.line}</span> {h.text}
                        </div>
                      ))}
                      {gitSearchResults.hits.length === 0 && !gitSearchResults.fileNameHits?.length && (
                        <div className="gdrive-status-hint">見つかりませんでした</div>
                      )}
                    </div>
                  )}

                  {/* ── 履歴 ── */}
                  {gitLog && (
                    <div className="git-list">
                      <div className="gdrive-section-title">コミット履歴 ({gitLog.ref})</div>
                      {gitLog.commits.map(c => (
                        <div key={c.hash} className="git-list-item" onClick={() => showGitCommit(c.short)} title={`${c.author} <${c.email}>\n${c.date}`}>
                          <span className="git-list-path">{c.short}</span> {c.subject}
                          <span className="git-list-meta"> — {c.author}, {new Date(c.date).toLocaleDateString('ja-JP')}</span>
                        </div>
                      ))}
                      {gitLog.commits.length === 0 && <div className="gdrive-status-hint">コミットはありません</div>}
                    </div>
                  )}

                  {/* ── パンくず ── */}
                  <div className="gdrive-breadcrumb">
                    <button className={`gdrive-breadcrumb-item ${crumbs.length === 0 ? 'current' : ''}`} onClick={() => loadGitDir(gitRepo, '', gitRef)}>
                      {gitRepo}
                    </button>
                    {crumbs.map((c, i) => (
                      <React.Fragment key={`${c}-${i}`}>
                        <span className="gdrive-breadcrumb-sep">/</span>
                        <button
                          className={`gdrive-breadcrumb-item ${i === crumbs.length - 1 ? 'current' : ''}`}
                          onClick={() => loadGitDir(gitRepo, crumbs.slice(0, i + 1).join('/'), gitRef)}
                        >
                          {c}
                        </button>
                      </React.Fragment>
                    ))}
                  </div>

                  {/* ── ファイル一覧 ── */}
                  {gitLoading ? (
                    <div className="gdrive-loading">読み込み中...{cur.cloned ? '' : ' (初回は clone するので時間がかかります)'}</div>
                  ) : gitEntries.length === 0 ? (
                    <div className="files-empty">
                      <div className="docs-empty-icon">🐙</div>
                      <div>ファイルがありません</div>
                    </div>
                  ) : (
                    gitEntries.map(f => {
                      const name = f.path.split('/').pop();
                      return (
                        <div key={f.path} className="gdrive-file-item">
                          <div
                            className="gdrive-file-main"
                            onClick={() => (f.type === 'dir' ? loadGitDir(gitRepo, f.path, gitRef) : openGitFile(f.path))}
                            title={f.path}
                            style={{ cursor: 'pointer' }}
                          >
                            <span className="gdrive-file-icon">{f.type === 'dir' ? '📁' : '📄'}</span>
                            <div className="gdrive-file-info">
                              <div className="gdrive-file-name">{name}</div>
                              <div className="gdrive-file-meta">{f.type === 'dir' ? 'フォルダ' : (f.size != null ? formatBytes(f.size) : '—')}</div>
                            </div>
                          </div>
                          {f.type !== 'dir' && (
                            <div className="gdrive-file-actions">
                              <button className="gdrive-icon-btn" disabled={gitBusy} title="サーバー (uploads) に取り込む" onClick={() => importGitFile(f.path)}>⬇️</button>
                              <button className="gdrive-icon-btn" title="ダウンロード" onClick={() => downloadGitFile(f.path)}>💾</button>
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}

                  {/* ── 変更・コミット・push (書き込み許可時) ── */}
                  {cur.canWrite && (
                    <div className="gdrive-upload-section">
                      <div className="gdrive-section-title">変更をコミット</div>
                      {info && !info.clean && (
                        <div className="git-list">
                          {info.changes.slice(0, 30).map(c => (
                            <div key={c.path} className="git-list-item" onClick={() => openGitFile(c.path)}>
                              <span className="git-list-path">{c.status}</span> {c.path}
                            </div>
                          ))}
                          {info.changeCount > 30 && <div className="gdrive-status-hint">ほか {info.changeCount - 30} 件</div>}
                        </div>
                      )}
                      {info?.clean && <div className="gdrive-status-hint">未コミットの変更はありません</div>}
                      {fileList.length > 0 && (
                        <select
                          className="gdrive-upload-select"
                          defaultValue=""
                          disabled={gitBusy}
                          onChange={e => { const v = e.target.value; e.target.value = ''; if (v) exportToGit(v); }}
                          title="サーバーの uploads のファイルを、表示中のフォルダにコピーする (コミットはしない)"
                        >
                          <option value="">-- uploads のファイルをこのフォルダにコピー --</option>
                          {fileList.map(f => (
                            <option key={f.path} value={f.path}>{f.path} ({formatBytes(f.size)})</option>
                          ))}
                        </select>
                      )}
                      <div className="gdrive-search-row">
                        <input
                          className="gdrive-search-input"
                          placeholder="コミットメッセージ"
                          value={gitCommitMsg}
                          onChange={e => setGitCommitMsg(e.target.value)}
                          onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) commitGit(); }}
                        />
                        <button className="gdrive-btn primary" disabled={gitBusy || !gitCommitMsg.trim() || (info && info.clean)} onClick={commitGit}>✅ コミット</button>
                      </div>
                      <div className="gdrive-search-row">
                        <input
                          className="gdrive-search-input"
                          placeholder="新しいブランチ名"
                          value={gitNewBranch}
                          onChange={e => setGitNewBranch(e.target.value)}
                        />
                        <button className="gdrive-btn" disabled={gitBusy || !gitNewBranch.trim()} onClick={() => checkoutGit(gitNewBranch.trim(), true)}>🌿 作成</button>
                        {gitBranches && gitBranches.local.length > 1 && (
                          <select
                            className="gdrive-upload-select"
                            value=""
                            disabled={gitBusy}
                            onChange={e => { const v = e.target.value; if (v) checkoutGit(v); }}
                            title="ブランチを切り替える"
                          >
                            <option value="">切替…</option>
                            {gitBranches.local.filter(b => !b.current).map(b => <option key={b.name} value={b.name}>{b.name}</option>)}
                          </select>
                        )}
                      </div>
                      {cur.canPush && (
                        <button
                          className="gdrive-btn primary"
                          disabled={gitBusy || !info?.branch || (info.hasUpstream && info.ahead === 0)}
                          onClick={pushGit}
                          title={info?.hasUpstream ? `リモートより ${info.ahead} 件先行` : 'リモートにまだ無いブランチ (push すると作成されます)'}
                        >
                          🚀 push{info?.hasUpstream ? ` (${info.ahead} 件)` : ''}
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
            );
          })()}

          {rightPanelTab === 'api' && (
            <div className="api-panel-body">
              <div className="api-section">
                <div className="api-section-title">外部APIサーバー起動</div>
                <div className="api-form">
                  <label className="api-form-label">
                    <span>モデル</span>
                    <select className="api-form-select" value={apiFormModel} onChange={e => setApiFormModel(e.target.value)}>
                      <option value="">選択してください</option>
                      {appConfig.chatModels?.map(m => (
                        <option key={m.name} value={m.name}>{m.name}</option>
                      ))}
                    </select>
                    {/* サーバーの判定 (startExternalServer) と同じ条件: チャットに別のモデルが載っていなければ共用 */}
                    {apiFormModel && ((!serverChatModel || serverChatModel === apiFormModel)
                      ? <span className="api-form-hint">
                          🔗 チャットと同じモデルなので、読み込み済みのモデルを共用します (メモリを追加で使いません)。
                          あとでチャットを別のモデルに切り替えると、VRAM に余裕があれば外部APIは別の llama-server に移って動き続けます。
                        </span>
                      : <span className="api-form-hint" style={{ color: 'var(--orange)' }}>
                          ⚠️ チャットのモデル「{serverChatModel}」とは別なので、
                          {apiFormAgentMode ? 'LLM プールのワーカーとして' : 'llama-server をもう1つ起動して'}
                          読み込みます (メモリを追加で使います)。チャットのモデルは切り替わりません。
                        </span>
                    )}
                  </label>
                  <label className="api-form-label">
                    <span>公開範囲（リッスンするインターフェース）</span>
                    <select className="api-form-select" value={apiFormHost} onChange={e => setApiFormHost(e.target.value)}>
                      <option value="0.0.0.0">外部公開（0.0.0.0 - 全インターフェース）</option>
                      <option value="127.0.0.1">ローカルのみ（127.0.0.1）</option>
                    </select>
                    <span className="api-form-hint">
                      ※ 外部公開を選ぶと、サーバーのドメイン/IPからアクセス可能（DNSが解決すれば <code>llm.example.com</code> でもOK）。<br />
                      ファイアウォール・ポート開放も必要。
                    </span>
                  </label>
                  <label className="api-form-label">
                    <span>ポート</span>
                    <input className="api-form-input" type="number" min="1" max="65535" value={apiFormPort} onChange={e => setApiFormPort(parseInt(e.target.value) || 0)} placeholder="11434" />
                    <span className="api-form-hint">デフォルトは <code>11434</code>（Ollama互換のため）。既存のポート（3000, 8080, 8081）と被らないように。</span>
                  </label>
                  <label className="api-form-label">
                    <span>APIキー (空欄で自動生成)</span>
                    <input className="api-form-input" type="text" value={apiFormKey} onChange={e => setApiFormKey(e.target.value)} placeholder="sk-..." />
                  </label>
                  <label className="api-form-checkbox-label">
                    <input
                      type="checkbox"
                      checked={apiFormHttps}
                      onChange={e => setApiFormHttps(e.target.checked)}
                      disabled={!apiHttpsAvailable}
                    />
                    <span>HTTPS で起動する</span>
                  </label>
                  <span className="api-form-hint" style={{ marginTop: -4 }}>
                    {apiHttpsAvailable
                      ? 'OpenGeekLLMChat本体と同じ cert.pem/key.pem を使用します。'
                      : '⚠️ cert.pem / key.pem が見つからないためHTTPSは利用できません。`./generate-cert.sh` で生成するか、正規証明書を配置してください。'}
                  </span>

                  <label className="api-form-checkbox-label" style={{ marginTop: 4 }}>
                    <input
                      type="checkbox"
                      checked={apiFormAgentMode}
                      onChange={e => setApiFormAgentMode(e.target.checked)}
                    />
                    <span>🔧 ツール対応モード</span>
                  </label>
                  <span className="api-form-hint" style={{ marginTop: -4 }}>
                    Webチャットと同様に、LLMがツール (ML予測/Web検索/ファイル参照) を自律的に呼び出せるようになります。
                    OFFの場合は素のLLM推論のみ (高速)。
                  </span>
                  {apiFormAgentMode && (
                    <div style={{ paddingLeft: 12, display: 'flex', flexDirection: 'column', gap: 4, marginTop: 2 }}>
                      {[
                        { id: 'ml' },
                        { id: 'web_search' },
                        { id: 'file' },
                        {
                          id: 'rag',
                          disabled: !apiEmbeddingAvailable,
                          disabledReason: apiEmbeddingReason,
                        },
                        {
                          id: 'gdrive',
                          disabled: !apiGdriveAvailable,
                          disabledReason: apiGdriveReason,
                          warnLabel: 'GDrive未接続のため利用不可',
                        },
                        {
                          id: 'git',
                          disabled: !apiGitAvailable,
                          disabledReason: apiGitReason,
                          warnLabel: 'Git が無効、またはリポジトリ未登録のため利用不可',
                        },
                        {
                          id: 'image',
                          disabled: !(appConfig.imageGen && (appConfig.imageModels || []).length > 0),
                          disabledReason: 'config.json の imageGen が無効、または imageModels が未定義',
                          warnLabel: '画像生成が無効のため利用不可',
                        },
                        {
                          id: 'model3d',
                          disabled: !appConfig.model3dGen,
                          disabledReason: 'config.json の model3dGen が無効',
                          warnLabel: '3Dモデル生成が無効のため利用不可',
                        },
                      ].map(t => ({ ...t, label: API_AGENT_TOOL_LABEL[t.id] })).map(t => (
                        <label key={t.id} className="api-form-checkbox-label" style={{
                          fontSize: 12,
                          opacity: t.disabled ? 0.5 : 1,
                          cursor: t.disabled ? 'not-allowed' : 'pointer',
                        }}
                          title={t.disabled ? `利用不可: ${t.disabledReason || ''}` : ''}>
                          <input
                            type="checkbox"
                            checked={apiFormTools.includes(t.id)}
                            disabled={t.disabled}
                            onChange={e => {
                              if (e.target.checked) setApiFormTools([...apiFormTools, t.id]);
                              else setApiFormTools(apiFormTools.filter(x => x !== t.id));
                            }}
                          />
                          <span>
                            {t.label}
                            {t.disabled && <span style={{ color: 'var(--orange)', marginLeft: 6, fontSize: 10 }}>
                              ⚠️ {t.warnLabel || 'embedding未設定のため利用不可'}
                            </span>}
                          </span>
                        </label>
                      ))}
                      <label className="api-form-checkbox-label" style={{ fontSize: 12, marginTop: 4 }}>
                        <input
                          type="checkbox"
                          checked={apiFormChatPrompt}
                          onChange={e => setApiFormChatPrompt(e.target.checked)}
                        />
                        <span>💬 Webチャットのシステムプロンプトを付ける</span>
                      </label>
                      <span className="api-form-hint" style={{ marginTop: -2 }}>
                        config.json の systemPrompts (base / Web検索 / GDrive / Git / meta) を先頭に自動で付けます。
                        クライアントが system を送った場合はその後ろにつなげます (クライアントの指示が優先)。
                        OFF の場合はクライアントが送った messages をそのまま使います。
                      </span>
                      <span className="api-form-hint">
                        ※ ツール対応モードは llama.cpp の関数呼び出し対応モデル (Qwen, Gemma等) が必要です。
                        ストリーミングは最終応答を一括返却します。
                      </span>
                    </div>
                  )}

                  <button className="api-form-submit" onClick={startApiServer} disabled={apiBusy}>
                    {apiBusy ? '処理中...' : '🚀 起動'}
                  </button>
                </div>
              </div>

              <div className="api-section">
                <div className="api-section-title">起動中のサーバー ({externalServers.length})</div>
                {externalServers.length === 0 ? (
                  <div className="api-empty">
                    <div className="docs-empty-icon">🌐</div>
                    <div>起動中のサーバーはありません</div>
                    <div className="docs-empty-sub">上のフォームから起動できます</div>
                  </div>
                ) : (
                  externalServers.map(s => (
                    <div key={s.id} className="api-server-item">
                      <div className="api-server-header">
                        <button
                          className={`api-server-status-btn ${s.running ? 'running' : 'stopped'}`}
                          onClick={() => toggleApiServerProcess(s.id, s.running)}
                          disabled={apiBusy}
                          title={s.running ? 'クリックして停止' : 'クリックして起動'}
                        >
                          {s.running ? '● 稼働中' : '○ 停止中'}
                        </button>
                        <span className={`api-server-proto ${s.https ? 'https' : 'http'}`}>
                          {s.https ? '🔒 HTTPS' : '🔓 HTTP'}
                        </span>
                        {s.detached && (
                          <span className="api-server-proto" style={{ background: 'var(--orange-dim)', color: 'var(--orange)' }}
                            title="チャットとは別のモデルなので、LLM プールのワーカー (別の llama-server) で動いています。使われないとアイドルアンロードで降り、次の要求で読み込み直します。">
                            🧩 別ワーカーで実行
                          </span>
                        )}
                        {s.sharedChat && !s.agentMode && (
                          <span className="api-server-proto" style={{ background: 'var(--accent-dim)', color: 'var(--accent)' }}
                            title="チャットと同じモデルを共用しています (別の llama-server を起動していないので、メモリを追加で使いません)。共用中はチャットで別のモデルに切り替えられません。">
                            🔗 チャットと共用
                          </span>
                        )}
                        {s.agentMode && (() => {
                          // ホバー (またはフォーカス) で、このサーバーで有効なツールを一覧表示する。
                          // s.tools は起動時にサーバー側で利用不可のもの (embedding 未設定の RAG 等) を
                          // 外した後の「実際に有効なツール」
                          const enabled = s.tools || [];
                          const known = API_AGENT_TOOLS.filter(t => enabled.includes(t.id)).length;
                          const unknown = enabled.filter(id => !API_AGENT_TOOL_LABEL[id]);
                          return (
                            <span className="api-server-proto api-server-tools-ribbon" tabIndex={0}
                              aria-label={`ツール対応モード 有効: ${enabled.map(id => API_AGENT_TOOL_LABEL[id] || id).join(', ') || 'なし'}`}>
                              🔧 ツール対応 ({known + unknown.length}/{API_AGENT_TOOLS.length + unknown.length})
                              <span className="api-server-tools-pop" role="tooltip">
                                <span className="api-server-tools-pop-title">ツール (✓ 有効 / — 無効)</span>
                                {API_AGENT_TOOLS.map(t => {
                                  const on = enabled.includes(t.id);
                                  return (
                                    <span key={t.id} className={`api-server-tools-pop-row ${on ? 'on' : 'off'}`}>
                                      <span className="api-server-tools-pop-mark">{on ? '✓' : '—'}</span>
                                      <span>{t.label}</span>
                                    </span>
                                  );
                                })}
                                {unknown.map(id => (
                                  <span key={id} className="api-server-tools-pop-row on">
                                    <span className="api-server-tools-pop-mark">✓</span>
                                    <span>{id}</span>
                                  </span>
                                ))}
                                <span className="api-server-tools-pop-title" style={{ marginTop: 4 }}>システムプロンプト</span>
                                <span className={`api-server-tools-pop-row ${s.chatSystemPrompt !== false ? 'on' : 'off'}`}>
                                  <span className="api-server-tools-pop-mark">{s.chatSystemPrompt !== false ? '✓' : '—'}</span>
                                  <span>{s.chatSystemPrompt !== false
                                    ? '💬 Webチャットのシステムプロンプトを付ける'
                                    : '💬 付けない (クライアントの messages のみ)'}</span>
                                </span>
                              </span>
                            </span>
                          );
                        })()}
                        <button
                          className="api-server-stop"
                          onClick={() => stopApiServer(s.id)}
                          title="サーバー設定ごと削除"
                        >✕</button>
                      </div>
                      <div className="api-server-model">
                        {s.modelName}
                        {(s.ctx || s.nParallel) && (
                          <span className="api-server-specs">
                            {s.ctx && <span title="コンテキストサイズ">ctx: {s.ctx.toLocaleString()}</span>}
                            {s.nParallel && <span title="並列スロット数 (-np)">np: {s.nParallel}</span>}
                          </span>
                        )}
                      </div>
                      {(() => {
                        // 表示用URL: host=0.0.0.0 ならブラウザのhostnameを使う、そうでなければそのまま
                        const displayHost = (s.host === '0.0.0.0' || s.host === '::')
                          ? window.location.hostname
                          : s.host;
                        const proto = s.https ? 'https' : 'http';
                        const externalUrl = `${proto}://${displayHost}:${s.port}/v1`;
                        const localUrl = `${proto}://127.0.0.1:${s.port}/v1`;
                        return (
                          <div className="api-server-endpoint">
                            <div className="api-server-row">
                              <span className="api-server-label">URL:</span>
                              <code className="api-server-value">{externalUrl}</code>
                              <button className="api-server-copy" onClick={async () => {
                                try {
                                  await navigator.clipboard.writeText(externalUrl);
                                  setLoadingMessage('✓ URLをコピーしました');
                                  setTimeout(() => setLoadingMessage(''), 1500);
                                } catch {}
                              }}>📋</button>
                            </div>
                            {(s.host === '0.0.0.0' || s.host === '::') && (
                              <div className="api-server-row">
                                <span className="api-server-label">Local:</span>
                                <code className="api-server-value">{localUrl}</code>
                                <button className="api-server-copy" onClick={async () => {
                                  try {
                                    await navigator.clipboard.writeText(localUrl);
                                    setLoadingMessage('✓ ローカルURLをコピーしました');
                                    setTimeout(() => setLoadingMessage(''), 1500);
                                  } catch {}
                                }}>📋</button>
                              </div>
                            )}
                            <div className="api-server-row">
                              <span className="api-server-label">Key:</span>
                              <code className="api-server-value" style={{ wordBreak: 'break-all' }}>{s.apiKey}</code>
                              <button className="api-server-copy" onClick={async () => {
                                try {
                                  await navigator.clipboard.writeText(s.apiKey);
                                  setLoadingMessage('✓ APIキーをコピーしました');
                                  setTimeout(() => setLoadingMessage(''), 1500);
                                } catch {}
                              }}>📋</button>
                            </div>
                            <div className="api-server-usage">
                              例: <code>curl {externalUrl}/chat/completions -H "Authorization: Bearer {s.apiKey.slice(0, 12)}..." -H "Content-Type: application/json" -d '{`{"model":"x","messages":[{"role":"user","content":"hi"}]}`}'</code>
                            </div>
                            {s.agentMode && (s.tools || []).includes('model3d') && (
                              <div className="api-server-usage">
                                3D: <code>curl {externalUrl.replace(/\/v1$/, '')}/openapi/v2/text-to-3d -H "Authorization: Bearer {s.apiKey.slice(0, 12)}..." -H "Content-Type: application/json" -d '{`{"mode":"preview","prompt":"a wooden chair"}`}'</code>
                              </div>
                            )}
                            {s.agentMode && (s.tools || []).includes('image') && (
                              <div className="api-server-usage">
                                画像: <code>curl {externalUrl}/images/generations -H "Authorization: Bearer {s.apiKey.slice(0, 12)}..." -H "Content-Type: application/json" -d '{`{"prompt":"a cat","size":"1024x1024","response_format":"url"}`}'</code>
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {csvRegisterData && (
        <CsvRegisterDialog data={csvRegisterData} onClose={() => setCsvRegisterData(null)} />
      )}
      {sampleDialog && (
        <ChatSampleDialog
          data={{
            messages: sampleDialog.messages,
            index: sampleDialog.index,
            chatTitle,
            chatRole,
            // open (RAG運用型) の体裁は RAG教師データ生成と同じ設定を共用する
            ragDataset: appConfig.tuning?.ragDataset || {},
          }}
          onClose={() => setSampleDialog(null)} />
      )}
      {loadingMessage && <div className="loading-toast">{loadingMessage}</div>}
      {error && <div className="error-toast">{error}</div>}
      {modelStartError && !modelStarting && modelStartError.at !== dismissedStartErrorAt && (
        <div className="model-start-error" role="alert">
          <div className="model-start-error-head">
            <span>⚠️ {modelStartError.summary}</span>
            <button className="model-start-error-close" title="閉じる"
              onClick={() => setDismissedStartErrorAt(modelStartError.at)}>✕</button>
          </div>
          {modelStartError.others && modelStartError.others.length > 0 && (
            <div className="model-start-error-row">読み込み中の他のモデル: {modelStartError.others.join(', ')}</div>
          )}
          {modelStartError.gpu && <div className="model-start-error-row">GPU: {modelStartError.gpu}</div>}
          {modelStartError.hint && <div className="model-start-error-row">{modelStartError.hint}</div>}
          {modelStartError.detail && (
            <details className="model-start-error-detail">
              <summary>llama-server の出力</summary>
              <pre>{modelStartError.detail}</pre>
            </details>
          )}
          <div className="model-start-error-actions">
            <button onClick={retryModelStart}>🔄 再試行</button>
          </div>
        </div>
      )}
      {lightboxSrc && (
        <div className="image-lightbox" onClick={() => setLightboxSrc(null)}>
          <img src={lightboxSrc} alt="拡大表示" />
        </div>
      )}
    </div>
  );
}

ReactDOM.createRoot(document.getElementById('root')).render(<App />);
