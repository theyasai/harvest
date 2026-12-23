/** @OnlyCurrentDoc */
// ↑ この行があると、GAS が触れるのは「このスプレッドシートだけ」に限定される（安全のため消さないこと）

/**
 * NFC 収穫管理システム － Google Apps Script（GAS）
 *
 * ・iPhone の index.html から location.href で送られてきた記録をスプレッドシートに保存し、
 *   「記録しました」画面を表示します。
 * ・Android の index.html（Web NFC）から送られてきた記録は、結果をデータで返します。
 * ・dashboard.html から呼ばれたときは、その日の記録をデータとして返します。
 * ・コンテナ番号で検索されたときは、そのコンテナを収穫した人の履歴を返します。
 */

// ====== 設定 ======================================================
// スプレッドシートから「拡張機能 → Apps Script」で作った場合は空のままでOK。
// 別に作ったスクリプトの場合は、スプレッドシートURLの /d/ と /edit の間の文字列を入れる。
// （その場合は1行目の @OnlyCurrentDoc の行を消す必要がある）
const SPREADSHEET_ID = '';
const SHEET_NAME = '記録';
const TZ = 'Asia/Tokyo';
// 合言葉。スマホとダッシュボードから送られてくる合言葉がこれと一致しないと、記録も閲覧もできない。
// （GitHub には載せないこと）
const ACCESS_KEY = 'ここに合言葉';
// 記録完了画面の「戻る」ボタンの行き先
const BACK_URL = 'https://theyasai.github.io/harvest/';
// 同じコンテナを何秒以内に再タッチしたら「二重タッチ」とみなして記録しないか
const DOUBLE_TOUCH_SECONDS = 300; // 5分
// 重複チェックや本日件数の計算で見る直近の行数
const RECENT_ROWS = 5000;
// ================================================================

// 列：A 日時 / B 作業者 / C コンテナID / D 端末 / E 品目 / F 受信日時 / G 記録ID
const HEADERS = ['日時', '作業者', 'コンテナID', '端末', '品目', '受信日時', '記録ID'];
const COL_CROP = 4; // 品目の列（0から数えて）
const COL_RID = 6;  // 記録IDの列（0から数えて）

function doGet(e) {
  const p = (e && e.parameter) || {};
  const keyOk = ACCESS_KEY && ACCESS_KEY !== 'ここに合言葉' && p.key === ACCESS_KEY;
  if (p.action === 'record') {
    const result = keyOk
      ? record_(p)
      : { status: 'key', title: '記録できませんでした', sub: '合言葉が違います。管理者に「設定用リンク」をもらってください', speech: '合言葉が違います' };
    // Android（Web NFC）からはデータで返す。iPhone からは結果画面を表示する
    if (p.format === 'json') return jsonOut_(p, result);
    return resultPage_(result);
  }
  if (p.action === 'data' && !keyOk) return jsonOut_(p, { error: 'key' });
  if (p.action === 'data') return data_(p);
  if (p.action === 'note' && !keyOk) return jsonOut_(p, { error: 'key' });
  if (p.action === 'note') return jsonOut_(p, note_(p));
  if (p.action === 'lookup' && !keyOk) return jsonOut_(p, { error: 'key' });
  if (p.action === 'lookup') return lookup_(p);
  return ContentService.createTextOutput('harvest GAS OK');
}

// ---------------------------------------------------------------
// シートの取得（無ければ作る）
// ---------------------------------------------------------------
function getSheet_() {
  const ss = SPREADSHEET_ID
    ? SpreadsheetApp.openById(SPREADSHEET_ID)
    : SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.appendRow(HEADERS);
    sh.setFrozenRows(1);
    sh.getRange('A:A').setNumberFormat('yyyy/mm/dd hh:mm:ss');
    sh.getRange('F:F').setNumberFormat('yyyy/mm/dd hh:mm:ss');
    sh.getRange('C:D').setNumberFormat('@'); // 0001 の先頭の0が消えないように文字列扱い
  } else if (String(sh.getRange(1, 5).getValue()) !== '品目') {
    // 品目の列が無い古いシート（E列が受信日時）なら、D列の後ろに品目の列を入れる
    sh.insertColumnAfter(4);
    sh.getRange(1, 5).setValue('品目');
  }
  // 使わない列（H列以降）を削除して、スプレッドシートの容量（1000万マス）を節約する
  const maxCols = sh.getMaxColumns();
  if (maxCols > HEADERS.length) sh.deleteColumns(HEADERS.length + 1, maxCols - HEADERS.length);
  return sh;
}

