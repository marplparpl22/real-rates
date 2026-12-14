/* Реальный курс — интерфейс. Логика расчёта — engine.js (RateEngine). */
(function () {
  'use strict';
  var E = window.RateEngine;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  var LS = 'rr.state.v1', LS_DATA = 'rr.data.v1', LS_INSTALL = 'rr.install.v1';
  var FAV = ['RUB', 'USD', 'EUR', 'CAD', 'ILS'];
  var OPS = '+−×÷';
  var MODES = { market: 'Рынок', office: 'Обменник', card: 'Карта', atm: 'Банкомат' };

  // ---------------------------------------------------------------- состояние
  var state = load(LS) || {};
  state.from = state.from || 'RUB';
  state.to = state.to || 'USD';
  state.active = state.active || 'give';
  state.expr = typeof state.expr === 'string' ? state.expr : '9500';
  if (state.mode === 'cb') state.mode = 'market';
  state.mode = MODES[state.mode] ? state.mode : 'market';
  state.officePick = state.officePick || {};
  if (typeof state.officeFee !== 'boolean') state.officeFee = typeof state.fee === 'boolean' ? state.fee : true;
  delete state.fee;
  state.card = state.card || {};
  if (!(state.card.fxPct >= 0)) state.card.fxPct = 2.5;
  if (!(state.card.atmBankFee >= 0)) state.card.atmBankFee = 0;
  if (!(state.card.atmOwnerFee >= 0)) state.card.atmOwnerFee = 0;
  state.card.credit = !!state.card.credit;
  state.manual = state.manual || {};

  var data = load(LS_DATA);
  var lastFetchOk = null, fetching = false;

  function load(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* приватный режим */ } }
  function persist() { save(LS, state); }
  function cfg() {
    return { officeFee: state.officeFee, officePick: state.officePick, fxPct: state.card.fxPct, atmBankFee: state.card.atmBankFee,
      atmOwnerFee: state.card.atmOwnerFee, manual: state.manual };
  }

  // ---------------------------------------------------------------- форматирование
  var NB = ' ';
  function group(intStr) { return intStr.replace(/\B(?=(\d{3})+(?!\d))/g, NB); }
  function fmtAmount(n) {
    if (n === null || n === undefined || !isFinite(n)) return '—';
    var dec = Math.abs(n) >= 10000 ? 0 : 2;
    var s = n.toFixed(dec).split('.');
    return group(s[0]) + (s[1] ? '.' + s[1] : '');
  }
  function fmtRate(x) {
    if (!isFinite(x)) return '—';
    if (x < 1) return String(+x.toPrecision(4));        // 0.4715, 0.0000623
    var dec = x >= 10 ? 2 : 4;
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
    var d = new Date(iso); if (isNaN(d)) return null;
    var m = new Date(d.getTime() + 3 * 3600e3);
    return m.getUTCDate() + ' ' + MONTHS[m.getUTCMonth()] + ', ' +
      String(m.getUTCHours()).padStart(2, '0') + ':' + String(m.getUTCMinutes()).padStart(2, '0') + ' МСК';
  }
  // время в часовом поясе самого обменника (берётся из смещения в ISO-строке)
  function fmtLocalTime(iso, city) {
    var m = String(iso || '').match(/([+-])(\d{2}):(\d{2})$/);
    if (!m) return fmtMsk(iso);
    var off = (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +m[3]);
    if (off === 180) return fmtMsk(iso);
    var d = new Date(new Date(iso).getTime() + off * 60e3);
    return d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()] + ', ' + String(d.getUTCHours()).padStart(2, '0') + ':' +
      String(d.getUTCMinutes()).padStart(2, '0') + (city ? ' (' + city + ')' : '');
  }
  function fmtDay(iso) {
    if (!iso) return null;
    var m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? (+m[3]) + ' ' + MONTHS[+m[2] - 1] : null;
  }
  function pairRate(u) {   // «1 A = x B», где x ≥ 1
    if (!u) return '';
    return u >= 1 ? '1 ' + state.from + ' = ' + fmtRate(u) + ' ' + state.to
                  : '1 ' + state.to + ' = ' + fmtRate(1 / u) + ' ' + state.from;
  }
  function officeShort(o) { return o.short || (o.id === 'ligovka' ? 'Лиговка' : o.name); }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function num(v) { var n = parseFloat(String(v).replace(',', '.')); return isFinite(n) && n >= 0 ? n : 0; }

  // ---------------------------------------------------------------- флаги и названия
  var FLAG_CC = { EUR: 'EU', ANG: 'CW', XCG: 'CW' };
  function flagEmoji(code) {
    var cc = FLAG_CC[code] || (code[0] === 'X' ? null : code.slice(0, 2));
    if (!cc || !/^[A-Z]{2}$/.test(cc)) return null;
    return String.fromCodePoint(0x1F1E6 + cc.charCodeAt(0) - 65, 0x1F1E6 + cc.charCodeAt(1) - 65);
  }
  function flagHtml(code, cls) {
    var f = flagEmoji(code);
    return '<span class="flag' + (f ? '' : ' txt') + (cls ? ' ' + cls : '') + '">' + (f || code.slice(0, 1)) + '</span>';
  }
  function setFlag(el, code) { var f = flagEmoji(code); el.textContent = f || code.slice(0, 1); el.classList.toggle('txt', !f); }
  var dn = null;
  try { dn = new Intl.DisplayNames(['ru'], { type: 'currency' }); } catch (e) { /* старый Safari */ }
  function curName(code) {
    if (code === 'RUB') return 'Российский рубль';
    try { var n = dn && dn.of(code); if (n && n !== code) return n.charAt(0).toUpperCase() + n.slice(1); } catch (e) { }
    var o = E.office(data);
    if (o && o.currencies && o.currencies[code]) return o.currencies[code].name.replace(/\s+за\s+\d+$/, '');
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
    var terms = [{ v: nums[0].pct ? nums[0].v / 100 : nums[0].v, pct: false, sign: 1 }];
    for (var i = 0; i < ops.length; i++) {
      var n = nums[i + 1], op = ops[i], last = terms[terms.length - 1];
      if (op === '×' || op === '÷') {
        var v = n.pct ? n.v / 100 : n.v;
        last.v = op === '×' ? last.v * v : (v === 0 ? NaN : last.v / v);
      } else terms.push({ v: n.v, pct: n.pct, sign: op === '+' ? 1 : -1 });
    }
    var sum = 0;
    terms.forEach(function (t, idx) { sum += t.sign * (t.pct && idx > 0 ? sum * t.v / 100 : t.v); });
    return sum;
  }
  function lastToken(expr) { var m = expr.match(/[\d.]*%?$/); return m ? m[0] : ''; }

  function press(k) {
    var e = state.expr, lastCh = e.slice(-1);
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
      if (OPS.indexOf(lastCh) >= 0 || lastCh === '.') e = e.slice(0, -1);
      e += k;
    } else if (k === '%') {
      if (!/\d/.test(lastCh)) return;
      e += '%';
    } else if (k === '=') {
      var v = evalExpr(e); e = isFinite(v) ? String(Math.round(v * 100) / 100) : '';
    } else if (k === 'C') e = '';
    else if (k === 'back') e = e.slice(0, -1);
    else if (k === 'swap') {
      var f = state.from; state.from = state.to; state.to = f;
      state.active = state.active === 'give' ? 'get' : 'give';
    }
    state.expr = e; persist(); render();
  }

  // ---------------------------------------------------------------- расчёт и отрисовка
  function compute() {
    var input = evalExpr(state.expr);
    if (!data) return { res: null, give: input, get: null };
    if (state.active === 'give') {
      var r = E.compute(data, input, state.from, state.to, state.mode, cfg());
      return { res: r, give: input, get: r.kind === 'none' ? null : r.out };
    }
    var ri = E.computeInverse(data, input, state.from, state.to, state.mode, cfg());
    return { res: ri, give: ri.kind === 'none' ? null : ri.give, get: input };
  }
  // Подгонка шрифта под ширину строки на конкретном телефоне: уменьшаем, пока число не влезет целиком.
  // Если не влезает даже на минимальном размере — разрешаем перенос, чтобы были видны все цифры.
  var AMT_MIN = 20;
  function fitAmount(el) {
    el.style.fontSize = '';
    el.classList.remove('wrap');
    var size = parseFloat(getComputedStyle(el).fontSize);
    while (el.scrollWidth > el.clientWidth + 1 && size > AMT_MIN) {
      size = Math.max(AMT_MIN, size - 2);
      el.style.fontSize = size + 'px';
    }
    if (el.scrollWidth > el.clientWidth + 1) el.classList.add('wrap');
  }

  function render() {
    var c = compute();
    var rows = { give: $('#row-give'), get: $('#row-get') }, codes = { give: state.from, get: state.to };
    ['give', 'get'].forEach(function (side) {
      var row = rows[side];
      row.classList.toggle('active', state.active === side);
      setFlag($('.flag', row), codes[side]);
      $('.code', row).textContent = codes[side];
      var amt = $('.amt', row);
      var html = state.active === side ? fmtExpr(state.expr) : fmtAmount(c[side]);
      amt.innerHTML = html; fitAmount(amt);
      amt.classList.toggle('dim', !!(c.res && c.res.kind === 'fallback' && state.active !== side));
    });
    $$('.modes button').forEach(function (b) { b.classList.toggle('on', b.dataset.mode === state.mode); });
    $('.lbl', rows.give).textContent = state.mode === 'card' ? 'Спишут с карты' : state.mode === 'atm' ? 'Спишут с карты' : 'Отдаю';
    $('.lbl', rows.get).textContent = state.mode === 'card' ? 'Покупка на сумму' : state.mode === 'atm' ? 'Сниму наличными' : 'Получаю';
    renderInfo(c.res);
    renderStatus(c.res);
  }

  function marketNote() {
    var n = data && data.reference && data.reference.n_sources;
    var k = n ? Math.min(n[state.from] || 0, n[state.to] || 0) : 0;
    return 'межбанковский курс' + (k > 1 ? ' · сверено по ' + k + ' источникам' : '');
  }
  function lossHtml(res) {
    if (!(res.ref > 0) || res.lossPct === null || !(res.amount > 0)) return '';
    var gain = res.lossPct < 0;
    return 'По рыночному курсу: <b>' + fmtAmount(res.ref) + ' ' + state.to + '</b> · <span class="' + (gain ? 'gain' : 'loss') + '">' +
      (gain ? 'выгода ' : 'потеря ') + Math.abs(res.lossPct).toFixed(1) + '%</span>';
  }
  // Обменник с комиссией за операцию: отдельно «курс против рынка» и «сколько съела комиссия».
  // Иначе на маленьких суммах (1 $) кажется, что курс плохой, хотя виновата фиксированная комиссия.
  function officeFeeHtml(res, cur) {
    if (!(res.amount > 0)) return '';
    var c = cfg(); c.officeFee = false;
    var nf = E.compute(data, res.amount, state.from, state.to, 'office', c);
    var feePct = nf.out > 0 ? (nf.out - res.out) / nf.out * 100 : 0;
    var parts = [];
    if (res.ref > 0 && nf.lossPct !== null) {
      var gain = nf.lossPct < 0;
      parts.push('курс к рынку: <span class="' + (gain ? 'gain' : 'loss') + '">' + (gain ? 'выгода ' : 'потеря ') +
        Math.abs(nf.lossPct).toFixed(1) + '%</span>');
    }
    parts.push('комиссия ' + res.fee + ' ' + esc(cur) + ' = <span class="loss">' + feePct.toFixed(1) + '% суммы</span>');
    var html = 'Без комиссии: <b>' + fmtAmount(nf.out) + ' ' + esc(state.to) + '</b> · ' + parts.join(' · ');
    if (feePct >= 5) html += '<div class="tip">На маленькой сумме фиксированная комиссия заметна. Отключить её в расчёте: ⋯ → «Лиговка: учитывать комиссию».</div>';
    return html;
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
    if (res.kind === 'none') {
      rate.textContent = 'Нет курса для ' + state.from + ' → ' + state.to;
      det.textContent = E.hasRef(data, 'USD') ? 'Для этой валюты нет рыночного курса.' : 'Курсы ещё не загружены — нажмите ↻.';
      if (state.mode === 'office') det.innerHTML += ' <button class="link" data-act="manual">Ввести курс с табло</button>';
      return;
    }
    rate.textContent = pairRate(E.unitRate(data, res, cfg()));
    var c = state.card;
    switch (res.kind) {
      case 'market':
        det.innerHTML = '<span class="chip blue">рыночный</span>' + esc(marketNote());
        break;
      case 'office':
        var cur = res.office.base === 'RUB' ? '₽' : res.office.base;
        det.innerHTML = '<span class="chip">' + esc(officeShort(res.office)) + '</span>' + esc(res.legs.map(sideWord).join(' → ')) +
          (res.fee ? ' · минус комиссия ' + res.fee + ' ' + esc(cur) + ' за операцию' : '') +
          (res.alternatives && res.alternatives.length ? '<div class="tip">Сравнить: ' + res.alternatives.map(function (a) {
            return '<button class="link" data-act="office" data-id="' + esc(a.office.id) + '">' + esc(officeShort(a.office)) + ' — ' +
              fmtAmount(a.out) + ' ' + esc(state.to) + '</button>';
          }).join(' · ') + '</div>' : '');
        ref.innerHTML = res.fee ? officeFeeHtml(res, cur) : lossHtml(res);
        break;
      case 'manual':
        det.innerHTML = '<span class="chip">с табло</span>введён ' + esc(fmtDay(res.manual.date) || '') +
          ' · <button class="link" data-act="manual">изменить</button>';
        ref.innerHTML = lossHtml(res);
        break;
      case 'fallback':
        det.innerHTML = '<span class="chip warn">нет курса обменника</span>показан рыночный · ' +
          '<button class="link" data-act="manual">ввести курс с табло</button>';
        ref.textContent = 'В обменнике будет хуже на его наценку (обычно 1–5%).';
        break;
      case 'card':
        det.innerHTML = '<span class="chip">карта</span>рыночный + ' + fmtPct(c.fxPct) + ' комиссия банка · ' +
          '<button class="link" data-act="card">комиссии</button>';
        ref.innerHTML = lossHtml(res) + '<div class="tip">На терминале выбирайте оплату в местной валюте, не в своей.</div>';
        break;
      case 'atm':
        var fees = [fmtPct(c.fxPct)];
        if (c.atmBankFee) fees.push('банк ' + fmtAmount(c.atmBankFee) + ' ' + state.from);
        if (c.atmOwnerFee) fees.push('банкомат ' + fmtAmount(c.atmOwnerFee) + ' ' + state.to);
        det.innerHTML = '<span class="chip">банкомат</span>' + esc(fees.join(' · ')) +
          ' · <button class="link" data-act="card">комиссии</button>';
        ref.innerHTML = lossHtml(res) + (c.credit
          ? '<div class="tip bad">Кредитка: снятие наличных = cash advance — проценты с первого дня.</div>'
          : '<div class="tip">Если банкомат предлагает «конвертацию» в вашу валюту — откажитесь.</div>');
        break;
    }
  }
  function fmtPct(p) { return String(Math.round(p * 100) / 100).replace('.', ',') + '%'; }

  function renderStatus(res) {
    var st = $('#status');
    if (!data) { st.innerHTML = fetching ? 'Загрузка…' : '<span class="bad">Нет данных</span>'; return; }
    var tail = fetching ? '<br>обновляю…' : lastFetchOk === false ? '<br><span class="warn">нет сети — сохранённые курсы</span>' : '';
    if (res && res.kind === 'office') {
      var o = res.office;
      var age = o.updated_at ? (Date.now() - new Date(o.updated_at).getTime()) / 3600e3 : 0;
      var when = /T/.test(o.updated_at || '') ? fmtLocalTime(o.updated_at, o.city) : fmtDay(o.updated_at);
      st.innerHTML = '<span class="' + (age > 72 ? 'warn' : 'ok') + '">' + esc(o.id === 'ca-vbce' ? 'VBCE' : o.name.replace('Центр обмена СКВ ', '')) +
        (o.id === 'ligovka' ? ', СПб' : '') + '</span> · ' + esc(when || o.updated_label || '') + tail;
      return;
    }
    if (res && res.kind === 'manual') {
      st.innerHTML = '<span class="ok">Курс с табло</span> · введён ' + esc(fmtDay(res.manual.date) || '') + tail;
      return;
    }
    var ref = data.reference;
    if (!ref) { st.innerHTML = '<span class="warn">рыночные курсы не загружены</span>' + tail; return; }
    var days = Object.keys(ref.dates || {}).map(function (k) { return ref.dates[k]; }).filter(Boolean).sort();
    st.innerHTML = '<span class="ok">Рыночные курсы</span> · ' + esc(fmtDay(days[days.length - 1]) || '') + tail;
  }

  // ---------------------------------------------------------------- данные
  function fetchRates(manual) {
    if (fetching) return;
    fetching = true; render();
    fetch('rates.json?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) {
        if (!d || !d.offices) throw new Error('пустые данные');
        var prev = data && data.generated_at;
        data = d; save(LS_DATA, d); lastFetchOk = true;
        if (manual) toast(prev === d.generated_at ? 'Курсы актуальны' : 'Курсы обновлены');
      })
      .catch(function () { lastFetchOk = false; if (manual) toast('Не удалось обновить — показаны сохранённые курсы'); })
      .then(function () { fetching = false; render(); });
  }

  // ---------------------------------------------------------------- выбор валюты
  var pickTarget = null;
  function allCodes() {
    var set = {};
    if (data && data.reference) Object.keys(data.reference.per_usd).forEach(function (c) { set[c] = 1; });
    E.offices(data).forEach(function (x) { set[x.base] = 1; Object.keys(x.currencies).forEach(function (c) { set[c] = 1; }); });
    FAV.forEach(function (c) { set[c] = 1; });
    return Object.keys(set);
  }
  function openPicker(which) { pickTarget = which; $('#picker-q').value = ''; renderPicker(''); show('#picker'); $('#picker-list').scrollTop = 0; }
  function renderPicker(q) {
    var codes = allCodes(), cur = state[pickTarget], ql = q.trim().toLowerCase();
    var match = function (c) { return !ql || c.toLowerCase().indexOf(ql) >= 0 || curName(c).toLowerCase().indexOf(ql) >= 0; };
    var byName = function (a, b) { return curName(a).localeCompare(curName(b), 'ru'); };
    var fav = FAV.filter(match);
    var rest = codes.filter(function (c) { return FAV.indexOf(c) < 0 && match(c); }).sort(byName);
    var li = function (c) {
      var tags = [], where = E.offices(data).filter(function (o) { return o.base === c || (o.currencies && o.currencies[c]); })
        .map(officeShort);
      if (where.length) tags.push('обменник: ' + where.join(', '));
      if (!E.hasRef(data, c)) tags.push('нет рыночного курса');
      return '<li class="c' + (c === cur ? ' sel' : '') + '" data-code="' + c + '">' + flagHtml(c) +
        '<span class="nm">' + esc(curName(c)) + (tags.length ? '<small>' + tags.join(' · ') + '</small>' : '') +
        '</span><span class="cd">' + c + '</span></li>';
    };
    var html = '';
    if (fav.length) html += '<li class="sec">Избранные</li>' + fav.map(li).join('');
    if (rest.length) html += '<li class="sec">Все валюты · ' + rest.length + '</li>' + rest.map(li).join('');
    if (!html) html = '<li class="sec">Ничего не найдено</li>';
    $('#picker-list').innerHTML = html;
  }

  // ---------------------------------------------------------------- курс с табло
  var manualOrient = 'fwd';  // fwd: «1 FROM = x TO», inv: «1 TO = x FROM»
  function openManual() {
    var key = state.from + '>' + state.to, m = state.manual[key];
    var one = E.refOut(data, 1, state.from, state.to);
    var u = m ? m.r : one;
    manualOrient = !u || u >= 1 ? 'fwd' : 'inv';
    var a = manualOrient === 'fwd' ? state.from : state.to, b = manualOrient === 'fwd' ? state.to : state.from;
    $('#mn-pair').innerHTML = 'Вы <b>отдаёте ' + state.from + '</b> и <b>получаете ' + state.to + '</b>.';
    $('#mn-a').textContent = '1 ' + a + ' =';
    $('#mn-b').textContent = b;
    $('#mn-val').value = m ? String(+(manualOrient === 'fwd' ? m.r : 1 / m.r).toFixed(6)) : '';
    $('#mn-ref').textContent = one ? 'Рыночный курс: 1 ' + a + ' = ' + fmtRate(manualOrient === 'fwd' ? one : 1 / one) + ' ' + b : '';
    $('#mn-del').hidden = !m;
    show('#manual');
    setTimeout(function () { $('#mn-val').focus(); }, 150);
  }
  function saveManual() {
    var v = num($('#mn-val').value);
    if (!(v > 0)) { toast('Введите курс'); return; }
    state.manual[state.from + '>' + state.to] = { r: manualOrient === 'fwd' ? v : 1 / v, date: new Date().toISOString() };
    persist(); hide('#manual'); render();
  }

  // ---------------------------------------------------------------- настройки карты
  function openCard() {
    var c = state.card;
    $('#cd-fx').value = c.fxPct; $('#cd-bank').value = c.atmBankFee || ''; $('#cd-owner').value = c.atmOwnerFee || '';
    $('#cd-credit').checked = c.credit;
    show('#card');
  }
  function readCard() {
    state.card.fxPct = num($('#cd-fx').value);
    state.card.atmBankFee = num($('#cd-bank').value);
    state.card.atmOwnerFee = num($('#cd-owner').value);
    state.card.credit = $('#cd-credit').checked;
    persist(); render();
  }

  // ---------------------------------------------------------------- таблицы курсов обменников
  var ratesOffice = null;
  function renderRates() {
    var list = E.offices(data), b = $('#rates-body');
    if (!list.length) { b.innerHTML = '<div class="src">Нет данных</div>'; return; }
    var o = E.officeById(data, ratesOffice) || list[0];
    var tabs = list.length > 1 ? '<div class="otabs">' + list.map(function (x) {
      return '<button data-office="' + esc(x.id) + '" class="' + (x === o ? 'on' : '') + '">' + esc(officeShort(x)) + '</button>';
    }).join('') + '</div>' : '';
    var when = /T/.test(o.updated_at || '') ? fmtLocalTime(o.updated_at, o.city) : fmtDay(o.updated_at);
    var html = tabs + '<div class="src"><b>' + esc(o.name) + '</b>, ' + esc(o.city) + '<br>Курс от ' + esc(when || o.updated_label || '—') +
      ' · ' + esc(o.base) + ' за единицу валюты. Покупка — обменник покупает у вас, продажа — продаёт вам.' +
      (o.url ? '<br><a class="link" href="' + esc(o.url) + '" target="_blank" rel="noopener">сайт</a>' : '') + '</div>';
    if (o.notes && o.notes.length) html += '<div class="notes">' + o.notes.map(function (n) { return '<p>' + esc(n) + '</p>'; }).join('') + '</div>';
    var block = function (code, c) {
      var name = o.base === 'RUB' ? c.name : curName(code.replace('*', '')) + (c.per > 1 ? ' за ' + c.per : '');
      return '<div class="rt"><div class="h">' + flagHtml(code.replace('*', '')) + '<b>' + esc(code) + '</b><span>' + esc(name) + '</span></div>' +
        '<table><tr><th></th><th>Покупка</th><th>Продажа</th></tr>' + c.tiers.map(function (t) {
          return '<tr><td>от ' + group(String(t.from)) + '</td><td>' + t.buy.toFixed(o.base === 'RUB' ? 2 : 4) + '</td><td>' + t.sell.toFixed(o.base === 'RUB' ? 2 : 4) + '</td></tr>';
        }).join('') + '</table></div>';
    };
    var order = ['USD', 'EUR', 'CAD', 'ILS', 'GBP', 'CNY'];
    var codes = Object.keys(o.currencies).sort(function (a, b) {
      var ia = order.indexOf(a), ib = order.indexOf(b);
      if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      return curName(a).localeCompare(curName(b), 'ru');
    });
    html += codes.map(function (c) { return block(c, o.currencies[c]); }).join('');
    Object.keys(o.special || {}).forEach(function (c) { html += block(c, o.special[c]); });
    b.innerHTML = html;
    b.scrollTop = 0;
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
    $('#pad').addEventListener('click', function (ev) { var b = ev.target.closest('button[data-k]'); if (b) press(b.dataset.k); });
    $('.modes').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-mode]'); if (!b) return;
      state.mode = b.dataset.mode; persist(); render();
    });
    $('#info').addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-act]'); if (!b) return;
      if (b.dataset.act === 'manual') openManual();
      else if (b.dataset.act === 'card') openCard();
      else if (b.dataset.act === 'office') {
        state.officePick[[state.from, state.to].sort().join('-')] = b.dataset.id; persist(); render();
      }
    });
    $$('.row').forEach(function (row) {
      row.addEventListener('click', function (ev) {
        if (ev.target.closest('.cur')) return;
        var side = row.dataset.side; if (state.active === side) return;
        var v = compute()[side];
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
      if (state[other] === code) state[other] = state[pickTarget];
      state[pickTarget] = code; persist(); hide('#picker'); render();
    });
    $$('[data-close]').forEach(function (b) {
      b.addEventListener('click', function () {
        var s = b.closest('.screen, .sheet-bg, .install'); if (!s) return;
        s.hidden = true; if (s.id === 'install') save(LS_INSTALL, 1);
      });
    });
    $('#menu').addEventListener('click', function (ev) { if (ev.target.id === 'menu') hide('#menu'); });
    $('#btn-menu').addEventListener('click', function () {
      var o = E.officeById(data, 'ligovka') || E.office(data);
      $('#m-fee').checked = state.officeFee;
      $('#m-fee-label').textContent = 'Лиговка: учитывать комиссию ' + ((o && o.fee_rub) || 0) + ' ₽';
      $('#m-site').href = (o && o.url) || '#';
      show('#menu');
    });
    $('#m-fee').addEventListener('change', function (e) { state.officeFee = e.target.checked; persist(); render(); });
    $('#m-rates').addEventListener('click', function () {
      hide('#menu');
      var r = compute().res; ratesOffice = r && r.office ? r.office.id : null;
      renderRates(); show('#rates');
    });
    $('#rates-body').addEventListener('click', function (ev) {
      var t = ev.target.closest('[data-office]'); if (!t) return;
      ratesOffice = t.dataset.office; renderRates();
    });
    $('#m-card').addEventListener('click', function () { hide('#menu'); openCard(); });
    $('#m-about').addEventListener('click', function () { hide('#menu'); show('#about'); });
    $('#m-refresh').addEventListener('click', function () { hide('#menu'); fetchRates(true); });
    $('#btn-refresh').addEventListener('click', function () { fetchRates(true); });
    $('#mn-save').addEventListener('click', saveManual);
    $('#mn-val').addEventListener('keydown', function (e) { if (e.key === 'Enter') saveManual(); });
    $('#mn-del').addEventListener('click', function () { delete state.manual[state.from + '>' + state.to]; persist(); hide('#manual'); render(); });
    $$('#card input').forEach(function (i) { i.addEventListener('input', readCard); i.addEventListener('change', readCard); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) fetchRates(false); });
    var rz = null;   // поворот экрана / смена ширины — пересчитать размер шрифта
    window.addEventListener('resize', function () { clearTimeout(rz); rz = setTimeout(render, 100); });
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
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(function () { });
})();
