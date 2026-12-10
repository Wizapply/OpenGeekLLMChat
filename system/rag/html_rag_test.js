/**
 * html_rag_test.js — HTML パーサ (html_rag.js の parseHtml / processHtml) のスモークテスト
 *
 * 依存パッケージ不要。解析結果の確認と、悪意のある入力で処理時間が膨らまないことの確認。
 * 使い方:  node system/rag/html_rag_test.js
 * 全テストが PASS なら exit 0、失敗があれば exit 1。
 */

'use strict';

const { parseHtml, processHtml } = require('./html_rag');

let passed = 0, failed = 0;
function check(cond, name, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${name}`); }
  else { failed++; console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}
function section(title) { console.log(`\n── ${title} ──`); }

/** 要素を深さ優先で探す */
function find(node, tag) {
  if (node.type !== 'element') return null;
  if (node.tag === tag) return node;
  for (const c of node.children) { const r = find(c, tag); if (r) return r; }
  return null;
}
function findAll(node, tag, out = []) {
  if (node.type !== 'element') return out;
  if (node.tag === tag) out.push(node);
  for (const c of node.children) findAll(c, tag, out);
  return out;
}
const textOf = (node) => node.type === 'text' ? node.text : node.children.map(textOf).join('');
function maxDepth(node, d = 0) {
  // 再帰で測ると深い木でスタックが溢れるので、自前のスタックで辿る
  let max = 0;
  const st = [[node, 0]];
  while (st.length) {
    const [n, depth] = st.pop();
    if (depth > max) max = depth;
    if (n.type === 'element') for (const c of n.children) st.push([c, depth + 1]);
  }
  return max;
}

section('解析');
{
  const { root, title } = parseHtml('<!DOCTYPE html><html><head><title>題名 &amp; x</title><script>if(a<b){"</div>"}</script></head>'
    + '<body><div id=a class="x y"><p>一<p>二<ul><li>1<li>2</ul><img src="a.png" alt="a>b"></div></span>後</body></html>');
  check(title === '題名 & x', 'title を取り出し、文字実体参照を戻す', title);
  const div = find(root, 'div');
  check(div && div.attrs.id === 'a' && div.attrs.class === 'x y', '属性 (引用符あり・なし)');
  check(findAll(root, 'p').length === 2 && textOf(findAll(root, 'p')[0]) === '一', '<p> は次の <p> で暗黙に閉じる');
  check(findAll(root, 'li').length === 2 && find(root, 'ul').children.length === 2, '<li> は次の <li> で暗黙に閉じる');
  check(find(root, 'img').attrs.alt === 'a>b', '引用符の中の > でタグを切らない');
  check(textOf(find(root, 'script')) === 'if(a<b){"</div>"}', '<script> の中身はタグとして解釈しない');
  check(textOf(find(root, 'body')).endsWith('後'), '対応する開きタグの無い </span> は無視する');
}
{
  const { root } = parseHtml('a < b <b>太字</i></b> <unclosed attr="');
  check(textOf(root).startsWith('a < b '), '地の文の < はテキストとして残す');
  check(textOf(find(root, 'b')) === '太字', '種類の違う閉じタグ </i> は無視する');
  check(textOf(root).includes('<unclosed attr="'), '閉じていないタグはテキストとして残す');
}
{
  const { root } = parseHtml('<div><section><p>x</div>後');
  check(root.children.length === 2 && root.children[1].text === '後', '</div> は間の <section><p> ごと閉じる');
}

section('悪意のある入力 (処理時間が入力長に比例する範囲に収まること)');
{
  // 修正前は、どれも数十万文字で数十秒〜数分かかった (20MB では数時間)。
  // 遅い機械でも誤検知しないよう、上限は実測 (1秒前後) よりかなり緩くしてある
  const LIMIT_MS = 15000;
  const N = 400000;
  const cases = [
    ['閉じないタグの連続 <a<a…', '<a'.repeat(N)],
    ['引用符の中にだけ > がある <a">"…', '<a">"'.repeat(N)],
    ['開きっぱなしの引用符 <a x="…', '<a x="'.repeat(N) + "'"],
    ['深い入れ子 + 対応しない閉じタグ', '<div>'.repeat(N) + '</x>'.repeat(N)],
    ['<p> の連続', '<p>a'.repeat(N)],
  ];
  for (const [name, html] of cases) {
    const t = Date.now();
    let err = null;
    try { parseHtml(html); } catch (e) { err = e; }
    const ms = Date.now() - t;
    check(!err && ms < LIMIT_MS, `${name} (${(html.length / 1e6).toFixed(1)}M文字 → ${ms}ms)`, err ? err.message : `${ms}ms`);
  }
}
{
  const { root } = parseHtml('<div>'.repeat(100000) + 'x');
  const depth = maxDepth(root);
  check(depth <= 513, `入れ子は 512 段で打ち切る (実際の深さ ${depth})`);
  let err = null, out = null;
  try { out = processHtml('<div>'.repeat(300000) + '本文', {}); } catch (e) { err = e; }
  check(!err && out.markdown.includes('本文'), '30万段の入れ子でも Markdown 変換まで通る (スタックを使い切らない)', err ? err.message : '');
}
{
  // 入れ子を打ち切っても、閉じタグとの対応は崩れない
  const { root } = parseHtml('<section>' + '<div>'.repeat(600) + '中' + '</div>'.repeat(600) + '</section><p>後</p>');
  check(root.children.length === 2 && root.children[1].tag === 'p', '打ち切り後も外側の閉じタグで正しく閉じる');
}

console.log(`\n結果: ${passed} PASS / ${failed} FAIL`);
process.exit(failed ? 1 : 0);