// 下（新しい行）から CHUNK 行ずつ読み、行ごとに fn(row) を呼ぶ。fn が false を返したら終了
const CHUNK = 2000;
function eachRowFromBottom_(sh, cols, fn) {
  for (let end = sh.getLastRow(); end >= 2; end -= CHUNK) {
    const start = Math.max(2, end - CHUNK + 1);
    const values = sh.getRange(start, 1, end - start + 1, cols).getValues();
    for (let i = values.length - 1; i >= 0; i--) {
      if (fn(values[i]) === false) return;
    }
  }
}

// 直近の行を取得
function recentRows_(sh) {
  const last = sh.getLastRow();
  if (last < 2) return [];
  const n = Math.min(RECENT_ROWS, last - 1);
  return sh.getRange(last - n + 1, 1, n, HEADERS.length).getValues();
}

function pad_(v, len) {
  return String(v).trim().padStart(len, '0');
}

function dayStr_(d) {
  return Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
}

// ---------------------------------------------------------------
// 記録（index.html から）
// 結果は { status: ok/dup/ng, title, sub, big, detail, speech, count } で返す
// ---------------------------------------------------------------
function record_(p) {
  const worker = String(p.worker || '').trim().slice(0, 30);
  const containerRaw = String(p.container || '').trim();
  const deviceRaw = String(p.device || '').trim();
  const crop = String(p.crop || '').trim().slice(0, 20);
  const rid = String(p.rid || '').trim().slice(0, 40);

  if (!worker || !/^\d{1,4}$/.test(containerRaw) || !/^\d{1,2}$/.test(deviceRaw)) {
    return { status: 'ng', title: '記録できませんでした', sub: '送信内容が正しくありません', speech: '記録できませんでした' };
  }
  const container = pad_(containerRaw, 4);
  const device = pad_(deviceRaw, 2);

  // タッチ時刻（端末の時計が大きくずれている場合はサーバー時刻を使う）
  const now = new Date();
  const t = Number(p.t);
  const touched = (t && Math.abs(now.getTime() - t) < 24 * 3600 * 1000) ? new Date(t) : now;

  // 5台から同時に送られても行が混ざらないようにロックする
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    return { status: 'ng', title: '混み合っています', sub: 'もう一度コンテナをタッチしてください',
      big: 'No.' + container, detail: worker, speech: '混み合っています。もう一度タッチしてください' };
  }

  try {
    const sh = getSheet_();
    const rows = recentRows_(sh);
    const today = dayStr_(touched);

    let status = 'ok';
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      // 同じ記録ID（画面の再読み込みや再送信など）
      if (rid && r[COL_RID] === rid) { status = 'dup'; break; }
      // 同じコンテナを短時間に再タッチ
      if (r[0] instanceof Date && pad_(r[2], 4) === container &&
          Math.abs(touched.getTime() - r[0].getTime()) < DOUBLE_TOUCH_SECONDS * 1000) {
        status = 'dup';
        break;
      }
    }

    if (status === 'ok') {
      // 先頭に ' を付けると 0001 が数値の 1 にならず文字列のまま保存される
      sh.appendRow([touched, worker, "'" + container, "'" + device, crop, now, rid]);
      rows.push([touched, worker, container, device, crop, now, rid]);
    }

    // この作業者の本日の件数
    let count = 0;
    rows.forEach(function (r) {
      if (r[0] instanceof Date && r[1] === worker && dayStr_(r[0]) === today) count++;
    });

    const timeStr = Utilities.formatDate(touched, TZ, 'HH:mm:ss');
    if (status === 'dup') {
      return { status: 'dup', title: '記録済みです', sub: '二重タッチのため今回は記録していません',
        big: 'No.' + container, detail: worker + ' さん ／ 本日 ' + count + ' ケース',
        speech: '記録済みです', count: count };
    }
    return { status: 'ok', title: '記録しました', sub: timeStr + ' ／ 端末' + device + (crop ? ' ／ ' + crop : ''),
      big: 'No.' + container, detail: worker + ' さん ／ 本日 ' + count + ' ケース目',
      speech: worker + 'さん、' + count + 'ケース目', count: count };
  } finally {
    lock.releaseLock();
  }
}

