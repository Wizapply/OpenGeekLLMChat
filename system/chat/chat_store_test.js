/**
 * chat_store_test.js — チャット履歴ストア (chat_store.js) のスモークテスト
 *
 * 依存パッケージ不要。一時ディレクトリで動かすので chats/ には触らない。
 * 使い方:  node system/chat/chat_store_test.js
 * 全テストが PASS なら exit 0、失敗があれば exit 1。
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createChatStore, sanitizeChatId } = require('./chat_store');

let passed = 0, failed = 0;
function check(cond, name, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${name}`); }
  else { failed++; console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}
function section(title) { console.log(`\n── ${title} ──`); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-store-test-'));
  try {
    section('ID の検証');
    check(sanitizeChatId('abc123XYZ_-') === 'abc123XYZ_-', '英数字・_・- は通す');
    check(sanitizeChatId('../etc/passwd') === null, '.. と / を含む ID は拒否');
    check(sanitizeChatId('a.json') === null, '. を含む ID は拒否');
    check(sanitizeChatId('') === null && sanitizeChatId(null) === null && sanitizeChatId(42) === null, '空・非文字列は拒否');
    check(sanitizeChatId('a'.repeat(65)) === null && sanitizeChatId('a'.repeat(64)) !== null, '65文字以上は拒否');

    const store = createChatStore(dir);

    section('保存と取得');
    check(store.get('nope') === null, '無いチャットは null');
    check(store.list().length === 0, '空の一覧');
    const first = store.save('chat1', { title: '最初', messages: [{ role: 'user', content: 'こんにちは' }], documents: [] });
    check(first.id === 'chat1' && !!first.createdAt && first.createdAt === first.updatedAt, '新規保存で id / createdAt / updatedAt が付く');
    check(store.get('chat1').messages[0].content === 'こんにちは', '保存した内容を取得できる');
    check(fs.readdirSync(dir).every(f => !f.endsWith('.tmp')), '一時ファイルが残らない');

    section('上書き');
    await sleep(15);
    const second = store.save('chat1', { title: '最初', messages: [{ role: 'user', content: 'こんにちは' }, { role: 'assistant', content: 'はい' }] });
    check(second.createdAt === first.createdAt, 'createdAt は上書きしても変わらない', `${first.createdAt} → ${second.createdAt}`);
    check(second.updatedAt > first.updatedAt, 'updatedAt は進む');
    check(store.get('chat1').messages.length === 2, '上書き後の内容');
    // サーバーを再起動した (キャッシュが空の) 状態でも createdAt を引き継ぐ
    const restarted = createChatStore(dir);
    await sleep(15);
    check(restarted.save('chat1', { title: '最初', messages: [] }).createdAt === first.createdAt, '再起動後の上書きでも createdAt を引き継ぐ');
    check(store.save('chat9', { createdAt: '2020-01-02T03:04:05.000Z', messages: [] }).createdAt === '2020-01-02T03:04:05.000Z', '送られてきた createdAt は尊重する');
    check(store.save('chat8', null).id === 'chat8' && store.save('chat8', [1, 2]).id === 'chat8', '本文がオブジェクトでなくても落ちない');
    store.remove('chat8'); store.remove('chat9');

    section('一覧');
    await sleep(15);
    store.save('chat2', { title: '', messages: [{ role: 'user', content: 'a' }], documents: [{ name: 'd.txt' }] });
    let list = store.list();
    check(list.length === 2 && list[0].id === 'chat2' && list[1].id === 'chat1', '更新の新しい順に並ぶ', JSON.stringify(list.map(c => c.id)));
    check(list[0].title === '無題' && list[0].messageCount === 1 && list[0].docCount === 1, 'タイトルの既定値と件数');
    check(!('messages' in list[0]) && !('documents' in list[0]), '一覧に本文は載せない');

    // 変わっていないファイルは読み直さない (readFileSync の回数で確認)
    const realRead = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = function (...args) { reads++; return realRead.apply(this, args); };
    try {
      store.list(); store.list();
      check(reads === 0, '変更の無いファイルは読み直さない', `readFileSync ${reads}回`);
      // 外から書き換えられたファイルは読み直す
      await sleep(15);
      fs.writeFileSync(path.join(dir, 'chat1.json'), JSON.stringify({ title: '外部編集', updatedAt: '2999-01-01T00:00:00.000Z', messages: [1, 2, 3] }));
      reads = 0;
      list = store.list();
      check(reads === 1 && list[0].id === 'chat1' && list[0].title === '外部編集' && list[0].messageCount === 3,
        '外から書き換えたファイルだけ読み直す', `readFileSync ${reads}回 / ${JSON.stringify(list[0])}`);
    } finally {
      fs.readFileSync = realRead;
    }

    // 壊れたファイル・外から足したファイル
    fs.writeFileSync(path.join(dir, 'broken.json'), '{ "title": "途中で切れ');
    fs.writeFileSync(path.join(dir, 'added.json'), JSON.stringify({ title: '手で置いた', messages: [] }));
    fs.writeFileSync(path.join(dir, 'note.txt'), 'json 以外は無視');
    list = store.list();
    check(list.some(c => c.id === 'added') && !list.some(c => c.id === 'broken') && list.length === 3,
      '壊れたファイルは載せず、外から足したファイルは載る', JSON.stringify(list.map(c => c.id)));
    let threw = false;
    try { store.get('broken'); } catch { threw = true; }
    check(threw, '壊れたファイルの取得は例外 (ルート側で 500)');

    section('削除');
    check(store.remove('chat2') === true, '削除できる');
    check(store.remove('chat2') === false, '無いチャットの削除は false');
    check(store.get('chat2') === null && !store.list().some(c => c.id === 'chat2'), '削除後は取得も一覧もできない');
    // 削除 → 同じ ID で保存し直すと新しいチャットとして作られる
    await sleep(15);
    const reborn = store.save('chat2', { messages: [] });
    check(reborn.createdAt === reborn.updatedAt, '削除後に同じ ID で保存すると createdAt は新しくなる');

    section('書き込み失敗');
    // 保存先のディレクトリが消えた場合: 例外を投げ、キャッシュに嘘を残さない
    const gone = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-store-gone-'));
    const goneStore = createChatStore(gone);
    fs.rmSync(gone, { recursive: true, force: true });
    threw = false;
    try { goneStore.save('x', { messages: [] }); } catch { threw = true; }
    check(threw, '書き込めない時は例外を投げる');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\n結果: ${passed} PASS / ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
