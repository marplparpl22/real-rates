/*
 * RateEngine — расчёт обмена в четырёх режимах.
 *
 *   market — рыночный (межбанковский) курс: медиана нескольких источников. Любая пара из ~160 валют.
 *   office — наличные в обменнике. Обменник выбирается по местной валюте пары:
 *              RUB → «Лиговский» (СПб), ILS → банк Мизрахи-Тфахот, CAD → канадский обменник …
 *              Если подходят два (CAD↔ILS) — cfg.officePick[пара] или первый по порядку в rates.json.
 *              Иначе — «курс с табло», введённый вручную; иначе рыночный с пометкой (fallback).
 *   card   — оплата картой: рыночный курс + комиссия банка за валюту (fxPct, обычно 2.5%).
 *   atm    — снятие в банкомате: как карта + фикс. комиссия своего банка (в валюте «Отдаю»)
 *            + комиссия владельца банкомата (в валюте «Получаю»).
 *
 * Направление везде одно: клиент ОТДАЁТ amount валюты `from` и ПОЛУЧАЕТ валюту `to`.
 * Для карты/банкомата `from` — валюта счёта карты, `to` — местная валюта покупки/снятия.
 *
 * Модель обменника (rates.json → offices[]): base — местная валюта; currencies[code] = {per, tiers:[{from,buy,sell}]}
 *   (единиц base за per единиц code); buy — обменник покупает валюту у клиента, sell — продаёт клиенту,
 *   from — ступень в единицах валюты; fee_rub/fee_base — комиссия за операцию в местной валюте.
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

  // ------------------------------------------------------------ обменники
  function offices(data) { return (data && data.offices) || []; }
  function officeById(data, id) { return offices(data).filter(function (o) { return o.id === id; })[0] || null; }
  function office(data) { return offices(data)[0] || null; }            // Лиговка (совместимость)
  function has(o, code) { return code === o.base || !!(o.currencies && o.currencies[code]); }
  // Обменники, которые меняют эту пару: местная валюта обменника — одна из двух
  function officesFor(data, from, to) {
    if (from === to) return [];
    return offices(data).filter(function (o) {
      return (from === o.base || to === o.base) && has(o, from) && has(o, to);
    });
  }
  function inOffice(data, code) { return offices(data).some(function (o) { return has(o, code); }); }
  function pickOffice(data, from, to, cfg) {
    var list = officesFor(data, from, to);
    if (!list.length) return null;
    var want = cfg && cfg.officePick && cfg.officePick[[from, to].sort().join('-')];
    return list.filter(function (o) { return o.id === want; })[0] || list[0];
  }
  function tierFor(cur, units) {
    var t = cur.tiers[0];
    for (var i = 0; i < cur.tiers.length; i++) if (units >= cur.tiers[i].from) t = cur.tiers[i];
    return t;
  }
  function officeBuys(cur, amount) {
    var t = tierFor(cur, amount);
    return { local: amount * t.buy / cur.per, tier: t, side: 'buy', rate: t.buy };
  }
  function officeSells(cur, local) {
    var tiers = cur.tiers;
    for (var i = tiers.length - 1; i >= 0; i--) {
      var units = local / (tiers[i].sell / cur.per);
      if (units >= tiers[i].from || i === 0) return { units: units, tier: tiers[i], side: 'sell', rate: tiers[i].sell };
    }
  }
  function officeFee(o) { return o.fee_base || o.fee_rub || 0; }
  function officeConvert(o, amount, from, to, fee) {
    var legs = [], local, leg, used = 0, out;
    if (from === o.base) local = amount;
    else {
      leg = officeBuys(o.currencies[from], amount); leg.code = from; leg.per = o.currencies[from].per;
      legs.push(leg); local = leg.local;
    }
    if (amount > 0 && fee) { local -= fee; used = fee; }
    if (local < 0) local = 0;
    if (to === o.base) out = local;
    else {
      leg = officeSells(o.currencies[to], local); leg.code = to; leg.per = o.currencies[to].per;
      legs.push(leg); out = leg.units;
    }
    return { out: out, legs: legs, fee: used };
  }

  // ------------------------------------------------------------ «курс с табло»
  // manual[from + '>' + to] = { r: <сколько `to` за 1 `from`>, date: ISO }
  function manualRate(cfg, from, to) {
    var m = cfg && cfg.manual && cfg.manual[from + '>' + to];
    return m && m.r > 0 ? m : null;
  }

  /*
   * Главная функция. cfg: { officeFee: bool, officePick, fxPct, atmBankFee, atmOwnerFee, manual }.
   * Результат: { mode, kind, out, ref, lossPct, ... }
   *   kind: 'same' | 'market' | 'office' | 'manual' | 'fallback' | 'card' | 'atm' | 'none'
   */
  function compute(data, amount, from, to, mode, cfg) {
    cfg = cfg || {};
    if (!(amount > 0)) amount = 0;
    var res = { mode: mode, kind: 'none', out: 0, amount: amount, from: from, to: to, ref: null, lossPct: null };
    if (from === to) { res.kind = 'same'; res.out = amount; return res; }
    var ref = refOut(data, amount, from, to);
    res.ref = ref;

    if (mode === 'office') {
      var o = pickOffice(data, from, to, cfg);
      if (o) {
        var oc = officeConvert(o, amount, from, to, cfg.officeFee ? officeFee(o) : 0);
        res.kind = 'office'; res.out = oc.out; res.legs = oc.legs; res.fee = oc.fee;
        res.office = o;
        // другие обменники для той же пары — сразу с результатом, чтобы сравнить
        res.alternatives = officesFor(data, from, to).filter(function (x) { return x !== o; }).map(function (a) {
          return { office: a, out: officeConvert(a, amount, from, to, cfg.officeFee ? officeFee(a) : 0).out };
        });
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
      res.kind = 'market'; res.out = ref;
    }
    if (ref && ref > 0 && res.kind !== 'market' && res.kind !== 'fallback') res.lossPct = (1 - res.out / ref) * 100;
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
    offices: offices, office: office, officeById: officeById, officesFor: officesFor, pickOffice: pickOffice,
    inOffice: inOffice, officeFee: officeFee, hasRef: hasRef,
    tierFor: tierFor, refOut: refOut, refSource: refSource, manualRate: manualRate,
    compute: compute, computeInverse: computeInverse, unitRate: unitRate
  };
});
