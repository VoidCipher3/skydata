/* skyquest 商店頁共用邏輯。iap.html 與 shop.html 各傳一份 config 進 SkyShop.init()。
 *
 * 三條不可違反的規則：
 *
 * 1. 所有時間以 epoch 秒流動，只在 formatAbsolute() 一處轉成當地時間。
 *    遊戲換日錨在美西當地時間（夏令 07:00 UTC、冬令 08:00 UTC），
 *    中途做任何 offset 加減都會在換季時錯一小時。
 *
 * 2. 倒數用的是使用者裝置時鐘，所以每個倒數旁邊一律並排顯示絕對時刻 ——
 *    裝置時間有問題的人才看得出來。
 *
 * 3. 上架狀態在這裡即時算，不吃 build 期寫死的值。
 *    build 是每天一次，活動卻可能在任何時刻開始；狀態寫死會讓
 *    凌晨三點開賣的東西顯示「即將上架」到下午三點，跟旁邊的即時倒數互相矛盾。
 */
(function (global) {
  'use strict';

  // 資料年齡門檻。cron 是每天 15:00 GMT+8，正常年齡在 0–24h 之間循環，
  // 所以門檻必須大於 24h，否則每天更新前都會誤報。
  // 26h：漏更一次後兩小時亮燈，那兩小時留給排隊與 retry。
  // 50h：連續漏更兩次，倒數已不可信，停用。
  var STALE_WARN_HOURS = 26;
  var STALE_SEVERE_HOURS = 50;

  var DAY = 86400;
  var WEEK = 604800;

  var S_PERMANENT = 'permanent';
  var S_ACTIVE = 'active';
  var S_UPCOMING = 'upcoming';
  var S_UNSCHEDULED = 'unscheduled';

  var STATUS_ORDER = { active: 0, upcoming: 1, permanent: 2, unscheduled: 3 };

  var state = {
    lang: 'tw',
    ui: {},
    names: { commerce: {}, items: {} },
    data: null,
    events: null,
    config: null,
    filters: {},
    sort: 'default',
    hideFree: false,
    view: 'compact',
    shops: {},
    loyalty: {}
  };

  /* ---------- 小工具 ---------- */

  function $(sel) { return document.querySelector(sel); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  function t(key, vars) {
    var s = state.ui[key];
    if (s === undefined) return key;
    if (!vars) return s;
    return s.replace(/\{(\w+)\}/g, function (m, k) {
      return vars[k] !== undefined ? vars[k] : m;
    });
  }
  function nowSec() { return Math.floor(Date.now() / 1000); }
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

  function formatAbsolute(epoch) {
    if (!epoch) return '';
    // 唯一做時區轉換的地方 —— 交給瀏覽器，不自己算 offset。
    return new Date(epoch * 1000).toLocaleString(undefined, {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit'
    });
  }

  function formatDuration(seconds) {
    if (seconds <= 0) return t('timeMin', { n: 0 });
    var d = Math.floor(seconds / DAY);
    var h = Math.floor((seconds % DAY) / 3600);
    var m = Math.floor((seconds % 3600) / 60);
    var parts = [];
    if (d) parts.push(t('timeDay', { n: d }));
    if (d < 2 && h) parts.push(t('timeHour', { n: h }));
    if (!d && m) parts.push(t('timeMin', { n: m }));
    return parts.length ? parts.join(' ') : t('timeMin', { n: 0 });
  }

  /* ---------- 上架狀態（即時） ---------- */

  // events.json 的形狀：{ "global_camping": { w: [[start, end], ...], p: false } }
  // w 是所有視窗，可能重疊（skyfest_fireworks_show 有 16 個同時進行中的視窗），
  // 所以要走完全部取聯集，不能找到第一個符合的就 break。
  function resolveStatus(eventName) {
    var now = nowSec();
    if (!eventName) return { status: S_PERMANENT };

    var slot = state.events && state.events.events && state.events.events[eventName];
    if (!slot) return { status: S_UNSCHEDULED };
    if (slot.p) return { status: S_PERMANENT };

    var windows = slot.w || [];
    var activeEnd = null;
    var nextStart = null;

    for (var i = 0; i < windows.length; i++) {
      var s = windows[i][0], e = windows[i][1];
      if (s <= now && now < e) {
        // 視窗重疊時取涵蓋最晚的結束時間，否則倒數會提早歸零
        if (activeEnd === null || e > activeEnd) activeEnd = e;
      } else if (s > now && (nextStart === null || s < nextStart)) {
        nextStart = s;
      }
    }

    if (activeEnd !== null) return { status: S_ACTIVE, end: activeEnd, nextStart: nextStart };
    if (nextStart !== null) return { status: S_UPCOMING, start: nextStart };
    return { status: S_UNSCHEDULED };
  }

  /* ---------- 重置時刻 ---------- */

  // 上游只給「下一次」重置，而抓取排程剛好壓在每日重置線上
  // （cron 07:00 UTC 就是遊戲換日），拿到已過期的 daily 值是常態而非例外。
  // daily / weekly 週期固定可以安全外推；monthly / yearly 不行
  // （月長不一、跨年界、DST 讓錨點在 07:00/08:00 UTC 間跳）。
  function nextReset(kind) {
    var resets = state.events && state.events.resets;
    if (!resets) return null;
    var at = resets[kind];
    if (!at) return null;
    var now = nowSec();
    if (kind === 'daily') { while (at <= now) at += DAY; return at; }
    if (kind === 'weekly') { while (at <= now) at += WEEK; return at; }
    return at > now ? at : null;
  }

  var RESET_KIND = {
    gen_shop_daily_reset: 'daily',
    gen_shop_weekly_reset: 'weekly',
    gen_shop_monthly_reset: 'monthly',
    gen_shop_yearly_reset: 'yearly'
  };

  /* ---------- 資料新鮮度 ---------- */

  function staleness() {
    var meta = state.data && state.data.meta;
    if (!meta || !meta.fetchedAt) return { level: 'ok', hours: 0 };
    var hours = (nowSec() - meta.fetchedAt) / 3600;
    if (hours >= STALE_SEVERE_HOURS) return { level: 'severe', hours: Math.floor(hours) };
    if (hours >= STALE_WARN_HOURS) return { level: 'warn', hours: Math.floor(hours) };
    return { level: 'ok', hours: Math.floor(hours) };
  }
  function countdownsEnabled() { return staleness().level !== 'severe'; }

  /* ---------- 名稱與價格 ---------- */

  // kind 省略時用頁面自己的；history.html 同時有兩種商品，要逐筆指定
  function displayName(row, kind) {
    if ((kind || state.config.kind) === 'iap') {
      return state.names.commerce[row.nameKey] || row.nameKey || row.id;
    }
    return state.names.items[row.itemName] || row.itemName || row.name;
  }
  function displayDesc(row) {
    if (state.config.kind !== 'iap' || !row.descKey) return '';
    return state.names.commerce[row.descKey] || '';
  }

  function formatMoney(prices) {
    var code = (state.events && state.events.defaultCurrency) || 'USD';
    var defs = (state.events && state.events.priceCurrencies) || {};
    var amount = prices && prices[code];
    if (amount === null || amount === undefined) return null;
    var def = defs[code] || { symbol: '', decimals: 0 };
    return def.symbol + Number(amount).toFixed(def.decimals);
  }

  /* 酬賓商店（官網用點數兌換）：遊戲 API 只給 tier 0，沒有點數。
   * 點數由 skyiap 從 Xsolla 抓，直接讀它的 loyalty.json；
   * 讀不到就只標「酬賓兌換」，不影響其他商品。 */
  var LOYALTY_URL = 'https://voidcipher3.github.io/skyiap/data/loyalty.json';

  function isLoyalty(row) { return row.tier === 0 && row.platforms === 'xsolla'; }

  function loadLoyalty() {
    fetch(LOYALTY_URL).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (d) {
      (d.items || []).forEach(function (x) {
        // sku：xsolla.sky.xsnc01 ↔ 遊戲 id：XSNC01
        if (typeof x.points === 'number') {
          state.loyalty[String(x.sku).split('.').pop().toUpperCase()] = x.points;
        }
      });
      render();
    }).catch(function (err) { console.warn('loyalty.json', err); });
  }

  function iapPrice(row, prices) {
    if (isLoyalty(row)) {
      var points = state.loyalty[row.id];
      return points === undefined ? t('loyalty') : t('loyaltyPoints', { n: points });
    }
    return formatMoney(prices) || t('tierLabel', { n: row.tier });
  }

  // iap 用 tier（真錢），generic 用 cost（遊戲幣）。兩者不同軸，不互相比較。
  function sortValue(row) {
    return state.config.kind === 'iap' ? (row.tier || 0) : (row.cost || 0);
  }

  /* ---------- 篩選與排序 ---------- */

  // generic 有 21 種幣別（candles / heart / prestige / color_* / event_candle_*），
  // 跨幣別沒有共同單位，硬排會造出一個不存在的匯率。
  // 所以選定單一幣別後才開放依價格排序。
  function priceSortAllowed() {
    return state.config.kind === 'iap'
      || (state.filters.currency && state.filters.currency !== '*');
  }

  function matches(row) {
    var f = state.filters;
    // 上游混有一筆全空的資料（沒有商品名、商店名、幣別），不顯示
    if (state.config.kind === 'shop' && !row.itemName) return false;
    if (f.status && f.status !== '*' && row._status !== f.status) return false;
    if (f.event && f.event !== '*') {
      if ((row.eventName || '__permanent__') !== f.event) return false;
    }
    if (f.currency && f.currency !== '*' && row.currency !== f.currency) return false;
    if (f.shop && f.shop !== '*' && row.shopName !== f.shop) return false;
    if (f.type && f.type !== '*' && row.itemType !== f.type) return false;
    if (state.hideFree && sortValue(row) === 0 && !isLoyalty(row)) return false;
    if (f.q) {
      var hay = [displayName(row), row.id, row.nameKey, row.itemName, row.name, row.eventName, row.npcName]
        .filter(Boolean).join(' ').toLowerCase();
      if (hay.indexOf(f.q.toLowerCase()) === -1) return false;
    }
    return true;
  }

  function sortRows(rows) {
    var s = state.sort;
    if ((s === 'priceAsc' || s === 'priceDesc') && priceSortAllowed()) {
      var dir = s === 'priceAsc' ? 1 : -1;
      return rows.sort(function (a, b) { return (sortValue(a) - sortValue(b)) * dir; });
    }
    if (s === 'nameAsc') {
      return rows.sort(function (a, b) { return displayName(a).localeCompare(displayName(b)); });
    }
    // 密集版照 API 的原始順序，和遊戲內商店的排列一致
    if (compactView()) return rows;
    // 預設：上架中 → 即將上架 → 常駐 → 目前不可購買，組內依名稱
    return rows.sort(function (a, b) {
      var d = STATUS_ORDER[a._status] - STATUS_ORDER[b._status];
      return d || displayName(a).localeCompare(displayName(b));
    });
  }

  /* ---------- 繪製 ---------- */

  function statusChip(row) {
    var chip = el('span', 'chip chip-' + row._status, t('status' + cap(row._status)));
    // 「已結束」與「明年還沒排檔期」在上游資料裡不可區分，tooltip 要說明白
    if (row._status === S_UNSCHEDULED) chip.title = t('unscheduledHint');
    return chip;
  }

  function timingLine(row) {
    var now = nowSec();
    var st = row._timing;
    var wrap = el('div', 'timing');
    if (row._status === S_ACTIVE && st.end) {
      if (countdownsEnabled()) {
        wrap.appendChild(el('span', 'countdown', t('endsIn', { t: formatDuration(st.end - now) })));
      }
      wrap.appendChild(el('span', 'abs', t('endsAt', { d: formatAbsolute(st.end) })));
      return wrap;
    }
    if (row._status === S_UPCOMING && st.start) {
      if (countdownsEnabled()) {
        wrap.appendChild(el('span', 'countdown', t('startsIn', { t: formatDuration(st.start - now) })));
      }
      wrap.appendChild(el('span', 'abs', t('startsAt', { d: formatAbsolute(st.start) })));
      return wrap;
    }
    return null;
  }

  function resetLine(row) {
    var kind = RESET_KIND[row.resetEvent];
    if (!kind) return null;
    var at = nextReset(kind);
    var wrap = el('div', 'timing');
    wrap.appendChild(el('span', 'cycle', t('reset' + cap(kind))));
    if (!at) {
      wrap.appendChild(el('span', 'abs', t('resetStale')));
      return wrap;
    }
    if (countdownsEnabled()) {
      wrap.appendChild(el('span', 'countdown', t('resetIn', { t: formatDuration(at - nowSec()) })));
    }
    wrap.appendChild(el('span', 'abs', t('resetAt', { d: formatAbsolute(at) })));
    return wrap;
  }

  /* 染料圖是白色線稿，遊戲執行時才上色。作法與色碼都和 skytrust 的 spirit.html 相同，
   * 改色時兩邊要一起改。feColorMatrix 把 RGB 壓成定值、保留 alpha；
   * hue-rotate 不行，白色沒有色相可以轉。 */
  var DYE_COLORS = {
    black: '#3b414f', blue: '#3f7fe0', cyan: '#35c6d8', green: '#4cb860',
    magenta: '#d558ae', red: '#e2544a', white: '#eef2f7', yellow: '#f3c430'
  };
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var tintDefs = null;

  function dyeOf(url) {
    var m = /CurrencyColor([A-Z][a-z]+)\.png$/.exec(url || '');
    var name = m && m[1].toLowerCase();
    return name && DYE_COLORS[name] ? name : null;
  }

  // 染料圖就上色，其他圖不動。同一個顏色只建立一次 filter，整頁共用
  function tint(img, url) {
    var name = dyeOf(url);
    if (!name) return false;
    if (!tintDefs) {
      tintDefs = document.createElementNS(SVG_NS, 'svg');
      tintDefs.setAttribute('width', '0');
      tintDefs.setAttribute('height', '0');
      tintDefs.setAttribute('aria-hidden', 'true');
      tintDefs.style.position = 'absolute';
      document.body.appendChild(tintDefs);
    }
    var id = 'tint-' + name;
    if (!document.getElementById(id)) {
      var n = parseInt(DYE_COLORS[name].slice(1), 16);
      var rgb = [n >> 16 & 255, n >> 8 & 255, n & 255].map(function (c) { return c / 255; });
      var filter = document.createElementNS(SVG_NS, 'filter');
      filter.setAttribute('id', id);
      filter.setAttribute('color-interpolation-filters', 'sRGB');  // 預設的 linearRGB 顏色會偏亮
      var matrix = document.createElementNS(SVG_NS, 'feColorMatrix');
      matrix.setAttribute('type', 'matrix');
      matrix.setAttribute('values', rgb.map(function (c) { return '0 0 0 0 ' + c; }).join(' ') + ' 0 0 0 1 0');
      filter.appendChild(matrix);
      tintDefs.appendChild(filter);
    }
    // 黑色在深色格子上看不見，加一圈亮邊
    img.style.filter = 'url(#' + id + ')'
      + (name === 'black' ? ' drop-shadow(0 0 1px #dce6ec) drop-shadow(0 0 1px #dce6ec)' : '');
    return true;
  }

  function thumb(image) {
    if (!image) return null;
    // 沒圖就顯示原始資產名 —— 不放破圖，也不靠 onerror 事後補救
    if (!image.url) return el('span', 'asset-text', image.name);
    var img = el('img', 'asset-img');
    img.src = image.url;
    img.alt = img.title = image.label || image.name;
    img.loading = 'lazy';
    if (tint(img, image.url)) {
      // 濾鏡會連 img 自己的底色一起染，所以底板畫在外框
      img.className = '';
      var frame = el('span', 'asset-img asset-dye');
      frame.appendChild(img);
      return frame;
    }
    return img;
  }

  function assetRow(label, images) {
    if (!images || !images.length) return null;
    var wrap = el('div', 'assets');
    if (label) wrap.appendChild(el('span', 'assets-label', label));
    var strip = el('div', 'assets-strip');
    images.forEach(function (image) {
      var node = thumb(image);
      if (node) strip.appendChild(node);
    });
    wrap.appendChild(strip);
    return wrap;
  }

  function cardIap(row) {
    var card = el('article', 'item');
    var head = el('header', 'item-head');
    head.appendChild(el('h3', 'item-name', displayName(row)));
    head.appendChild(statusChip(row));
    card.appendChild(head);

    var price = el('div', 'price');
    price.appendChild(el('span', 'price-main', iapPrice(row, row.prices)));
    if (isLoyalty(row)) price.appendChild(el('span', 'price-sub', t('loyaltyShop')));
    else if (formatMoney(row.prices)) {
      price.appendChild(el('span', 'price-sub', t('tierLabel', { n: row.tier })));
    }
    if (row.giftable) price.appendChild(el('span', 'tag', t('giftable')));
    card.appendChild(price);

    var desc = displayDesc(row);
    if (desc) card.appendChild(el('p', 'item-desc', desc));

    var unlocks = assetRow(t('unlocks'), row.unlocks);
    if (unlocks) card.appendChild(unlocks);

    if (row.bonus && row.bonus.length) {
      var b = el('div', 'assets');
      b.appendChild(el('span', 'assets-label', t('bonus')));
      var strip = el('div', 'assets-strip');
      row.bonus.forEach(function (x) {
        strip.appendChild(el('span', 'asset-text', x.count + ' × ' + x.currency));
      });
      b.appendChild(strip);
      card.appendChild(b);
    }

    var timing = timingLine(row);
    if (timing) card.appendChild(timing);
    var meta = [row.npcName, row.eventName].filter(Boolean).join('  ·  ');
    if (meta) card.appendChild(el('div', 'meta', meta));
    return card;
  }

  function cardShop(row) {
    var card = el('article', 'item');
    var head = el('header', 'item-head');
    head.appendChild(el('h3', 'item-name', displayName(row)));
    head.appendChild(statusChip(row));
    card.appendChild(head);

    var price = el('div', 'price');
    if (row.cost === 0) {
      price.appendChild(el('span', 'price-main free', t('freeTag')));
    } else {
      price.appendChild(el('span', 'price-main', String(row.cost)));
      price.appendChild(el('span', 'price-sub', row.currency));
    }
    if (row.itemCount > 1) price.appendChild(el('span', 'tag', '× ' + row.itemCount));
    card.appendChild(price);

    // 624/843 是「每週期限購 1 次」，全顯示只會變雜訊，所以 >1 才印
    if (row.maxPerCycle > 1) {
      card.appendChild(el('div', 'limit', t('limitPerCycle', { n: row.maxPerCycle })));
    }

    var img = assetRow('', row.image ? [row.image] : []);
    if (img) card.appendChild(img);

    // 這是「得先在別處解鎖才能買」的前提，不是買到的東西
    var reqs = assetRow(t('requires'), row.unlockRequires);
    if (reqs) card.appendChild(reqs);

    var timing = timingLine(row);
    if (timing) card.appendChild(timing);
    // 一次性解鎖的商品買過就從遊戲商店消失，標「每日刷新」會誤導
    if (row.itemType === 'inventory_unlock') {
      card.appendChild(el('div', 'timing', t('ownOnce')));
    } else {
      var reset = resetLine(row);
      if (reset) card.appendChild(reset);
    }

    var meta = [row.shopName, row.eventName].filter(Boolean).join('  ·  ');
    if (meta) card.appendChild(el('div', 'meta', meta));
    return card;
  }

  /* ---------- 密集版 ---------- */

  var VIEW_KEY = 'sky_shop_view';
  var NO_SHOP = 'NoShop';   // 家具加購等不屬於任何店面的商品，集中放最後
  var WIDE_FROM = 19;       // 超過這個數量的店改用整列寬，不然會變成一長條

  function compactView() {
    return !state.config.page && state.view === 'compact';
  }

  // 禮包沒有 NPC 的依平台分開：官網商城、Switch 專用的，一般玩家在遊戲裡看不到
  function groupId(row) {
    if (state.config.kind !== 'iap') return row.shopName || NO_SHOP;
    if (row.npcName) return row.npcName;
    if (isLoyalty(row)) return NO_SHOP + ':loyalty';
    var only = /^\w+$/.test(row.platforms || '') ? row.platforms : '';
    return only ? NO_SHOP + ':' + only : NO_SHOP;
  }
  function isLoose(id) { return id.indexOf(NO_SHOP) === 0; }

  function shopLabel(id) {
    var name = (state.shops[state.config.kind === 'iap' ? 'npcNames' : 'names'] || {})[id];
    if (name && name[state.lang]) return name[state.lang];
    if (state.config.kind === 'iap' && isLoose(id)) {
      var platform = id.slice(NO_SHOP.length + 1);
      if (platform === 'loyalty') return t('loyaltyShop');
      return platform ? t('noNpcPlatform', { p: platform }) : t('noNpc');
    }
    return !id || id === NO_SHOP ? t('shopOther') : id;
  }

  function shortDate(epoch) {
    return new Date(epoch * 1000).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' });
  }

  // 格子上的資訊比照遊戲：圖、數量、價格。名稱與限購點開才看。
  function tile(row) {
    var node = el('button', 'tile');
    node.type = 'button';
    // 還沒開賣的維持灰階，不上色
    var off = row._status === S_UPCOMING || row._status === S_UNSCHEDULED;
    var iap = state.config.kind === 'iap';
    var free = !iap && row.cost === 0;
    var money = iap ? iapPrice(row, row.prices)
      : (free ? t('freeTag') : row.cost + ' ' + row.currency);
    var label = displayName(row) + (row.itemCount > 1 ? ' × ' + row.itemCount : '') + ', ' + money;

    if (row.image && row.image.url) {
      var img = el('img', 'tile-img');
      img.src = row.image.url;
      img.alt = '';
      img.loading = 'lazy';
      if (!off) tint(img, row.image.url);
      node.appendChild(img);
    } else {
      node.appendChild(el('span', 'tile-text', displayName(row)));
    }
    if (row.itemCount > 1) node.appendChild(el('span', 'tile-count', '×' + row.itemCount));

    var price = el('span', 'tile-price');
    var icon = !free && state.events.currencyIcons && state.events.currencyIcons[row.currency];
    if (icon) {
      var coin = el('img', 'tile-coin');
      coin.src = icon;
      coin.alt = '';
      if (!off) tint(coin, icon);
      price.appendChild(coin);
    }
    // 格子窄，整數金額省略小數（$15.00 → $15）
    price.appendChild(el('span', null, icon ? String(row.cost) : money.replace(/\.00$/, '')));
    node.appendChild(price);

    if (off) {
      // 很多圖示本來就是白色，只轉灰階看不出差別，所以同時調淡並標日期
      node.className += ' tile-off';
      if (row._timing.start) {
        node.appendChild(el('span', 'tile-date', shortDate(row._timing.start)));
        label += ', ' + t('startsAt', { d: formatAbsolute(row._timing.start) });
      }
    }
    node.title = label;
    node.setAttribute('aria-label', label);
    node.addEventListener('click', function () { openDetail(row); });
    return node;
  }

  function openDetail(row) {
    var box = $('#detail');
    var body = $('#detail-body');
    body.textContent = '';
    body.appendChild(state.config.kind === 'iap' ? cardIap(row) : cardShop(row));
    box.showModal();
  }

  function renderCompact(rows) {
    var groups = {}, ids = [];
    rows.forEach(function (row) {
      var id = groupId(row);
      if (!groups[id]) { groups[id] = []; ids.push(id); }
      groups[id].push(row);
    });
    // shops.json 的 order 決定前後（同地點的店排在一起），沒列到的照 API 順序接在後面
    // 沒指定順序的，有限時商品的排在只有常駐商品的前面
    var order = state.shops[state.config.kind === 'iap' ? 'npcOrder' : 'order'] || [];
    function rank(id) {
      if (isLoose(id)) return Infinity;
      var i = order.indexOf(id);
      if (i !== -1) return i;
      return order.length + (groups[id].some(function (r) { return r._status === S_ACTIVE; }) ? 0 : 1);
    }
    // 禮包一個 NPC 一列；商店照遊戲的三欄格子，多間並排
    var wrap = el('div', state.config.kind === 'iap' ? 'shop-rows' : 'shops');
    ids.map(function (id, i) { return { id: id, r: rank(id), i: i }; })
      .sort(function (a, b) { return a.r === b.r ? a.i - b.i : a.r - b.r; })
      .forEach(function (g) {
        var items = groups[g.id];
        var box = el('section', 'shop-box' + (items.length >= WIDE_FROM ? ' shop-wide' : ''));
        var head = el('h2', 'shop-name', shopLabel(g.id));
        head.appendChild(el('span', 'shop-count', String(items.length)));
        head.title = g.id;
        box.appendChild(head);
        var grid = el('div', 'tiles');
        items.forEach(function (row) { grid.appendChild(tile(row)); });
        box.appendChild(grid);
        wrap.appendChild(box);
      });
    return wrap;
  }

  function markViewButtons() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-view]'), function (btn) {
      var on = btn.getAttribute('data-view') === state.view;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    });
  }

  /* ---------- 主流程 ---------- */

  function recomputeStatus() {
    state.data.items.forEach(function (row) {
      var st = resolveStatus(row.eventName);
      row._status = st.status;
      row._timing = st;
    });
  }

  function render() {
    if (state.config.page) { state.config.page.render(); return; }
    recomputeStatus();
    var list = $('#list');
    var rows = state.data.items.filter(matches);
    var compact = compactView();
    var hidden = 0;
    if (compact) {
      // Funtap 專用的蠟燭包一般玩家買不到，只在詳細版保留
      rows = rows.filter(function (r) { return r.platforms !== 'funtap'; });
    }
    if (compact && (!state.filters.status || state.filters.status === '*')) {
      // 過季、沒有檔期的有 600 多筆，全放進來會淹沒現在買得到的
      var shown = rows.filter(function (r) { return r._status !== S_UNSCHEDULED; });
      hidden = rows.length - shown.length;
      rows = shown;
    }
    rows = sortRows(rows);
    list.innerHTML = '';
    list.className = compact ? '' : 'list';
    $('#count').textContent = t('count', { n: rows.length })
      + (hidden ? '  ·  ' + t('hiddenCount', { n: hidden }) : '');
    $('#sort-note').textContent = priceSortAllowed() ? '' : t('sortNeedCurrency');

    if (!rows.length) {
      list.appendChild(el('p', 'empty', t('empty')));
      return;
    }
    if (compact) { list.appendChild(renderCompact(rows)); return; }
    var frag = document.createDocumentFragment();
    var make = state.config.kind === 'iap' ? cardIap : cardShop;
    rows.forEach(function (row) { frag.appendChild(make(row)); });
    list.appendChild(frag);
  }

  function renderBanner() {
    var s = staleness();
    var bar = $('#stale');
    if (s.level === 'ok') { bar.hidden = true; return; }
    bar.hidden = false;
    bar.className = 'stale stale-' + s.level;
    bar.textContent = s.level === 'severe'
      ? t('staleSevere', { h: s.hours })
      : t('staleWarn', { h: s.hours });
  }

  /* ---------- 篩選器 ---------- */

  function fillSelect(id, options, allLabel) {
    var sel = document.getElementById(id);
    if (!sel) return;
    var keep = sel.value;
    sel.innerHTML = '';
    var all = el('option', null, allLabel);
    all.value = '*';
    sel.appendChild(all);
    options.forEach(function (opt) {
      var o = el('option', null, opt.label);
      o.value = opt.value;
      sel.appendChild(o);
    });
    if (keep) sel.value = keep;   // 切換語言時保留當前選擇
  }

  function uniq(rows, key) {
    var seen = {};
    rows.forEach(function (r) { if (r[key]) seen[r[key]] = true; });
    return Object.keys(seen).sort().map(function (v) { return { value: v, label: v }; });
  }

  function buildFilters() {
    if (state.config.page) { state.config.page.buildFilters(); return; }
    var items = state.data.items;

    var seen = {};
    items.forEach(function (r) { seen[r.eventName || '__permanent__'] = true; });
    fillSelect('f-event', Object.keys(seen).sort().map(function (k) {
      return { value: k, label: k === '__permanent__' ? t('eventPermanent') : k };
    }), t('allEvents'));

    fillSelect('f-status', [S_ACTIVE, S_UPCOMING, S_PERMANENT, S_UNSCHEDULED].map(function (s) {
      return { value: s, label: t('status' + cap(s)) };
    }), t('allStatus'));

    if (state.config.kind === 'shop') {
      fillSelect('f-currency', uniq(items, 'currency'), t('allCurrency'));
      fillSelect('f-shop', uniq(items, 'shopName'), t('allShops'));
      fillSelect('f-type', uniq(items, 'itemType'), t('allTypes'));
    }
  }

  function applyStaticText() {
    document.documentElement.lang =
      state.lang === 'en' ? 'en' : (state.lang === 'cn' ? 'zh-Hans' : 'zh-Hant');
    document.title = t(state.config.titleKey || (state.config.kind === 'iap' ? 'iapTitle' : 'shopTitle'))
      + ' · ' + t('site');
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n]'), function (n) {
      n.textContent = t(n.getAttribute('data-i18n'));
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n-ph]'), function (n) {
      n.placeholder = t(n.getAttribute('data-i18n-ph'));
    });
    var meta = state.data && state.data.meta;
    if (meta) $('#updated').textContent = t('updatedAt') + ': ' + formatAbsolute(meta.fetchedAt);
    updateThemeButton();
  }

  /* ---------- 深色模式 ---------- */
  // 實際配色全在 shop.css；這裡只負責按鈕與記住使用者的選擇。
  // 首次繪製前的套用由 <head> 裡的小段 inline script 處理（避免先閃白底），
  // 這裡不重複做。
  var THEME_KEY = 'sky_theme';
  var darkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function systemTheme() { return darkQuery && darkQuery.matches ? 'dark' : 'light'; }
  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') || systemTheme();
  }

  function updateThemeButton() {
    var btn = document.getElementById('theme-btn');
    if (!btn) return;
    var dark = currentTheme() === 'dark';
    var key = dark ? 'themeToLight' : 'themeToDark';
    var label = t(key);
    if (label === key) label = dark ? 'Light mode' : 'Dark mode';  // 語系檔還沒載入
    btn.textContent = dark ? '☀' : '☾';   // ☀ / ☾
    btn.setAttribute('aria-label', label);
    btn.title = label;
  }

  function setTheme(theme) {
    // 選到的剛好等於系統設定 → 清掉覆寫，回到「跟隨系統」。
    // 這樣不用另外做「自動」選項，切回系統那一側就等於重設。
    if (theme === systemTheme()) {
      document.documentElement.removeAttribute('data-theme');
      try { localStorage.removeItem(THEME_KEY); } catch (e) { /* 無痕模式 */ }
    } else {
      document.documentElement.setAttribute('data-theme', theme);
      try { localStorage.setItem(THEME_KEY, theme); } catch (e) { /* 無痕模式 */ }
    }
    updateThemeButton();
  }

  function initTheme() {
    var btn = document.getElementById('theme-btn');
    if (btn) {
      btn.addEventListener('click', function () {
        setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
      });
    }
    // 跟隨系統時，系統切換主題要同步更新按鈕圖示（配色本身 CSS 會自己換）
    if (darkQuery) {
      if (darkQuery.addEventListener) darkQuery.addEventListener('change', updateThemeButton);
      else if (darkQuery.addListener) darkQuery.addListener(updateThemeButton);
    }
    updateThemeButton();
  }

  /* ---------- 啟動 ---------- */

  function bind() {
    if (state.config.page) state.config.page.bind();
    ['f-event', 'f-status', 'f-currency', 'f-shop', 'f-type'].forEach(function (id) {
      var node = document.getElementById(id);
      if (!node) return;
      node.addEventListener('change', function () {
        state.filters[id.slice(2)] = node.value;
        render();
      });
    });
    var q = $('#f-q');
    if (q) q.addEventListener('input', function () { state.filters.q = q.value.trim(); render(); });
    var sort = $('#f-sort');
    if (sort) sort.addEventListener('change', function () { state.sort = sort.value; render(); });
    var free = $('#f-free');
    if (free) free.addEventListener('change', function () { state.hideFree = free.checked; render(); });
    Array.prototype.forEach.call(document.querySelectorAll('[data-view]'), function (btn) {
      btn.addEventListener('click', function () {
        state.view = btn.getAttribute('data-view');
        try { localStorage.setItem(VIEW_KEY, state.view); } catch (e) { /* 無痕模式 */ }
        markViewButtons();
        render();
      });
    });
    var box = $('#detail');
    if (box) box.addEventListener('click', function (e) {
      // 點到對話框外的背景就關閉（內容都包在 .detail-inner 裡）
      if (e.target === box) box.close();
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-lang]'), function (btn) {
      btn.addEventListener('click', function () { setLang(btn.getAttribute('data-lang')); });
    });
  }

  function markLangButtons() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-lang]'), function (btn) {
      btn.classList.toggle('active', btn.getAttribute('data-lang') === state.lang);
    });
  }

  function loadLang(lang) {
    return Promise.all([
      fetch('i18n/ui.' + lang + '.json').then(function (r) { return r.json(); }),
      fetch('i18n/items.' + lang + '.json').then(function (r) { return r.json(); })
        .catch(function () { return {}; })
    ]).then(function (res) {
      state.ui = res[0];
      state.names = { commerce: res[1].commerce || {}, items: res[1].items || {} };
    });
  }

  function setLang(lang) {
    state.lang = lang;
    try { localStorage.setItem('sky_lang', lang); } catch (e) { /* 無痕模式 */ }
    loadLang(lang).then(function () {
      markLangButtons();
      applyStaticText();
      buildFilters();
      renderBanner();
      render();
    });
  }

  function init(config) {
    state.config = config;
    // 主題鈕在資料載入前就要能用（載入失敗時也一樣）
    initTheme();
    try { state.lang = localStorage.getItem('sky_lang') || 'tw'; } catch (e) { state.lang = 'tw'; }
    try { if (localStorage.getItem(VIEW_KEY) === 'detail') state.view = 'detail'; } catch (e) { /* 無痕模式 */ }

    Promise.all([
      fetch(config.dataUrl + '?t=' + Date.now()).then(function (r) { return r.json(); }),
      fetch('data/events.json?t=' + Date.now()).then(function (r) { return r.json(); }),
      loadLang(state.lang),
      !config.page
        ? fetch('i18n/shops.json').then(function (r) { return r.json(); }).catch(function () { return {}; })
        : {}
    ]).then(function (res) {
      state.data = res[0];
      state.events = res[1];
      state.shops = res[3] || {};
      markViewButtons();
      $('#loading').hidden = true;
      $('#content').hidden = false;
      markLangButtons();
      applyStaticText();
      buildFilters();
      bind();
      renderBanner();
      render();
      if (config.kind === 'iap') loadLoyalty();
      // 每分鐘重畫一次：倒數走動、狀態也可能翻轉（活動剛好在使用者停留時開賣）。
      // 秒級更新只是視覺噪音。
      setInterval(function () {
        renderBanner();
        // 正在用鍵盤逛格子時不重畫，否則焦點會跳掉
        if (compactView() && $('#list').contains(document.activeElement)) return;
        render();
      }, 60000);
    }).catch(function (err) {
      console.error(err);
      $('#loading').textContent = state.ui.loadError || 'Failed to load data.';
    });
  }

  // core 給 assets/history.js 用：同一套語言、時間與狀態判斷，不要另外抄一份
  global.SkyShop = {
    init: init, setLang: setLang, setTheme: setTheme,
    core: {
      state: state, el: el, t: t, cap: cap, thumb: thumb,
      displayName: displayName, iapPrice: iapPrice, formatAbsolute: formatAbsolute, formatDuration: formatDuration,
      resolveStatus: resolveStatus, RESET_KIND: RESET_KIND
    }
  };
})(window);