/*
 * RateEngine — расчёт обмена в четырёх режимах.
 *
 *   cb     — официальный курс (центробанки; рубль — по ЦБ РФ). Любая пара из ~200 валют.
 *   office — наличные в обменнике:
 *              • пары с рублём — обменник «Лиговский» (СПб): покупка/продажа по направлению,
 *                ступени по сумме, номинал «за N», комиссия за операцию;
 *              • любые другие пары — «курс с табло», который пользователь ввёл сам;
 *              • иначе данных нет → показывается официальный курс с пометкой.
 *   card   — оплата картой: официальный курс + комиссия банка за валюту (fxPct, обычно 2.5%).
 *   atm    — снятие в банкомате: как карта + фикс. комиссия своего банка (в валюте «Отдаю»)
 *            + комиссия владельца банкомата (в валюте «Получаю»).
 *
 * Направление везде одно: клиент ОТДАЁТ amount валюты `from` и ПОЛУЧАЕТ валюту `to`.
 * Для карты/банкомата `from` — валюта счёта карты, `to` — местная валюта покупки/снятия.
 *
 * Модель обменника (rates.json → offices[0]): база RUB; currencies[code] = {per, tiers:[{from,buy,sell}]},
 *   buy — обменник покупает валюту у клиента, sell — продаёт клиенту, from — ступень в единицах валюты.
 *
 * Работает в браузере (window.RateEngine) и в Node (module.exports) — для тестов.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RateEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ------------------------------------------------------------ официальный курс
  function perUsd(data) { return (data && data.reference && data.reference.per_usd) || null; }
  function hasRef(data, code) { var r = perUsd(data); return !!(r && r[code]); }
  function refOut(data, amount, from, to) {
    var r = perUsd(data);
    if (!r || !r[from] || !r[to]) return null;
    return amount / r[from] * r[to];
  }
  function refSource(data, code) {
    var s = data && data.reference && data.reference.source;
    return (s && s[code]) || null;
  }

  // ------------------------------------------------------------ обменник «Лиговский»
  function office(data) { return data && data.offices && data.offices[0] ? data.offices[0] : null; }
  function inOffice(data, code) {
    var o = office(data);
    return !!(o && (code === o.base || (o.currencies && o.currencies[code])));
  }
  // Лиговка — только для пар с рублём (рубли интересуют только в контексте этого обменника)
  function officeApplies(data, from, to) {
    var o = office(data);
    return !!(o && from !== to && (from === o.base || to === o.base) && inOffice(data, from) && inOffice(data, to));
  }
  function tierFor(cur, units) {
    var t = cur.tiers[0];
    for (var i = 0; i < cur.tiers.length; i++) if (units >= cur.tiers[i].from) t = cur.tiers[i];
    return t;
  }
  function officeBuys(cur, amount) {
    var t = tierFor(cur, amount);
    return { rub: amount * t.buy / cur.per, tier: t, side: 'buy', rate: t.buy };
  }
  function officeSells(cur, rub) {
    var tiers = cur.tiers;
    for (var i = tiers.length - 1; i >= 0; i--) {
      var units = rub / (tiers[i].sell / cur.per);
      if (units >= tiers[i].from || i === 0) return { units: units, tier: tiers[i], side: 'sell', rate: tiers[i].sell };
    }
  }
  function officeConvert(data, amount, from, to, feeRub) {
    var o = office(data), legs = [], rub, leg, fee = 0, out;
    if (from === o.base) rub = amount;
    else {
      leg = officeBuys(o.currencies[from], amount); leg.code = from; leg.per = o.currencies[from].per;
      legs.push(leg); rub = leg.rub;
    }
    if (amount > 0 && feeRub) { rub -= feeRub; fee = feeRub; }
    if (rub < 0) rub = 0;
    if (to === o.base) out = rub;
    else {
      leg = officeSells(o.currencies[to], rub); leg.code = to; leg.per = o.currencies[to].per;
      legs.push(leg); out = leg.units;
    }
    return { out: out, legs: legs, fee: fee };
  }

  // ------------------------------------------------------------ «курс с табло»
  // manual[from + '>' + to] = { r: <сколько `to` за 1 `from`>, date: ISO }
  function manualRate(cfg, from, to) {
    var m = cfg && cfg.manual && cfg.manual[from + '>' + to];
    return m && m.r > 0 ? m : null;
  }

  /*
   * Главная функция. cfg: { officeFee: bool, fxPct, atmBankFee, atmOwnerFee, manual }.
   * Результат: { mode, kind, out, ref, lossPct, ... }
   *   kind: 'same' | 'cb' | 'office' | 'manual' | 'fallback' | 'card' | 'atm' | 'none'
   */
  function compute(data, amount, from, to, mode, cfg) {
    cfg = cfg || {};
    if (!(amount > 0)) amount = 0;
    var res = { mode: mode, kind: 'none', out: 0, amount: amount, from: from, to: to, ref: null, lossPct: null };
    if (from === to) { res.kind = 'same'; res.out = amount; return res; }
    var ref = refOut(data, amount, from, to);
    res.ref = ref;

    if (mode === 'office') {
      if (officeApplies(data, from, to)) {
        var o = office(data);
        var oc = officeConvert(data, amount, from, to, cfg.officeFee ? (o.fee_rub || 0) : 0);
        res.kind = 'office'; res.out = oc.out; res.legs = oc.legs; res.fee = oc.fee;
      } else {
        var m = manualRate(cfg, from, to);
        if (m) { res.kind = 'manual'; res.out = amount * m.r; res.manual = m; }
        else if (ref !== null) { res.kind = 'fallback'; res.out = ref; }
        else return res;
      }
    } else if (ref === null) {
      return res;                                    // нет официального курса — ничего не посчитать
    } else if (mode === 'card') {
      var fx = (cfg.fxPct || 0) / 100;
      res.kind = 'card'; res.fxPct = cfg.fxPct || 0;
      res.out = ref / (1 + fx);
    } else if (mode === 'atm') {
      var fx2 = (cfg.fxPct || 0) / 100, bank = cfg.atmBankFee || 0, owner = cfg.atmOwnerFee || 0;
      var net = amount > 0 ? amount - bank : 0;
      res.kind = 'atm'; res.fxPct = cfg.fxPct || 0; res.bankFee = bank; res.ownerFee = owner;
      res.out = net > 0 ? Math.max(0, refOut(data, net, from, to) / (1 + fx2) - owner) : 0;
    } else {
      res.kind = 'cb'; res.out = ref;
    }
    if (ref && ref > 0 && res.kind !== 'cb' && res.kind !== 'fallback') res.lossPct = (1 - res.out / ref) * 100;
    return res;
  }

  /*
   * Обратная задача: сколько `from` отдать, чтобы получить `want` валюты `to`.
   * compute() монотонна по сумме (лучшая ступень даёт больше, комиссии фиксированы) → бисекция.
   */
  function computeInverse(data, want, from, to, mode, cfg) {
    if (!(want > 0)) { var z = compute(data, 0, from, to, mode, cfg); z.give = 0; return z; }
    if (from === to) { var s = compute(data, want, from, to, mode, cfg); s.give = want; return s; }
    var probe = compute(data, 1, from, to, mode, cfg);
    if (probe.kind === 'none') { probe.give = null; return probe; }
    var lo = 0, hi = 1, k, j;
    for (k = 0; k < 90 && compute(data, hi, from, to, mode, cfg).out < want; k++) hi *= 2;
    for (j = 0; j < 120; j++) {
      var mid = (lo + hi) / 2;
      if (compute(data, mid, from, to, mode, cfg).out >= want) hi = mid; else lo = mid;
      if (hi - lo < 1e-9 * Math.max(1, hi)) break;
    }
    var give = Math.ceil(hi * 100 - 1e-7) / 100;   // вверх до копейки/цента
    var r = compute(data, give, from, to, mode, cfg);
    r.give = give;
    return r;
  }

  // Курс «за 1 единицу» без фиксированных комиссий — для строки под суммами.
  function unitRate(data, res, cfg) {
    if (res.kind === 'same') return 1;
    if (res.kind === 'office') {
      var r = 1;
      for (var i = 0; i < res.legs.length; i++) {
        var L = res.legs[i];
        r = L.side === 'buy' ? r * (L.rate / L.per) : r / (L.rate / L.per);
      }
      return r;
    }
    if (res.kind === 'manual') return res.manual.r;
    var one = refOut(data, 1, res.from, res.to);
    if (one === null) return null;
    if (res.kind === 'card' || res.kind === 'atm') return one / (1 + (res.fxPct || 0) / 100);
    return one;
  }

  return {
    office: office, inOffice: inOffice, officeApplies: officeApplies, hasRef: hasRef,
    tierFor: tierFor, refOut: refOut, refSource: refSource, manualRate: manualRate,
    compute: compute, computeInverse: computeInverse, unitRate: unitRate
  };
});