// 記録結果の画面（iPhone 用）。読み上げを試し、鳴らなければ 🔊 ボタンで読み上げる
function resultPage_(r) {
  const type = r.status === 'ok' ? 'ok' : r.status === 'dup' ? 'warn' : 'ng';
  const color = { ok: '#1f8a3b', warn: '#c77700', ng: '#c62828' }[type];
  const icon = { ok: '✅', warn: '⚠️', ng: '❌' }[type];
  const t = HtmlService.createTemplate(
    '<!DOCTYPE html><html><head><meta charset="UTF-8">' +
    '<style>' +
    'body{margin:0;font-family:-apple-system,"Hiragino Sans",sans-serif;background:#f4f6f2;color:#1d1f1b;padding:16px;}' +
    '.card{max-width:520px;margin:0 auto;background:#fff;border:6px solid <?= color ?>;border-radius:20px;padding:28px 16px;text-align:center;}' +
    '.icon{font-size:72px;line-height:1;}' +
    'h1{font-size:30px;margin:12px 0 4px;color:<?= color ?>;}' +
    '.sub{font-size:16px;color:#5b6157;}' +
    '.big{font-size:52px;font-weight:800;margin:16px 0 8px;}' +
    '.detail{font-size:22px;font-weight:700;}' +
    'a,button{display:block;width:100%;max-width:520px;margin:16px auto 0;padding:16px 0;border-radius:12px;background:#fff;border:1px solid #dde2d8;' +
    'color:#1d1f1b;text-align:center;font-size:18px;font-weight:700;text-decoration:none;font-family:inherit;}' +
    '</style></head><body>' +
    '<div class="card"><div class="icon"><?= icon ?></div><h1><?= title ?></h1>' +
    '<div class="sub"><?= sub ?></div><div class="big"><?= big ?></div>' +
    '<div class="detail"><?= detail ?></div></div>' +
    '<button type="button" id="say" data-text="<?= speech ?>">🔊 読み上げ</button>' +
    '<a href="<?= backUrl ?>" target="_top">ホームに戻る</a>' +
    '<script>' +
    'var b=document.getElementById("say");' +
    'function speak(){try{speechSynthesis.cancel();var u=new SpeechSynthesisUtterance(b.dataset.text);u.lang="ja-JP";speechSynthesis.speak(u);}catch(e){}}' +
    'b.onclick=speak;' +
    'if(b.dataset.text&&window.speechSynthesis){speak();}else{b.style.display="none";}' +
    '</script>' +
    '</body></html>'
  );
  t.color = color; t.icon = icon; t.title = r.title || ''; t.sub = r.sub || '';
  t.big = r.big || ''; t.detail = r.detail || ''; t.speech = r.speech || ''; t.backUrl = BACK_URL;
  return t.evaluate()
    .setTitle(r.title || '')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// ---------------------------------------------------------------
// データ取得（dashboard.html から）
// ---------------------------------------------------------------
function data_(p) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(p.date || '') ? p.date : dayStr_(new Date());
  const startMs = Utilities.parseDate(date + ' 00:00:00', TZ, 'yyyy-MM-dd HH:mm:ss').getTime();
  const endMs = startMs + 24 * 3600 * 1000;
  // 電波が悪くて後から届いた記録もあるので、指定日の前日分まで見てから読むのをやめる
  const stopMs = startMs - 24 * 3600 * 1000;
  const sh = getSheet_();
  const out = [];
  eachRowFromBottom_(sh, 5, function (r) {
    if (!(r[0] instanceof Date)) return;
    const ms = r[0].getTime();
    if (ms < stopMs) return false;
    if (ms < startMs || ms >= endMs) return;
    out.push([
      Utilities.formatDate(r[0], TZ, 'HH:mm:ss'),
      String(r[1]),
      pad_(r[2], 4),
      pad_(r[3], 2),
      String(r[COL_CROP] || '')
    ]);
  });
  out.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });

  return jsonOut_(p, {
    date: date,
    updated: Utilities.formatDate(new Date(), TZ, 'yyyy/MM/dd HH:mm:ss'),
    rows: out, // [時刻, 作業者, コンテナID, 端末, 品目]
    notes: notesForDay_(date, startMs), // [収穫時刻, 収穫者, コンテナID, 品目, 注意項目, 記録時刻, 確認端末]
    weighs: weighsForDay_(startMs, endMs) // [計量時刻, はかり, 作業者, コンテナID, 正味kg]
  });
}

