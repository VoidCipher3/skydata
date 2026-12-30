/* 任務查詢與頻率（quest.html）。資料是 data/quest_stats.json，由 build_quest_stats.py 產生。
 *
 * 只陳述紀錄：出現幾次、多久一次、距離上次幾天。不推測下次什麼時候出現 ——
 * 很多任務一年只出現一兩次，樣本撐不起預測。
 */
(function (global) {
  'use strict';

  var TEXT = {
    tw: {
      title: '任務查詢與頻率', search: '搜尋任務，例如：彩虹', type: '類型', sort: '排序',
      regular: '常駐任務', event: '活動任務', all: '全部',
      byCount: '出現次數', byRecent: '最近出現', byLong: '最久沒出現',
      badge: '{a} ～ {b}，有紀錄 {n} 天', missing: '缺 {n} 天：{r}。跨過缺口的間隔不列入統計。',
      found: '共 {n} 種任務', none: '沒有符合的任務。', more: '顯示全部 {n} 種',
      times: '{n} 次', ago: '{n} 天前', today: '今天', usual: '通常隔 {n} 天', unknown: '間隔資料不足',
      share: '占有紀錄天數的 {p}%', last: '最近一次 {d}', range: '間隔最短 {a} 天、最長 {b} 天，中位數 {m} 天',
      chart: '兩次出現之間隔幾天', bar: '隔 {d} 天：{n} 次', few: '有效間隔只有 {n} 筆，太少，不畫分佈圖。',
      days: '天', dates: '出現過的日期', keys: '代碼', error: '統計資料載入失敗。', open: '查看 {d} 的任務'
    },
    cn: {
      title: '任务查询与频率', search: '搜索任务，例如：彩虹', type: '类型', sort: '排序',
      regular: '常驻任务', event: '活动任务', all: '全部',
      byCount: '出现次数', byRecent: '最近出现', byLong: '最久没出现',
      badge: '{a} ～ {b}，有记录 {n} 天', missing: '缺 {n} 天：{r}。跨过缺口的间隔不列入统计。',
      found: '共 {n} 种任务', none: '没有符合的任务。', more: '显示全部 {n} 种',
      times: '{n} 次', ago: '{n} 天前', today: '今天', usual: '通常隔 {n} 天', unknown: '间隔数据不足',
      share: '占有记录天数的 {p}%', last: '最近一次 {d}', range: '间隔最短 {a} 天、最长 {b} 天，中位数 {m} 天',
      chart: '两次出现之间隔几天', bar: '隔 {d} 天：{n} 次', few: '有效间隔只有 {n} 笔，太少，不画分布图。',
      days: '天', dates: '出现过的日期', keys: '代码', error: '统计数据加载失败。', open: '查看 {d} 的任务'
    },
    en: {
      title: 'Quest search and frequency', search: 'Search quests, e.g. rainbow', type: 'Type', sort: 'Sort',
      regular: 'Regular quests', event: 'Event quests', all: 'All',
      byCount: 'Most frequent', byRecent: 'Most recent', byLong: 'Longest absent',
      badge: '{a} to {b}, {n} days recorded', missing: '{n} days missing: {r}. Gaps that span them are left out.',
      found: '{n} quests', none: 'No matching quests.', more: 'Show all {n}',
      times: '{n}×', ago: '{n}d ago', today: 'today', usual: 'usually every {n}d', unknown: 'not enough gaps',
      share: '{p}% of recorded days', last: 'Last seen {d}', range: 'Gap: shortest {a}d, longest {b}d, median {m}d',
      chart: 'Days between appearances', bar: '{d} days: {n}×', few: 'Only {n} usable gaps, too few to chart.',
      days: 'days', dates: 'Dates seen', keys: 'Ids', error: 'Could not load the statistics.', open: 'Show quests for {d}'
    }
  };
  var FIRST = 15;         // 先列幾種，其餘按「顯示全部」
  var MIN_GAPS = 5;       // 少於這個數量不畫分佈圖
  var DAY = 86400000;

  var lang = 'tw', data = null, failed = false, open = {}, expanded = false;

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function t(key, vars) {
    return TEXT[lang][key].replace(/\{(\w+)\}/g, function (m, k) { return vars && k in vars ? vars[k] : m; });
  }
  function dayNo(d) { return Date.parse(d + 'T00:00:00Z') / DAY; }
  function lastDate(q) { return data.dates[q.days[q.days.length - 1]]; }
  function since(q) { return dayNo(data.meta.last) - dayNo(lastDate(q)); }
  function median(list) {
    var s = list.slice().sort(function (a, b) { return a - b; }), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  // 忽略空白與大小寫：「收集 藍色光芒」中間有遊戲留下的空格，玩家不會照打
  function norm(s) { return s.toLowerCase().replace(/\s+/g, ''); }

  function matches(q, needle, type) {
    if (type !== 'all' && q.event !== (type === 'event')) return false;
    if (!needle) return true;
    return [q.name.tw, q.name.cn, q.name.en].concat(q.ids).some(function (s) {
      return norm(s).indexOf(needle) !== -1;
    });
  }

  /* ---------- 間隔分佈圖 ---------- */

  function histogram(gaps) {
    var max = Math.max.apply(null, gaps);
    var width = [1, 2, 5, 7, 10, 20, 30].filter(function (w) { return max / w <= 24; })[0] || 50;
    var bins = [];
    for (var i = 0; i < Math.ceil(max / width); i++) bins.push(0);
    gaps.forEach(function (g) { bins[Math.ceil(g / width) - 1]++; });
    var top = Math.max.apply(null, bins);

    var box = el('figure', 'qs-chart');
    box.appendChild(el('figcaption', null, t('chart')));
    var plot = el('div', 'qs-plot');
    bins.forEach(function (n, i) {
      var from = i * width + 1, to = (i + 1) * width;
      var label = t('bar', { d: from === to ? from : from + '–' + to, n: n });
      var col = el('div', 'qs-col');
      col.setAttribute('data-tip', label);
      col.setAttribute('role', 'img');
      col.setAttribute('aria-label', label);
      var bar = el('span', 'qs-bin');
      bar.style.height = (n / top * 100) + '%';
      col.appendChild(bar);
      plot.appendChild(col);
    });
    box.appendChild(plot);
    var axis = el('div', 'qs-axis');
    axis.appendChild(el('span', null, '1'));
    axis.appendChild(el('span', null, bins.length * width + ' ' + t('days')));
    box.appendChild(axis);
    return box;
  }

  /* ---------- 單一任務的細節 ---------- */

  function showDay(d) {
    $('history-picker').value = d;
    global.searchHistory();
    $('history-picker').scrollIntoView({ block: 'center' });
  }

  function detail(q) {
    var box = el('div', 'qs-detail');
    var facts = [
      t('share', { p: (q.days.length / data.meta.recorded * 100).toFixed(1) }),
      t('last', { d: lastDate(q) })
    ];
    if (q.gaps.length) {
      facts.push(t('range', {
        a: Math.min.apply(null, q.gaps), b: Math.max.apply(null, q.gaps), m: median(q.gaps)
      }));
    }
    box.appendChild(el('p', null, facts.join('  ·  ')));
    if (q.gaps.length >= MIN_GAPS) box.appendChild(histogram(q.gaps));
    else if (q.days.length > 1) box.appendChild(el('p', 'qs-muted', t('few', { n: q.gaps.length })));

    box.appendChild(el('p', 'qs-label', t('dates')));
    var months = {}, order = [];
    q.days.slice().reverse().forEach(function (i) {
      var d = data.dates[i], m = d.slice(0, 7);
      if (!months[m]) { months[m] = []; order.push(m); }
      months[m].push(d);
    });
    var list = el('div', 'qs-months');
    order.forEach(function (m) {
      list.appendChild(el('span', 'qs-month', m));
      var cell = el('span', 'qs-days');
      months[m].reverse().forEach(function (d) {
        var b = el('button', 'qs-day', String(Number(d.slice(8))));
        b.type = 'button';
        b.title = t('open', { d: d });
        b.setAttribute('aria-label', b.title);
        b.addEventListener('click', function () { showDay(d); });
        cell.appendChild(b);
      });
      list.appendChild(cell);
    });
    box.appendChild(list);
    box.appendChild(el('p', 'qs-muted', t('keys') + '：' + q.ids.join(', ')));
    return box;
  }

  /* ---------- 清單 ---------- */

  function row(q, max) {
    var id = q.ids[0];
    var item = el('div', 'qs-item');
    var head = el('button', 'qs-row');
    head.type = 'button';
    head.setAttribute('aria-expanded', String(!!open[id]));
    head.appendChild(el('span', 'qs-name', q.name[lang]));

    var count = el('span', 'qs-count');
    var track = el('span', 'qs-track');
    var bar = el('span', 'qs-bar');
    bar.style.width = (q.days.length / max * 100) + '%';
    track.appendChild(bar);
    count.appendChild(track);
    count.appendChild(el('span', 'qs-num', t('times', { n: q.days.length })));
    head.appendChild(count);

    var ago = since(q);
    head.appendChild(el('span', 'qs-ago', ago ? t('ago', { n: ago }) : t('today')));
    head.appendChild(el('span', 'qs-gap',
      q.gaps.length >= MIN_GAPS ? t('usual', { n: median(q.gaps) }) : t('unknown')));
    head.addEventListener('click', function () {
      open[id] = !open[id];
      head.setAttribute('aria-expanded', String(open[id]));
      if (open[id]) item.appendChild(detail(q));
      else item.removeChild(item.lastChild);
    });
    item.appendChild(head);
    if (open[id]) item.appendChild(detail(q));
    return item;
  }

  function render() {
    var list = $('qs-list');
    list.textContent = '';
    if (failed) { list.appendChild(el('p', 'qs-muted', t('error'))); return; }
    if (!data) return;

    var needle = norm($('qs-search').value), type = $('qs-type').value, sort = $('qs-sort').value;
    var rows = data.quests.filter(function (q) { return matches(q, needle, type); });
    // 檔案本身已照次數排序；sort 是穩定排序，天數相同時會維持次數多的在前
    if (sort !== 'count') {
      rows.sort(function (a, b) { return (since(a) - since(b)) * (sort === 'recent' ? 1 : -1); });
    }
    $('qs-found').textContent = t('found', { n: rows.length });
    if (!rows.length) { list.appendChild(el('p', 'qs-muted', t('none'))); return; }

    var max = Math.max.apply(null, rows.map(function (q) { return q.days.length; }));
    var shown = expanded || needle ? rows : rows.slice(0, FIRST);
    shown.forEach(function (q) { list.appendChild(row(q, max)); });
    if (shown.length < rows.length) {
      var more = el('button', 'lang-btn qs-more', t('more', { n: rows.length }));
      more.type = 'button';
      more.addEventListener('click', function () { expanded = true; render(); });
      list.appendChild(more);
    }
  }

  function fill(id, options) {
    var sel = $(id), keep = sel.value;
    sel.textContent = '';
    options.forEach(function (o) {
      var n = el('option', null, t(o[1]));
      n.value = o[0];
      sel.appendChild(n);
    });
    sel.value = keep || options[0][0];
  }

  function setLang(next) {
    lang = TEXT[next] ? next : 'tw';
    $('qs-title').textContent = t('title');
    $('qs-search').placeholder = t('search');
    $('qs-search').setAttribute('aria-label', t('search'));
    $('qs-type').setAttribute('aria-label', t('type'));
    $('qs-sort').setAttribute('aria-label', t('sort'));
    fill('qs-type', [['regular', 'regular'], ['event', 'event'], ['all', 'all']]);
    fill('qs-sort', [['count', 'byCount'], ['recent', 'byRecent'], ['long', 'byLong']]);
    if (data) {
      var m = data.meta, lost = 0;
      var ranges = m.missing.map(function (r) {
        lost += dayNo(r[1]) - dayNo(r[0]) + 1;
        return r[0] === r[1] ? r[0] : r[0] + ' ～ ' + r[1];
      });
      $('qs-badge').textContent = t('badge', { a: m.first, b: m.last, n: m.recorded });
      $('qs-missing').textContent = lost ? t('missing', { n: lost, r: ranges.join(lang === 'en' ? ', ' : '、') }) : '';
    }
    render();
  }

  function init(initial) {
    $('qs-search').addEventListener('input', render);
    $('qs-type').addEventListener('change', render);
    $('qs-sort').addEventListener('change', render);
    setLang(initial);
    fetch('data/quest_stats.json?t=' + Date.now()).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (d) { data = d; }).catch(function (err) {
      console.error(err);
      failed = true;
    }).then(function () { setLang(lang); });
  }

  global.QuestStats = { init: init, setLang: setLang };
})(window);
