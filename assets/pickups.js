/* 地圖燭光頁。語言、主題、時間格式與載入流程沿用 shop.js。
 *
 * 兩份資料在瀏覽器端合併，更新頻率不同：
 *   發放設定  data/level_pickups/current.json，遊戲改版才更新
 *   活動時間  skyevent 的 schedule.json，每 30 分鐘更新
 *
 * 活動時間讀進來後直接換掉 shop.js 的 state.events.events（形狀相同），
 * 狀態判斷就能共用 resolveStatus()。讀不到 skyevent 時什麼都不換，
 * 自然退回本站每天抓的 data/events.json。
 */
(function () {
  'use strict';

  var C = SkyShop.core;
  var el = C.el, t = C.t;

  var DAILY = 'global_daily_reset_time';   // 每天都開的，不算活動
  var ORDER = { active: 0, upcoming: 1, permanent: 2, unscheduled: 3 };
  var SHOW_SOURCES = 3;                    // 一張卡直接列出的發放點數量，其餘收合

  var view = { mode: 'pool', status: '*', currency: '*', map: '*', q: '' };
  var names = { maps: {}, pools: {} };
  var seen = { meta: {}, events: {} };
  var log = null;
  var open = {};      // 展開中的 <details>，每分鐘重畫時要還原

  function $(id) { return document.getElementById(id); }
  function data() { return C.state.data; }

  /* ---------- skyevent 活動時間 ---------- */

  var SKYEVENT = 'https://voidcipher3.github.io/skyevent/data/';
  var MIN = 60;
  // skyevent 在整點與半點抓，之後還要 commit 並部署 Pages，所以晚 4 分鐘再看
  var REFRESH = 34 * MIN;
  var RETRY = 5 * MIN;
  var OLD_HOURS = 2;
  var sched = { at: 0, next: 0, busy: false, failed: false };

  function nowSec() { return Math.floor(Date.now() / 1000); }

  // skyevent 的時間字串是 UTC+8 但沒有標時區，不補上的話會被當成使用者當地時間
  function parseTaipei(s) {
    var ms = Date.parse(String(s).replace(' ', 'T') + '+08:00');
    if (isNaN(ms)) throw new Error('bad time: ' + s);
    return ms / 1000;
  }

  function getJson(url) {
    return fetch(url + '?t=' + Date.now(), { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
      return r.json();
    });
  }

  function useSchedule(json) {
    var events = {};
    json.data.events.forEach(function (e) {
      var slot = events[e.name] || (events[e.name] = { w: [], p: false });
      if (e.end === null) slot.p = true;
      else slot.w.push([parseTaipei(e.start), parseTaipei(e.end)]);
    });
    if (!Object.keys(events).length) throw new Error('empty schedule');
    C.state.events.events = events;
    sched.at = parseTaipei(json.meta.fetched_at_fmt);
  }

  // 先看 200 bytes 的 status.json，真的有新資料才下載 schedule.json（約 350 KB）
  function refreshSchedule() {
    if (sched.busy || document.hidden || nowSec() < sched.next) return;
    sched.busy = true;
    getJson(SKYEVENT + 'status.json').then(function (s) {
      var at = parseTaipei(s.snapshots.event_schedule.fetched_at_fmt);
      if (at <= sched.at) return;
      return getJson(SKYEVENT + 'schedule.json').then(useSchedule);
    }).then(function () {
      sched.failed = false;
    }).catch(function (err) {
      console.warn('skyevent', err);
      sched.failed = true;
    }).then(function () {
      sched.busy = false;
      var due = sched.at + REFRESH;
      sched.next = due > nowSec() ? due : nowSec() + RETRY;
      render();
    });
  }

  function renderSchedule() {
    var node = $('sched');
    node.className = '';
    if (!sched.at) {
      node.textContent = sched.failed
        ? t('pkSchedBackup', { d: C.formatAbsolute(C.state.events.meta.fetchedAt) }) : '';
      node.className = 'sort-note';
      return;
    }
    var hours = Math.floor((nowSec() - sched.at) / 3600);
    if (hours >= OLD_HOURS) {
      node.textContent = t('pkSchedOld', { h: hours });
      node.className = 'sort-note';
      return;
    }
    node.textContent = t('pkSched', { d: C.formatAbsolute(sched.at) })
      + '  ·  ' + t('pkSchedNext', { d: C.formatAbsolute(sched.next) });
  }

  /* ---------- 整理 ---------- */

  function label(kind, id) {
    var n = names[kind][id];
    return (n && n[C.state.lang]) || id;
  }
  // 有名稱時連代號一起顯示，方便和遊戲資料對照
  function mapLabel(id) {
    var n = label('maps', id);
    return n === id ? id : n + ' (' + id + ')';
  }

  function timing(event) {
    return event === DAILY ? { status: 'permanent' } : C.resolveStatus(event);
  }

  function isWax(ev) { return ev.currency_type === 'wax'; }

  // 設定完全相同、只差在地圖的發放點併成一列
  function buildSources() {
    var out = [], index = {};
    data().common.forEach(function (em) {
      em.events.forEach(function (ev) {
        out.push({ emitter: em.emitter_name, ev: ev, maps: null, except: em.except });
      });
    });
    Object.keys(data().maps).forEach(function (map) {
      data().maps[map].forEach(function (em) {
        em.events.forEach(function (ev) {
          var key = em.emitter_name + JSON.stringify(ev);
          if (!index[key]) {
            index[key] = { emitter: em.emitter_name, ev: ev, maps: [] };
            out.push(index[key]);
          }
          index[key].maps.push(map);
        });
      });
    });
    return out;
  }

  function onMap(src, map) {
    return src.maps ? src.maps.indexOf(map) !== -1 : src.except.indexOf(map) === -1;
  }

  function hasText(parts) {
    return !view.q || parts.join(' ').toLowerCase().indexOf(view.q.toLowerCase()) !== -1;
  }
  function sourceText(src) {
    return [src.emitter, src.ev.event_name, src.ev.pool_name, label('pools', src.ev.pool_name)]
      .concat((src.maps || []).map(mapLabel));
  }

  function keepSource(src) {
    if (view.currency !== '*' && (view.currency === 'wax') !== isWax(src.ev)) return false;
    if (view.map !== '*' && !onMap(src, view.map)) return false;
    return true;
  }

  function bySchedule(a, b) {
    return ORDER[timing(a.ev.event_name).status] - ORDER[timing(b.ev.event_name).status];
  }

  /* ---------- 文字 ---------- */

  function duration(minutes) { return C.formatDuration(minutes * 60); }

  // 只列機率大於 0 的大小；機率 0 的位置，燭光量不一定是 0
  function chunkText(ev) {
    var sizes = [];
    ev.chunk_size_likelihood.forEach(function (p, i) {
      if (p > 0) sizes.push([ev.chunk_size_amount[i], p]);
    });
    if (sizes.length === 1) return String(sizes[0][0]);
    return sizes.map(function (s) {
      return t('pkEmitChance', { a: s[0], p: Math.round(s[1] * 1000) / 10 });
    }).join(t('pkOr'));
  }

  function emitText(src) {
    var ev = src.ev;
    // 共通發放點是玩家觸發的，照「每秒發一次」寫會變成一天 43 萬，只寫每份多少
    if (!src.maps) return t('pkPer', { a: chunkText(ev) });
    var text = t('pkEmit', { i: ev.emit_interval, n: ev.chunks_per_emit, a: chunkText(ev) });
    // 持續一整天以上的，看活動時間就好
    if (ev.active_duration >= 1439 || ev.event_name === DAILY) return text;
    return text + ' · ' + (ev.preactive_duration
      ? t('pkDelay', { n: ev.preactive_duration, d: duration(ev.active_duration) })
      : t('pkLast', { d: duration(ev.active_duration) }));
  }

  function chip(status) {
    return el('span', 'chip chip-' + status, t('pk' + C.cap(status)));
  }

  function whenNode(event) {
    var st = timing(event), box = el('p', 'timing'), now = nowSec();
    if (st.status === 'permanent') return null;
    if (st.status === 'active') {
      box.appendChild(el('span', 'countdown', t('endsIn', { t: C.formatDuration(st.end - now) })));
      box.appendChild(el('span', 'abs', t('endsAt', { d: C.formatAbsolute(st.end) })));
    } else if (st.status === 'upcoming') {
      box.appendChild(el('span', 'countdown', t('startsIn', { t: C.formatDuration(st.start - now) })));
      box.appendChild(el('span', 'abs', t('startsAt', { d: C.formatAbsolute(st.start) })));
    } else if (seen.meta.since) {
      var day = seen.events[event];
      box.appendChild(el('span', 'abs', day ? t('pkSeen', { d: day }) : t('pkNotSeen', { d: seen.meta.since })));
    }
    return box;
  }

  /* ---------- 繪製 ---------- */

  function details(key, cls, summary) {
    var node = el('details', cls), head = el('summary', null, summary);
    head.setAttribute('data-key', key);
    node.open = !!open[key];
    node.appendChild(head);
    return node;
  }

  function sourceNode(src, opts) {
    var box = el('div', 'pk-src');
    if (!opts.hideMaps) {
      box.appendChild(el('p', 'pk-maps', src.maps
        ? src.maps.map(mapLabel).join(t('pkOr'))
        : (src.except.length ? t('pkCommonExcept', { m: src.except.map(mapLabel).join(t('pkOr')) })
          : t('pkCommon'))));
    }
    if (opts.pool) {
      var line = el('p', 'price');
      line.appendChild(el('span', 'pk-maps', label('pools', src.ev.pool_name)));
      line.appendChild(chip(timing(src.ev.event_name).status));
      box.appendChild(line);
      box.appendChild(el('p', null, src.ev.pool_amount + ' ' + t('pkLimit')
        + (isWax(src.ev) ? '' : ' · ' + t('pkEvent'))));
    }
    box.appendChild(el('p', null, emitText(src)));
    var when = whenNode(src.ev.event_name);
    if (when) box.appendChild(when);
    box.appendChild(el('p', 'meta', src.emitter + '  ·  ' + src.ev.event_name));
    return box;
  }

  // 太長的收合；只多一個時不值得收
  function addSources(node, key, list, opts) {
    var show = list.length > SHOW_SOURCES + 1 ? SHOW_SOURCES : list.length;
    list.slice(0, show).forEach(function (s) { node.appendChild(sourceNode(s, opts)); });
    if (show === list.length) return;
    var more = details(key, 'pk-more', t('pkMore', { n: list.length - show }));
    list.slice(show).forEach(function (s) { more.appendChild(sourceNode(s, opts)); });
    node.appendChild(more);
  }

  function poolCard(pool) {
    var node = el('article', 'item' + (pool.common ? ' pk-wide' : ''));
    var head = el('header', 'item-head');
    head.appendChild(el('h3', 'item-name', label('pools', pool.id)));
    head.appendChild(chip(pool.status));
    node.appendChild(head);

    var line = el('div', 'price');
    line.appendChild(el('span', 'price-main', String(pool.amount)));
    line.appendChild(el('span', 'price-sub', t('pkLimit')));
    line.appendChild(el('span', 'tag', t(pool.wax ? 'pkWax' : 'pkEvent')));
    node.appendChild(line);

    addSources(node, 'pool:' + pool.id, pool.sources.slice().sort(bySchedule), {});
    node.appendChild(el('div', 'meta', pool.id));
    return node;
  }

  function renderPools(list) {
    var pools = {};
    buildSources().filter(keepSource).forEach(function (src) {
      var id = src.ev.pool_name;
      var p = pools[id] || (pools[id] = {
        id: id, amount: src.ev.pool_amount, wax: isWax(src.ev), sources: [], status: 'unscheduled'
      });
      p.sources.push(src);
      if (!src.maps) p.common = true;
      var st = timing(src.ev.event_name).status;
      if (ORDER[st] < ORDER[p.status]) p.status = st;
    });
    var rows = Object.keys(pools).map(function (k) { return pools[k]; }).filter(function (p) {
      if (view.status !== '*' && p.status !== view.status) return false;
      return hasText([].concat.apply([], p.sources.map(sourceText)));
    }).sort(function (a, b) {
      return (b.common ? 1 : 0) - (a.common ? 1 : 0)
        || ORDER[a.status] - ORDER[b.status] || b.amount - a.amount || a.id.localeCompare(b.id);
    });
    $('count').textContent = t('pkCount', { n: rows.length });
    list.className = 'list pk-list';
    rows.forEach(function (p) { list.appendChild(poolCard(p)); });
    return rows.length;
  }

  function renderMaps(list) {
    var sources = buildSources().filter(keepSource), shown = 0, plain = [];
    list.className = 'list pk-list';
    Object.keys(data().maps).filter(function (m) {
      return view.map === '*' || m === view.map;
    }).forEach(function (map) {
      if (!data().maps[map].length) { plain.push(map); return; }
      var own = sources.filter(function (s) {
        return s.maps && onMap(s, map)
          && (view.status === '*' || timing(s.ev.event_name).status === view.status)
          && hasText([mapLabel(map)].concat(sourceText({ emitter: s.emitter, ev: s.ev, maps: [map] })));
      }).sort(bySchedule);
      if (!own.length) return;
      shown++;
      var node = el('article', 'item');
      node.appendChild(el('h3', 'item-name', mapLabel(map)));
      addSources(node, 'map:' + map, own, { hideMaps: true, pool: true });
      list.appendChild(node);
    });
    plain = plain.filter(function (m) { return hasText([mapLabel(m)]); });
    if (plain.length && view.status === '*' && view.currency !== 'event') {
      var box = el('article', 'item pk-wide');
      var d = details('plain', 'pk-more', t('pkPlain', { n: plain.length }));
      d.appendChild(el('p', 'pk-codes', plain.map(mapLabel).join(t('pkOr'))));
      box.appendChild(d);
      list.appendChild(box);
      shown++;
    }
    $('count').textContent = '';
    return shown;
  }

  /* ---------- 版本變動 ---------- */

  function fieldText(ev, field) {
    if (field === 'chunk') return chunkText(ev);
    if (field === 'preactive_duration' || field === 'active_duration') return duration(ev[field]);
    if (field === 'pool_name') return label('pools', ev.pool_name);
    return String(ev[field]);
  }

  function changedFields(a, b) {
    var out = [];
    Object.keys(b).forEach(function (k) {
      if (JSON.stringify(a[k]) === JSON.stringify(b[k])) return;
      if (k.indexOf('chunk_size') === 0) k = 'chunk';   // 機率與燭光量要一起看
      if (out.indexOf(k) === -1) out.push(k);
    });
    return out;
  }

  function opCard(op) {
    var kind = !op.before ? 'added' : (!op.after ? 'removed' : 'changed');
    var ev = op.after || op.before;
    var node = el('article', 'item item-' + kind);
    var head = el('header', 'item-head');
    head.appendChild(el('h3', 'item-name', label('pools', ev.pool_name)));
    head.appendChild(el('span', 'chip chip-' + kind, t('change' + C.cap(kind))));
    node.appendChild(head);
    node.appendChild(el('p', 'item-desc', op.maps.length > 6
      ? t('pkMapCount', { n: op.maps.length }) : op.maps.map(mapLabel).join(t('pkOr'))));
    if (kind === 'changed') {
      var dl = el('dl', 'diff');
      changedFields(op.before, op.after).forEach(function (f) {
        dl.appendChild(el('dt', null, t('field_' + f)));
        var dd = el('dd');
        dd.appendChild(el('del', null, fieldText(op.before, f)));
        dd.appendChild(document.createTextNode(' → '));
        dd.appendChild(el('ins', null, fieldText(op.after, f)));
        dl.appendChild(dd);
      });
      node.appendChild(dl);
    } else {
      node.appendChild(el('p', 'item-desc', ev.pool_amount + ' ' + t('pkLimit') + ' · '
        + t('pkEmit', { i: ev.emit_interval, n: ev.chunks_per_emit, a: chunkText(ev) })));
    }
    node.appendChild(el('div', 'meta', op.emitter + '  ·  ' + op.event));
    return node;
  }

  function renderLog(list) {
    list.className = '';
    $('count').textContent = '';
    if (!log) { list.appendChild(el('p', 'empty', t('loadError'))); return 1; }
    if (!log.changes.length) {
      list.appendChild(el('p', 'empty',
        t('pkLogNone', { v: log.meta.version, d: C.formatAbsolute(log.meta.since) })));
      return 1;
    }
    log.changes.slice().reverse().forEach(function (c) {
      var box = el('section', 'hist-section');
      box.appendChild(el('h2', 'hist-title', c.version));
      box.appendChild(el('p', 'hist-note', C.formatAbsolute(c.at) + '  ·  ' + t('pkLogFrom', { v: c.from })));
      var moved = false;
      [['pkMapsAdded', c.mapsAdded], ['pkMapsRemoved', c.mapsRemoved]].forEach(function (x) {
        if (!x[1].length) return;
        moved = true;
        box.appendChild(el('p', 'pk-codes', t(x[0]) + ' (' + x[1].length + '): '
          + x[1].map(mapLabel).join(t('pkOr'))));
      });
      var ops = c.ops.filter(function (op) {
        var ev = op.after || op.before;
        if (view.currency !== '*' && (view.currency === 'wax') !== isWax(ev)) return false;
        if (view.map !== '*' && op.maps.indexOf(view.map) === -1) return false;
        return hasText(sourceText({
          emitter: op.emitter, maps: op.maps, ev: { event_name: op.event, pool_name: ev.pool_name }
        }));
      });
      if (!c.ops.length && !moved) box.appendChild(el('p', 'hist-note', t('pkLogSame')));
      else if (c.ops.length && !ops.length) box.appendChild(el('p', 'hist-note', t('pkLogFilter')));
      var grid = el('div', 'list');
      ops.forEach(function (op) { grid.appendChild(opCard(op)); });
      box.appendChild(grid);
      list.appendChild(box);
    });
    return 1;
  }

  function render() {
    refreshSchedule();
    var list = $('list'), meta = data().meta;
    var focus = document.activeElement && document.activeElement.getAttribute('data-key');
    $('updated').textContent = t('pkData', { v: meta.version, d: C.formatAbsolute(meta.capturedAt) });
    renderSchedule();
    $('p-status-field').hidden = view.mode === 'log';
    Array.prototype.forEach.call(list.querySelectorAll('details'), function (d) {
      open[d.firstChild.getAttribute('data-key')] = d.open;
    });
    list.textContent = '';
    var n = { pool: renderPools, map: renderMaps, log: renderLog }[view.mode](list);
    if (!n) list.appendChild(el('p', 'empty', t('empty')));
    if (focus) {
      Array.prototype.forEach.call(list.querySelectorAll('[data-key]'), function (node) {
        if (node.getAttribute('data-key') === focus) node.focus({ preventScroll: true });
      });
    }
  }

  /* ---------- 控制項 ---------- */

  function fill(id, options, value) {
    var sel = $(id);
    sel.textContent = '';
    options.forEach(function (o) {
      var n = el('option', null, o[1]);
      n.value = o[0];
      sel.appendChild(n);
    });
    sel.value = value;
  }

  function buildFilters() {
    fill('p-view', [['pool', t('pkViewPool')], ['map', t('pkViewMap')], ['log', t('pkViewLog')]], view.mode);
    fill('p-status', [['*', t('pkAll')]].concat(Object.keys(ORDER).map(function (s) {
      return [s, t('pk' + C.cap(s))];
    })), view.status);
    fill('p-currency', [['*', t('pkAll')], ['wax', t('pkWax')], ['event', t('pkEvent')]], view.currency);
    // 有專屬發放點的地圖才值得篩，其餘 81 張的內容都一樣
    fill('p-map', [['*', t('pkAll')]].concat(Object.keys(data().maps).filter(function (m) {
      return data().maps[m].length;
    }).map(function (m) { return [m, mapLabel(m)]; })), view.map);
  }

  function bind() {
    function on(id, event, apply) {
      $(id).addEventListener(event, function () { apply($(id).value); render(); });
    }
    on('p-view', 'change', function (v) { view.mode = v; });
    on('p-status', 'change', function (v) { view.status = v; });
    on('p-currency', 'change', function (v) { view.currency = v; });
    on('p-map', 'change', function (v) { view.map = v; });
    on('p-q', 'input', function (v) { view.q = v.trim(); });
    // 分頁在背景時不抓；切回來若已過期就立刻補
    document.addEventListener('visibilitychange', function () { if (!document.hidden) render(); });

    // 這三份缺了都不影響主要內容，晚到就重畫
    getJson('i18n/pickups.json').then(function (d) { names = d; buildFilters(); render(); })
      .catch(function (err) { console.warn(err); });
    getJson('data/event_seen.json').then(function (d) { seen = d; render(); })
      .catch(function (err) { console.warn(err); });
    getJson('data/level_pickups/changes.json').then(function (d) { log = d; render(); })
      .catch(function (err) { console.warn(err); });
  }

  // shop.js 每分鐘會呼叫一次 render()，refreshSchedule() 借這個節拍檢查，不另開計時器
  SkyShop.init({
    kind: 'pickups',
    titleKey: 'pickupsTitle',
    dataUrl: 'data/level_pickups/current.json',
    page: { render: render, buildFilters: buildFilters, bind: bind }
  });
})();
