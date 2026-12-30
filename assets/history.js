/* 資料對照頁。語言、主題、時間格式與載入流程都沿用 shop.js，這裡只管比對與繪製。
 *
 * data/history/changes.json 的形狀：
 *   { meta: { since, fetchedAt, imageBase },
 *     changes: [ { at, after, iap: [[舊, 新], ...], shop: [[舊, 新], ...] } ] }
 * 新增的「舊」是 null，移除的「新」是 null。
 *
 * 任意兩個時間點的對照不需要存每天的快照：把中間的變動依序串起來，
 * 只看頭尾就是淨變動（漲價又調回來 → 沒有差異）。
 */
(function () {
  'use strict';

  var C = SkyShop.core;
  var el = C.el, t = C.t;

  var view = { mode: 'log', from: null, to: null, kind: '*', change: '*', q: '' };

  function $(id) { return document.getElementById(id); }
  function log() { return C.state.data; }

  /* ---------- 比對 ---------- */

  function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

  // cost 與 currency 併成一列「價格」：只看數字會把「52 活動蠟燭 → 33 愛心」誤讀成降價
  function changedFields(before, after) {
    var keys = Object.keys(before).concat(Object.keys(after));
    var seen = {}, out = [];
    keys.forEach(function (k) {
      if (k === 'id' || k.charAt(0) === '_') return;
      if (k === 'currency') k = 'cost';
      if (seen[k]) return;
      seen[k] = true;
      if (!same(before[k], after[k])
          || (k === 'cost' && !same(before.currency, after.currency))) out.push(k);
    });
    return out;
  }

  function toRow(kind, before, after) {
    if (!before && !after) return null;
    var row = { kind: kind, before: before, after: after, rec: after || before, fields: [] };
    if (!before) row.change = 'added';
    else if (!after) row.change = 'removed';
    else {
      row.change = 'changed';
      row.fields = changedFields(before, after);
      if (!row.fields.length) return null;   // 只換了 id
    }
    return row;
  }

  // 把多筆變動串成淨變動。鏈用「目前的 id」接，因為商店商品搬店會換 id。
  function netRows(kind, entries) {
    var chains = [], live = {}, ended = {}, endedByName = {};
    entries.forEach(function (entry) {
      var next = [];
      (entry[kind] || []).forEach(function (op) {
        var before = op[0], after = op[1], chain;
        if (before) {
          chain = live[before.id];
          if (chain) delete live[before.id];
        } else {
          // 移除後又回來的，接回原本那條
          chain = ended[after.id] || (kind === 'shop' && endedByName[after.name]);
          if (chain) {
            delete ended[chain.last.id];
            delete endedByName[chain.last.name];
          }
        }
        if (!chain) { chain = { start: before }; chains.push(chain); }
        chain.end = after;
        chain.last = after || before;
        next.push(chain);
      });
      // 整批處理完才登記，同一次變動裡 id 互換才不會接錯
      next.forEach(function (chain) {
        if (chain.end) live[chain.end.id] = chain;
        else { ended[chain.last.id] = chain; endedByName[chain.last.name] = chain; }
      });
    });
    return chains.map(function (c) { return toRow(kind, c.start, c.end); }).filter(Boolean);
  }

  function rowsOf(entries) {
    var kinds = view.kind === '*' ? ['iap', 'shop'] : [view.kind];
    var order = { added: 0, changed: 1, removed: 2 };
    var rows = [];
    kinds.forEach(function (k) { rows = rows.concat(netRows(k, entries)); });
    return rows.filter(matches).sort(function (a, b) {
      return order[a.change] - order[b.change]
        || a.kind.localeCompare(b.kind)
        || C.displayName(a.rec, a.kind).localeCompare(C.displayName(b.rec, b.kind));
    });
  }

  function matches(row) {
    if (view.change !== '*' && row.change !== view.change) return false;
    if (!view.q) return true;
    var r = row.rec;
    return [C.displayName(r, row.kind), r.id, r.nameKey, r.itemName, r.name, r.shopName, r.eventName]
      .filter(Boolean).join(' ').toLowerCase().indexOf(view.q.toLowerCase()) !== -1;
  }

  /* ---------- 繪製 ---------- */

  function price(rec, kind) {
    if (kind === 'iap') return C.formatMoney(rec._prices) || t('tierLabel', { n: rec.tier });
    return rec.cost === 0 ? t('freeTag') : rec.cost + ' ' + rec.currency;
  }

  function fieldText(rec, field, kind) {
    var v = rec[field];
    if (field === 'tier' || field === 'cost') return price(rec, kind);
    if (field === 'giftable') return t(v ? 'yes' : 'no');
    if (field === 'nameKey' || field === 'descKey') return C.state.names.commerce[v] || v || t('none');
    if (field === 'itemName') return C.state.names.items[v] || v || t('none');
    if (field === 'eventName') return v || t('eventPermanent');
    if (field === 'bonus') {
      v = (v || []).map(function (b) { return b.count + ' × ' + b.currency; });
    }
    if (field === 'resetEvent') {
      var kindOf = C.RESET_KIND[v];
      return kindOf ? t('reset' + C.cap(kindOf)) : (v || t('none'));
    }
    if (Array.isArray(v)) return v.join(', ') || t('none');
    return v === null || v === undefined || v === '' ? t('none') : String(v);
  }

  function image(rec) {
    var img = rec._image;
    if (!img) return null;
    var url = img.url;
    if (url && !/^https:\/\//.test(url)) url = (log().meta.imageBase || '') + url;
    return C.thumb({ name: img.name, url: url });
  }

  function card(row) {
    var rec = row.rec;
    var node = el('article', 'item item-' + row.change);
    var head = el('header', 'item-head');
    head.appendChild(el('h3', 'item-name', C.displayName(rec, row.kind)));
    head.appendChild(el('span', 'chip chip-' + row.change, t('change' + C.cap(row.change))));
    node.appendChild(head);

    var line = el('div', 'price');
    line.appendChild(el('span', 'price-main', price(rec, row.kind)));
    line.appendChild(el('span', 'tag', t(row.kind === 'iap' ? 'navIap' : 'navShop')));
    if (row.after) {
      // 進了 API 不等於開賣，所以並排顯示「現在」的上架狀態
      var st = C.resolveStatus(rec.eventName).status;
      line.appendChild(el('span', 'tag', t('histNow', { s: t('status' + C.cap(st)) })));
    }
    node.appendChild(line);

    var pic = image(rec);
    if (pic) {
      var strip = el('div', 'assets');
      strip.appendChild(pic);
      node.appendChild(strip);
    }

    if (row.fields.length) {
      var dl = el('dl', 'diff');
      row.fields.forEach(function (f) {
        dl.appendChild(el('dt', null, t('field_' + f)));
        var dd = el('dd');
        dd.appendChild(el('del', null, fieldText(row.before, f, row.kind)));
        dd.appendChild(document.createTextNode(' → '));
        dd.appendChild(el('ins', null, fieldText(row.after, f, row.kind)));
        dl.appendChild(dd);
      });
      node.appendChild(dl);
    }
    node.appendChild(el('div', 'meta',
      [rec.id, rec.shopName, rec.eventName].filter(Boolean).join('  ·  ')));
    return node;
  }

  function section(title, note, rows) {
    var n = { added: 0, changed: 0, removed: 0 };
    rows.forEach(function (r) { n[r.change]++; });
    var box = el('section', 'hist-section');
    box.appendChild(el('h2', 'hist-title', title));
    box.appendChild(el('p', 'hist-note', t('histSummary', n) + (note ? '  ·  ' + note : '')));
    var grid = el('div', 'list');
    rows.forEach(function (r) { grid.appendChild(card(r)); });
    box.appendChild(grid);
    return box;
  }

  function render() {
    var changes = log().changes, list = $('list'), total = 0;
    var compare = view.mode === 'compare';
    $('h-from-field').hidden = $('h-to-field').hidden = !compare;
    list.textContent = '';

    if (!changes.length) {
      $('count').textContent = t('count', { n: 0 });
      list.appendChild(el('p', 'empty', t('histNone', { d: C.formatAbsolute(log().meta.since) })));
      return;
    }

    if (compare) {
      var a = Math.min(view.from, view.to), b = Math.max(view.from, view.to);
      var net = rowsOf(changes.slice(a, b));
      total = net.length;
      if (total) list.appendChild(section(pointLabel(a) + ' → ' + pointLabel(b), '', net));
    } else {
      changes.slice().reverse().forEach(function (entry) {
        var rows = rowsOf([entry]);
        if (!rows.length) return;
        total += rows.length;
        // 抓取有間隔，只知道變動落在上次與這次抓取之間
        list.appendChild(section(C.formatAbsolute(entry.at),
          t('histBetween', { d: C.formatAbsolute(entry.after) }), rows));
      });
    }
    $('count').textContent = t('count', { n: total });
    if (!total) list.appendChild(el('p', 'empty', t(compare ? 'histSame' : 'empty')));
  }

  /* ---------- 控制項 ---------- */

  // 時間點 0 是開始記錄的那一刻，時間點 i 是第 i 次變動之後
  function pointLabel(i) {
    return i === 0
      ? t('histStart', { d: C.formatAbsolute(log().meta.since) })
      : C.formatAbsolute(log().changes[i - 1].at);
  }

  function fill(id, options, value) {
    var sel = $(id);
    sel.textContent = '';
    options.forEach(function (o) {
      var n = el('option', null, o[1]);
      n.value = o[0];
      sel.appendChild(n);
    });
    sel.value = String(value);
  }

  function buildFilters() {
    var last = log().changes.length;
    if (view.to === null) { view.from = 0; view.to = last; }
    var points = [];
    for (var i = last; i >= 0; i--) points.push([i, pointLabel(i)]);
    fill('h-view', [['log', t('histViewLog')], ['compare', t('histViewCompare')]], view.mode);
    fill('h-from', points, view.from);
    fill('h-to', points, view.to);
    fill('h-kind', [['*', t('histAll')], ['iap', t('navIap')], ['shop', t('navShop')]], view.kind);
    fill('h-change', [['*', t('histAll')]].concat(['added', 'changed', 'removed'].map(function (c) {
      return [c, t('change' + C.cap(c))];
    })), view.change);
  }

  function bind() {
    function on(id, event, apply) {
      $(id).addEventListener(event, function () { apply($(id).value); render(); });
    }
    on('h-view', 'change', function (v) { view.mode = v; });
    on('h-from', 'change', function (v) { view.from = Number(v); });
    on('h-to', 'change', function (v) { view.to = Number(v); });
    on('h-kind', 'change', function (v) { view.kind = v; });
    on('h-change', 'change', function (v) { view.change = v; });
    on('h-q', 'input', function (v) { view.q = v.trim(); });
  }

  SkyShop.init({
    kind: 'history',
    titleKey: 'historyTitle',
    dataUrl: 'data/history/changes.json',
    page: { render: render, buildFilters: buildFilters, bind: bind }
  });
})();