// その日に収穫した分の注意（「注意」シート）。注意は収穫より後に記録されるので、
// 下（新しい行）から読んで、記録日時がその日より前になったら読むのをやめる
function notesForDay_(date, startMs) {
  const ss = SPREADSHEET_ID
    ? SpreadsheetApp.openById(SPREADSHEET_ID)
    : SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(NOTE_SHEET_NAME);
  if (!sh || sh.getLastRow() < 2) return [];
  const asText = function (v, fmt) {
    return v instanceof Date ? Utilities.formatDate(v, TZ, fmt) : String(v || '').trim();
  };
  const out = [];
  eachRowFromBottom_(sh, NOTE_HEADERS.length, function (r) {
    if (r[0] instanceof Date && r[0].getTime() < startMs) return false;
    if (asText(r[3], 'yyyy-MM-dd') !== date) return;
    out.push([
      asText(r[4], 'HH:mm'),
      String(r[2]),
      pad_(r[1], 4),
      String(r[5] || ''),
      String(r[6] || ''),
      r[0] instanceof Date ? Utilities.formatDate(r[0], TZ, 'MM/dd HH:mm') : '',
      r[7] ? pad_(r[7], 2) : ''
    ]);
  });
  out.sort(function (a, b) { return a[5] < b[5] ? 1 : a[5] > b[5] ? -1 : 0; }); // 新しく記録した順
  return out;
}

// その日の計量（はかり用の別スクリプトが同じスプレッドシートの「計量記録」シートに書く）
// 列：A 計量日時 / B はかり / C 作業者 / D コンテナ / E 正味(kg) / F 総重量(kg) / G 記録ID / H 受信日時 / I 備考
// 電波が無いときの記録は後からまとめて届くので、受信日時がその日より前になったら読むのをやめる
const WEIGH_SHEET_NAME = '計量記録';

function weighsForDay_(startMs, endMs) {
  const ss = SPREADSHEET_ID
    ? SpreadsheetApp.openById(SPREADSHEET_ID)
    : SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(WEIGH_SHEET_NAME);
  if (!sh || sh.getLastRow() < 2) return [];
  const out = [];
  eachRowFromBottom_(sh, 8, function (r) {
    const at = r[0] instanceof Date ? r[0] : null;
    const received = r[7] instanceof Date ? r[7] : at;
    if (received && received.getTime() < startMs) return false;
    if (!at || at.getTime() < startMs || at.getTime() >= endMs) return;
    if (r[4] === '' || r[4] === null) return;
    const net = Number(r[4]);
    if (!isFinite(net)) return;
    out.push([
      Utilities.formatDate(at, TZ, 'HH:mm:ss'),
      String(r[1] || '').trim(),
      String(r[2] || '').trim(),
      /^\d{1,4}$/.test(String(r[3]).trim()) ? pad_(r[3], 4) : String(r[3] || '').trim(),
      Math.round(net * 100) / 100
    ]);
  });
  out.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
  return out;
}

