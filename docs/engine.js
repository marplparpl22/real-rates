/*
 * RateEngine — расчёт обмена по курсам реального обменника.
 *
 * Модель данных (docs/rates.json): у обменника база RUB; для каждой валюты
 *   { per: N, tiers: [{from, buy, sell}] }  — рублей за N единиц валюты.
 *   buy  — обменник ПОКУПАЕТ валюту у клиента (клиент отдаёт валюту, получает рубли);
 *   sell — обменник ПРОДАЁТ валюту клиенту   (клиент отдаёт рубли, получает валюту).
 *   from — ступень по сумме в единицах этой валюты («от 1000»).
 *
 * Валюта→валюта (обе есть в обменнике) считается через рубли, как и кросс-курсы на сайте:
 *   EUR/USD 1.0853 = EUR.buy 92.25 / USD.sell 85.00.
 * Если хоть одной валюты нет в обменнике (напр. ILS) — справочный курс ЦБ/ЕЦБ, с явной пометкой.
 *
 * Работает и в браузере (window.RateEngine), и в Node (module.exports) — для тестов.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RateEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function office(data) {
    return data && data.offices && data.offices[0] ? data.offices[0] : null;
  }

  function inOffice(data, code) {
    var o = office(data);
    return !!(o && (code === o.base || (o.currencies && o.currencies[code])));
  }

  // Лучшая доступная ступень для суммы `units` (в единицах валюты).
  function tierFor(cur, units) {
    var t = cur.tiers[0];
    for (var i = 0; i < cur.tiers.length; i++) if (units >= cur.tiers[i].from) t = cur.tiers[i];
    return t;
  }

  // Клиент отдаёт `amount` валюты `code`, обменник покупает. Возвращает рубли (до комиссии).
  function officeBuys(cur, amount) {
    var t = tierFor(cur, amount);
    return { rub: amount * t.buy / cur.per, tier: t, side: 'buy', rate: t.buy };
  }

  // Клиент отдаёт `rub` рублей, обменник продаёт валюту. Ступень выбирается по получаемой сумме.
  function officeSells(cur, rub) {
    var tiers = cur.tiers;
    for (var i = tiers.length - 1; i >= 0; i--) {
      var units = rub / (tiers[i].sell / cur.per);
      if (units >= tiers[i].from || i === 0) return { units: units, tier: tiers[i], side: 'sell', rate: tiers[i].sell };
    }
  }

  function refOut(data, amount, from, to) {
    var r = data && data.reference && data.reference.per_usd;
    if (!r || !r[from] || !r[to]) return null;
    return amount / r[from] * r[to];
  }

  function refSource(data, code) {
    var s = data && data.reference && data.reference.source;
    return (s && s[code]) || null;
  }

  /*
   * Клиент отдаёт `amount` валюты `from` и получает валюту `to`.
   * opts.fee — комиссия обменника в рублях за операцию (0 — не учитывать).
   * Результат: { out, kind: 'same'|'office'|'reference'|'none', legs: [...], fee, ref, lossPct }
   */
  function convert(data, amount, from, to, opts) {
    opts = opts || {};
    var fee = opts.fee || 0;
    var o = office(data);
    var res = { out: 0, kind: 'none', legs: [], fee: 0, ref: null, lossPct: null, from: from, to: to, amount: amount };
    if (!(amount > 0)) amount = 0;
    if (from === to) { res.out = amount; res.kind = 'same'; return res; }

    var ref = refOut(data, amount, from, to);
    res.ref = ref;

    if (o && inOffice(data, from) && inOffice(data, to)) {
      var base = o.base, rub, leg;
      res.kind = 'office';
      if (from === base) {
        rub = amount;
      } else {
        leg = officeBuys(o.currencies[from], amount);
        leg.code = from; leg.per = o.currencies[from].per;
        res.legs.push(leg);
        rub = leg.rub;
      }
      if (amount > 0 && fee) { rub -= fee; res.fee = fee; }
      if (rub < 0) rub = 0;
      if (to === base) {
        res.out = rub;
      } else {
        leg = officeSells(o.currencies[to], rub);
        leg.code = to; leg.per = o.currencies[to].per;
        res.legs.push(leg);
        res.out = leg.units;
      }
    } else if (ref !== null) {
      res.kind = 'reference';
      res.out = ref;
      res.refSources = [refSource(data, from), refSource(data, to)];
    } else {
      res.kind = 'none';
      return res;
    }
    if (ref && ref > 0 && res.kind === 'office') res.lossPct = (1 - res.out / ref) * 100;
    return res;
  }

  /*
   * Обратная задача: сколько `from` нужно отдать, чтобы получить `want` валюты `to`.
   * Функция convert монотонна по сумме (лучшая ступень даёт больше), поэтому — бисекция.
   */
  function convertInverse(data, want, from, to, opts) {
    if (!(want > 0)) { var z = convert(data, 0, from, to, opts); z.give = 0; return z; }
    if (from === to) { var s = convert(data, want, from, to, opts); s.give = want; return s; }
    var probe = convert(data, 1, from, to, opts);
    if (probe.kind === 'none') { probe.give = null; return probe; }
    var lo = 0, hi = 1;
    for (var k = 0; k < 80 && convert(data, hi, from, to, opts).out < want; k++) hi *= 2;
    for (var j = 0; j < 100; j++) {
      var mid = (lo + hi) / 2;
      if (convert(data, mid, from, to, opts).out >= want) hi = mid; else lo = mid;
      if (hi - lo < 1e-9 * Math.max(1, hi)) break;
    }
    var give = Math.ceil(hi * 100 - 1e-7) / 100; // в копейках/центах вверх
    var r = convert(data, give, from, to, opts);
    r.give = give;
    return r;
  }

  // Курс «без комиссии»: сколько `to` за 1 `from` по выбранным ступеням (для строки внизу экрана).
  function unitRate(res) {
    if (res.kind === 'same') return 1;
    if (res.kind === 'reference') return res.amount > 0 ? res.out / res.amount : null;
    if (res.kind !== 'office') return null;
    var r = 1;
    for (var i = 0; i < res.legs.length; i++) {
      var L = res.legs[i];
      r = L.side === 'buy' ? r * (L.rate / L.per) : r / (L.rate / L.per);
    }
    return r;
  }

  return {
    office: office,
    inOffice: inOffice,
    tierFor: tierFor,
    convert: convert,
    convertInverse: convertInverse,
    unitRate: unitRate,
    refSource: refSource
  };
});
