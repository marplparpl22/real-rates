/* Реальный курс — интерфейс. Логика расчёта — engine.js (RateEngine). */
(function () {
  'use strict';
  var E = window.RateEngine;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  var LS = 'rr.state.v1', LS_DATA = 'rr.data.v1', LS_INSTALL = 'rr.install.v1';
  var FAV = ['RUB', 'USD', 'EUR', 'CAD', 'ILS'];
  var OPS = '+−×÷';

  var state = load(LS) || {};
  state.from = state.from || 'RUB';
  state.to = state.to || 'USD';
  state.active = state.active || 'give';
  state.expr = typeof state.expr === 'string' ? state.expr : '9500';
  if (typeof state.fee !== 'boolean') state.fee = true;

  var data = load(LS_DATA);
  var lastFetchOk = null, fetching = false;

  function load(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* приватный режим */ } }
  function persist() { save(LS, state); }

  // ---------------------------------------------------------------- форматирование
  var NB = ' '; // узкий неразрывный пробел между тысячами
  function group(intStr) { return intStr.replace(/\B(?=(\d{3})+(?!\d))/g, NB); }
  function fmtAmount(n) {
    if (n === null || n === undefined || !isFinite(n)) return '—';
    var dec = Math.abs(n) >= 10000 ? 0 : 2;
    var s = n.toFixed(dec).split('.');
    return group(s[0]) + (s[1] ? '.' + s[1] : '');
  }
  function fmtRate(x) {
    if (!isFinite(x)) return '—';
    var dec = x >= 1000 ? 2 : x >= 10 ? 2 : x >= 1 ? 4 : 6;
    var s = x.toFixed(dec).split('.');
    return group(s[0]) + (s[1] ? '.' + s[1] : '');
  }
  function fmtExpr(expr) {
    if (!expr) return '0';
    return expr.replace(/\d+(\.\d*)?/g, function (m) {
      var p = m.split('.');
      return group(p[0]) + (p.length > 1 ? '.' + p[1] : '');
    }).replace(/([+−×÷])/g, '<span class="ops">$1</span>');
  }
  function plainLen(s) { return s.replace(/<[^>]+>/g, '').length; }
  var MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  function fmtMsk(iso) {
    if (!iso) return null;
    var d = new Date(iso);
    if (isNaN(d)) return null;
    var m = new Date(d.getTime() + 3 * 3600e3); // МСК = UTC+3
    return m.getUTCDate() + ' ' + MONTHS[m.getUTCMonth()] + ', ' +
      String(m.getUTCHours()).padStart(2, '0') + ':' + String(m.getUTCMinutes()).padStart(2, '0') + ' МСК';
  }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  // ---------------------------------------------------------------- флаги и названия
  function flagEmoji(code) {
    var cc = code === 'EUR' ? 'EU' : code.slice(0, 2);
    if (!/^[A-Z]{2}$/.test(cc) || /^X/.test(code)) return null;
    return String.fromCodePoint(0x1F1E6 + cc.charCodeAt(0) - 65, 0x1F1E6 + cc.charCodeAt(1) - 65);
  }
  function setFlag(el, code) {
    var f = flagEmoji(code);
    el.textContent = f || code.slice(0, 1);
    el.classList.toggle('txt', !f);
  }
  var dn = null;
  try { dn = new Intl.DisplayNames(['ru'], { type: 'currency' }); } catch (e) { /* старый Safari */ }
  function curName(code) {
    var o = E.office(data);
    if (o && o.currencies && o.currencies[code]) return o.currencies[code].name.replace(/\s+за\s+\d+$/, '');
    if (code === 'RUB') return 'Российский рубль';
    try { var n = dn && dn.of(code); if (n && n !== code) return n.charAt(0).toUpperCase() + n.slice(1); } catch (e) { }
    return code;
  }

  // ---------------------------------------------------------------- калькулятор
  function evalExpr(s) {
    if (!s) return 0;
    var toks = s.match(/\d*\.?\d+%?|\d+\.%?|[+−×÷]/g) || [];
    var nums = [], ops = [], expectNum = true;
    toks.forEach(function (t) {
      if (OPS.indexOf(t) >= 0) { if (!expectNum) { ops.push(t); expectNum = true; } }
      else if (expectNum) {
        var pct = t.slice(-1) === '%';
        nums.push({ v: parseFloat(pct ? t.slice(0, -1) : t) || 0, pct: pct });
        expectNum = false;
      }
    });
    ops.length = Math.max(0, nums.length - 1);
    if (!nums.length) return 0;
    // 1) умножение/деление; 2) сложение/вычитание (процент от накопленной суммы)
    var terms = [{ v: nums[0].pct ? nums[0].v / 100 : nums[0].v, pct: false, sign: 1 }];
    for (var i = 0; i < ops.length; i++) {
      var n = nums[i + 1], op = ops[i], last = terms[terms.length - 1];
      if (op === '×' || op === '÷') {
        var v = n.pct ? n.v / 100 : n.v;
        last.v = op === '×' ? last.v * v : (v === 0 ? NaN : last.v / v);
      } else {
        terms.push({ v: n.v, pct: n.pct, sign: op === '+' ? 1 : -1 });
      }
    }
    var sum = 0;
    terms.forEach(function (t, idx) {
      var v = t.pct && idx > 0 ? sum * t.v / 100 : t.v;
      sum += t.sign * v;
    });
    return sum;
  }

  function lastToken(expr) { var m = expr.match(/[\d.]*%?$/); return m ? m[0] : ''; }

  function press(k) {
    var e = state.expr;
    var lastCh = e.slice(-1);
    if (/^\d$/.test(k)) {
      var tok = lastToken(e);
      if (tok.slice(-1) === '%') return;
      if (tok === '0') e = e.slice(0, -1);
      if (tok.replace('.', '').length >= 12) return;
      e += k;
    } else if (k === '.') {
      var t2 = lastToken(e);
      if (t2.indexOf('.') >= 0 || t2.slice(-1) === '%') return;
      e += t2 === '' ? '0.' : '.';
    } else if (OPS.indexOf(k) >= 0) {
      if (e === '') e = '0';
      if (OPS.indexOf(lastCh) >= 0) e = e.slice(0, -1);
      else if (lastCh === '.') e = e.slice(0, -1);
      e += k;
    } else if (k === '%') {
      if (!/\d/.test(lastCh)) return;
      e += '%';
    } else if (k === '=') {
      var v = evalExpr(e);
      e = isFinite(v) ? String(Math.round(v * 100) / 100) : '';
    } else if (k === 'C') {
      e = '';
    } else if (k === 'back') {
      e = e.slice(0, -1);
    } else if (k === 'swap') {
      var f = state.from; state.from = state.to; state.to = f;
      state.active = state.active === 'give' ? 'get' : 'give';
    }
    state.expr = e;
    persist();
    render();
  }

  // ---------------------------------------------------------------- расчёт и отрисовка
  function compute() {
    var input = evalExpr(state.expr);
    var opts = { fee: state.fee ? (E.office(data) && E.office(data).fee_rub) || 0 : 0 };
    if (!data) return { res: null, give: input, get: null };
    if (state.active === 'give') {
      var r = E.convert(data, input, state.from, state.to, opts);
      return { res: r, give: input, get: r.kind === 'none' ? null : r.out };
    }
    var ri = E.convertInverse(data, input, state.from, state.to, opts);
    return { res: ri, give: ri.kind === 'none' ? null : ri.give, get: input };
  }

  function sizeClass(el, len) {
    el.classList.remove('s1', 's2', 's3');
    if (len > 15) el.classList.add('s3'); else if (len > 12) el.classList.add('s2'); else if (len > 9) el.classList.add('s1');
  }

  function render() {
    var c = compute();
    var rows = { give: $('#row-give'), get: $('#row-get') };
    var codes = { give: state.from, get: state.to };
    ['give', 'get'].forEach(function (side) {
      var row = rows[side];
      row.classList.toggle('active', state.active === side);
      setFlag($('.flag', row), codes[side]);
      $('.code', row).textContent = codes[side];
      var amt = $('.amt', row);
      var html = state.active === side ? fmtExpr(state.expr) : fmtAmount(c[side]);
      amt.innerHTML = html;
      sizeClass(amt, plainLen(html));
    });
    renderInfo(c.res);
    renderStatus();
  }

  function sideWord(leg) {
    return (leg.side === 'buy' ? 'покупка ' : 'продажа ') + leg.code + ' ' + fmtRate(leg.rate) +
      (leg.per > 1 ? ' за ' + leg.per : '') + (leg.tier.from > 1 ? ' (от ' + group(String(leg.tier.from)) + ')' : '');
  }

  function renderInfo(res) {
    var rate = $('#rate-line'), det = $('#detail-line'), ref = $('#ref-line');
    rate.textContent = ''; det.innerHTML = ''; ref.innerHTML = '';
    if (!data) { rate.textContent = 'Загружаю курсы…'; return; }
    if (!res || res.kind === 'same') { rate.textContent = 'Выберите разные валюты'; return; }
    var o = E.office(data);
    if (res.kind === 'none') {
      rate.textContent = 'Нет курса для пары ' + state.from + ' → ' + state.to;
      det.textContent = 'Этой валюты нет ни в обменнике, ни в справочных курсах.';
      return;
    }
    // курс по фактически выбранным ступеням (для нулевой суммы — базовая ступень)
    var u = E.unitRate(res) || E.unitRate(E.convert(data, 1, state.from, state.to));
    if (u) rate.textContent = u >= 1 ? '1 ' + state.from + ' = ' + fmtRate(u) + ' ' + state.to
                                     : '1 ' + state.to + ' = ' + fmtRate(1 / u) + ' ' + state.from;
    if (res.kind === 'office') {
      det.innerHTML = '<span class="chip">обменник</span>' + esc(res.legs.map(sideWord).join(' → ')) +
        (res.fee ? ' · комиссия ' + res.fee + ' ₽ учтена' : '');
      if (res.ref && res.amount > 0) {
        var ru = res.ref / res.amount;
        var refTxt = ru >= 1 ? '1 ' + state.from + ' = ' + fmtRate(ru) + ' ' + state.to
                             : '1 ' + state.to + ' = ' + fmtRate(1 / ru) + ' ' + state.from;
        var srcs = refLabel([E.refSource(data, state.from), E.refSource(data, state.to)]);
        ref.innerHTML = 'По курсу ' + esc(srcs) + ': <b>' + fmtAmount(res.ref) + ' ' + state.to + '</b> (' + esc(refTxt) + ')' +
          (res.lossPct !== null ? ' · <span class="loss">потеря ' + res.lossPct.toFixed(1) + '%</span>' : '');
      }
    } else {
      var missing = [state.from, state.to].filter(function (x) { return !E.inOffice(data, x); });
      det.innerHTML = '<span class="chip warn">справочно</span>' +
        esc(refLabel(res.refSources || []) + ' — ' + missing.join(', ') + ' нет в обменнике');
      ref.textContent = 'Реальный курс в обменнике будет хуже на величину его наценки.';
    }
  }
  // при участии рубля опорный курс — ЦБ РФ; иначе источники валют (ЕЦБ/ЦБ РФ)
  function refLabel(srcs) {
    if (state.from === 'RUB' || state.to === 'RUB') return 'ЦБ РФ';
    return uniq(srcs).join('/') || 'ЦБ';
  }
  function uniq(a) { return a.filter(function (x, i) { return x && a.indexOf(x) === i; }); }

  function renderStatus() {
    var st = $('#status');
    var o = E.office(data);
    if (!o) { st.innerHTML = fetching ? 'Загрузка…' : '<span class="bad">Нет данных</span>'; return; }
    var when = fmtMsk(o.updated_at) || o.updated_label || '';
    var age = o.updated_at ? (Date.now() - new Date(o.updated_at).getTime()) / 3600e3 : 0;
    var cls = age > 48 ? 'warn' : 'ok';
    var line2 = fetching ? 'обновляю…' : lastFetchOk === false ? '<span class="warn">нет сети — сохранённые курсы</span>' :
      (age > 48 ? '<span class="warn">курс давно не менялся</span>' : '');
    st.innerHTML = '<span class="' + cls + '">' + esc(o.name.replace('Центр обмена СКВ ', '')) + ', ' + esc(o.city === 'Санкт-Петербург' ? 'СПб' : o.city) + '</span> · ' + esc(when) +
      (line2 ? '<br>' + line2 : '');
  }

  // ---------------------------------------------------------------- данные
  function fetchRates(manual) {
    if (fetching) return;
    fetching = true; renderStatus();
    fetch('rates.json?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) {
        if (!d || !d.offices || !d.offices.length) throw new Error('пустые данные');
        var prev = data && E.office(data) && E.office(data).updated_at;
        data = d; save(LS_DATA, d); lastFetchOk = true;
        if (manual) toast(prev === E.office(d).updated_at ? 'Курсы актуальны' : 'Курсы обновлены');
      })
      .catch(function () { lastFetchOk = false; if (manual) toast('Не удалось обновить — показаны сохранённые курсы'); })
      .then(function () { fetching = false; render(); });
  }

  // ---------------------------------------------------------------- выбор валюты
  var pickTarget = null;
  function allCodes() {
    var o = E.office(data), set = {};
    var office = o ? [o.base].concat(Object.keys(o.currencies)) : ['RUB'];
    var ref = data && data.reference ? Object.keys(data.reference.per_usd) : [];
    office.forEach(function (c) { set[c] = 'office'; });
    ref.forEach(function (c) { if (!set[c]) set[c] = 'ref'; });
    FAV.forEach(function (c) { if (!set[c]) set[c] = 'ref'; });
    return set;
  }
  function openPicker(which) {
    pickTarget = which;
    $('#picker-q').value = '';
    renderPicker('');
    show('#picker');
  }
  function renderPicker(q) {
    var set = allCodes(), cur = state[pickTarget];
    var ql = q.trim().toLowerCase();
    var match = function (c) { return !ql || c.toLowerCase().indexOf(ql) >= 0 || curName(c).toLowerCase().indexOf(ql) >= 0; };
    var byName = function (a, b) { return curName(a).localeCompare(curName(b), 'ru'); };
    var fav = FAV.filter(function (c) { return set[c] && match(c); });
    var off = Object.keys(set).filter(function (c) { return set[c] === 'office' && FAV.indexOf(c) < 0 && match(c); }).sort(byName);
    var ref = Object.keys(set).filter(function (c) { return set[c] === 'ref' && FAV.indexOf(c) < 0 && match(c); }).sort(byName);
    var li = function (c) {
      var f = flagEmoji(c);
      return '<li class="c' + (c === cur ? ' sel' : '') + '" data-code="' + c + '"><span class="flag' + (f ? '' : ' txt') + '">' + (f || c[0]) +
        '</span><span class="nm">' + esc(curName(c)) + '<small>' + (set[c] === 'office' ? 'курс обменника' : 'справочный курс ЦБ/ЕЦБ') +
        '</small></span><span class="cd">' + c + '</span></li>';
    };
    var html = '';
    if (fav.length) html += '<li class="sec">Избранные</li>' + fav.map(li).join('');
    if (off.length) html += '<li class="sec">Есть в обменнике</li>' + off.map(li).join('');
    if (ref.length) html += '<li class="sec">Только справочный курс</li>' + ref.map(li).join('');
    if (!html) html = '<li class="sec">Ничего не найдено</li>';
    $('#picker-list').innerHTML = html;
  }

  // ---------------------------------------------------------------- таблица курсов
  function renderRates() {
    var o = E.office(data), b = $('#rates-body');
    if (!o) { b.innerHTML = '<div class="src">Нет данных</div>'; return; }
    var html = '<div class="src"><b>' + esc(o.name) + '</b>, ' + esc(o.city) + '<br>Курс от ' + esc(fmtMsk(o.updated_at) || o.updated_label || '—') +
      ' · рублей за единицу валюты. Покупка — обменник покупает у вас, продажа — продаёт вам.</div>';
    if (o.notes && o.notes.length) html += '<div class="notes">' + o.notes.map(function (n) { return '<p>' + esc(n) + '</p>'; }).join('') + '</div>';
    var block = function (code, c) {
      var f = flagEmoji(code.replace('*', ''));
      return '<div class="rt"><div class="h"><span class="flag">' + (f || '') + '</span><b>' + esc(code) + '</b><span>' + esc(c.name) + '</span></div>' +
        '<table><tr><th></th><th>Покупка</th><th>Продажа</th></tr>' +
        c.tiers.map(function (t) {
          return '<tr><td>от ' + group(String(t.from)) + '</td><td>' + t.buy.toFixed(2) + '</td><td>' + t.sell.toFixed(2) + '</td></tr>';
        }).join('') + '</table></div>';
    };
    var order = ['USD', 'EUR', 'CNY', 'GBP', 'CAD'];
    var codes = Object.keys(o.currencies).sort(function (a, b) {
      var ia = order.indexOf(a), ib = order.indexOf(b);
      if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      return curName(a).localeCompare(curName(b), 'ru');
    });
    html += codes.map(function (c) { return block(c, o.currencies[c]); }).join('');
    Object.keys(o.special || {}).forEach(function (c) { html += block(c, o.special[c]); });
    b.innerHTML = html;
  }

  // ---------------------------------------------------------------- экраны, меню, тосты
  function show(sel) { $(sel).hidden = false; }
  function hide(sel) { $(sel).hidden = true; }
  var toastT = null;
  function toast(msg) {
    var t = $('#toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastT); toastT = setTimeout(function () { t.hidden = true; }, 2200);
  }

  function bind() {
    $('#pad').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-k]'); if (b) press(b.dataset.k);
    });
    $$('.row').forEach(function (row) {
      row.addEventListener('click', function (ev) {
        if (ev.target.closest('.cur')) return;
        var side = row.dataset.side;
        if (state.active === side) return;
        // поле, по которому нажали, становится вводом; переносим туда текущее значение
        var c = compute();
        var v = c[side];
        state.active = side;
        state.expr = v === null || !isFinite(v) || v === 0 ? '' : String(Math.round(v * 100) / 100);
        persist(); render();
      });
    });
    $$('.cur').forEach(function (b) { b.addEventListener('click', function () { openPicker(b.dataset.pick); }); });
    $('#picker-q').addEventListener('input', function (e) { renderPicker(e.target.value); });
    $('#picker-list').addEventListener('click', function (ev) {
      var li = ev.target.closest('li[data-code]'); if (!li) return;
      var code = li.dataset.code, other = pickTarget === 'from' ? 'to' : 'from';
      if (state[other] === code) state[other] = state[pickTarget]; // выбрали ту же — меняем местами
      state[pickTarget] = code;
      persist(); hide('#picker'); render();
    });
    $$('[data-close]').forEach(function (b) {
      b.addEventListener('click', function () { var s = b.closest('.screen, .sheet-bg, .install'); if (s) s.hidden = true; if (s && s.id === 'install') save(LS_INSTALL, 1); });
    });
    $('#menu').addEventListener('click', function (ev) { if (ev.target.id === 'menu') hide('#menu'); });
    $('#btn-menu').addEventListener('click', function () {
      var o = E.office(data);
      $('#m-fee').checked = state.fee;
      $('#m-fee-label').textContent = 'Учитывать комиссию ' + ((o && o.fee_rub) || 0) + ' ₽ за операцию';
      $('#m-site').href = (o && o.url) || '#';
      show('#menu');
    });
    $('#m-fee').addEventListener('change', function (e) { state.fee = e.target.checked; persist(); render(); });
    $('#m-rates').addEventListener('click', function () { hide('#menu'); renderRates(); show('#rates'); });
    $('#m-about').addEventListener('click', function () { hide('#menu'); show('#about'); });
    $('#m-refresh').addEventListener('click', function () { hide('#menu'); fetchRates(true); });
    $('#btn-refresh').addEventListener('click', function () { fetchRates(true); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) fetchRates(false); });
  }

  function maybeInstallHint() {
    var ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
    var standalone = window.navigator.standalone || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);
    if (ios && !standalone && !load(LS_INSTALL)) show('#install');
  }

  bind();
  render();
  fetchRates(false);
  maybeInstallHint();
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(function () { });
  }
})();