// ---------------------------------------------------------------
// コンテナ検索（このコンテナを誰が収穫したか。新しい順に最大 limit 件）
// ---------------------------------------------------------------
function lookup_(p) {
  const c = String(p.container || '').trim();
  if (!/^\d{1,4}$/.test(c)) return jsonOut_(p, { error: 'container' });
  const container = pad_(c, 4);
  const limit = Math.min(Number(p.limit) || 20, 100);
  const sh = getSheet_();
  const hits = [];
  eachRowFromBottom_(sh, 5, function (r) {
    if (r[0] instanceof Date && pad_(r[2], 4) === container) {
      hits.push([r[0].getTime(), String(r[1]), pad_(r[3], 2), String(r[COL_CROP] || '')]);
      if (hits.length >= limit) return false;
    }
  });
  hits.sort(function (a, b) { return b[0] - a[0]; });

  return jsonOut_(p, {
    container: container,
    today: dayStr_(new Date()),
    // [日付, 時刻, 作業者, 端末, 品目]
    rows: hits.map(function (h) {
      const d = new Date(h[0]);
      return [dayStr_(d), Utilities.formatDate(d, TZ, 'HH:mm'), h[1], h[2], h[3]];
    })
  });
}

// ---------------------------------------------------------------
// 注意の記録（検索モードで注意項目を選んだとき）
// 「注意」シートに、選んだ項目1つにつき1行で残す（あとで人ごと・項目ごとに数えやすいように）
// ---------------------------------------------------------------
const NOTE_SHEET_NAME = '注意';
const NOTE_HEADERS = ['記録日時', 'コンテナID', '収穫者', '収穫日', '収穫時刻', '品目', '注意項目', '確認端末', '記録ID'];

function getNoteSheet_() {
  const ss = SPREADSHEET_ID
    ? SpreadsheetApp.openById(SPREADSHEET_ID)
    : SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(NOTE_SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(NOTE_SHEET_NAME);
    sh.appendRow(NOTE_HEADERS);
    sh.setFrozenRows(1);
    sh.getRange('A:A').setNumberFormat('yyyy/mm/dd hh:mm:ss');
    sh.getRange('B:E').setNumberFormat('@');
    sh.getRange('H:H').setNumberFormat('@');
  }
  return sh;
}

function note_(p) {
  const container = String(p.container || '').trim();
  const worker = String(p.worker || '').trim().slice(0, 30);
  const hd = String(p.hd || '').trim();
  const ht = String(p.ht || '').trim();
  const crop = String(p.crop || '').trim().slice(0, 20);
  const device = String(p.device || '').trim().slice(0, 2);
  const rid = String(p.rid || '').trim().slice(0, 40);
  const items = String(p.items || '').split('|')
    .map(function (x) { return x.trim().slice(0, 30); })
    .filter(function (x) { return x; })
    .slice(0, 10);
  if (!/^\d{4}$/.test(container) || !worker || !items.length) return { status: 'ng' };

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    return { status: 'ng' };
  }
  try {
    const sh = getNoteSheet_();
    // 同じ記録ID（電波が悪くて2回届いたなど）はもう一度書かない
    const last = sh.getLastRow();
    if (rid && last >= 2) {
      const n = Math.min(200, last - 1);
      const ids = sh.getRange(last - n + 1, 9, n, 1).getValues();
      for (let i = 0; i < ids.length; i++) if (ids[i][0] === rid) return { status: 'dup' };
    }
    const now = new Date();
    const rows = items.map(function (item) {
      return [now, "'" + container, worker, "'" + hd, "'" + ht, crop, item, device ? "'" + device : '', rid];
    });
    sh.getRange(last + 1, 1, rows.length, NOTE_HEADERS.length).setValues(rows);
    return { status: 'ok', count: rows.length };
  } finally {
    lock.releaseLock();
  }
}

function jsonOut_(p, obj) {
  const json = JSON.stringify(obj);
  // JSONP（<script> タグで読み込む方式。CORS の制限を受けない）
  const cb = String(p.callback || '');
  if (/^[A-Za-z_$][\w$]{0,50}$/.test(cb)) {
    return ContentService.createTextOutput(cb + '(' + json + ');')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}
