/* Trading Chart : journal des achats, ventes et versements.
   Données personnelles : stockées uniquement dans ce navigateur (localStorage "tc.journal"),
   jamais envoyées au serveur ni au dépôt GitHub. Sauvegarde par export JSON, suppression par "Effacer le journal". */
"use strict";
(function () {
  const KEY = "journal";
  const SYMS = ["PE500", "CL2", "LQQ", "500"];
  const LEV = ["CL2", "LQQ"];
  const POTS = ["dca", "lev", "per"];
  const POT_OF = { PE500: "dca", CL2: "lev", LQQ: "lev", 500: "per" };
  const POT_NAME = { dca: "DCA", lev: "Levier", per: "PER" };
  const LABEL = { 500: "PER 500" };
  const lab = (s) => LABEL[s] || s;
  const PENCIL = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L18.5 9.5a2.1 2.1 0 0 0-3-3L5 17v3z"/><path d="M13.5 8.5l3 3"/></svg>`;
  const FRAC = new Set(["500"]);              // PER : parts fractionnées
  const qdp = (s) => (FRAC.has(s) ? 4 : 0);

  /* Journal vide par défaut : aucune donnée personnelle dans ce fichier, qui est public sur GitHub.
     Le point de départ (positions, cash, historique) s'importe depuis une sauvegarde JSON gardée hors du dépôt. */
  function seed() {
    return {
      v: 1,
      cfg: { levShare: 50, cl2Split: 50, feePct: 0.35, perInDca: false, levTarget: false, sig: { CL2: "SPX", LQQ: "NDQ" }, filt: { CL2: "sma200", LQQ: "sma200" }, monthly: { dca: null, lev: null, per: null } },
      start: {
        date: "",
        dca: { paid: null, cash: 0 },
        lev: { paid: null, cash: 0 },
        per: { paid: null, cash: 0 },
        pos: { PE500: { qty: null, pru: null }, CL2: { qty: 0, pru: 0 }, LQQ: { qty: 0, pru: 0 }, 500: { qty: null, pru: null } },
      },
      entries: [],
      hist: [],
    };
  }
  /* Complète un journal ancien ou importé avec les champs ajoutés depuis (PER). */
  function normalize(d) {
    const b = seed();
    d.cfg = { ...b.cfg, ...d.cfg, sig: { ...b.cfg.sig, ...(d.cfg || {}).sig }, filt: { ...b.cfg.filt, ...(d.cfg || {}).filt }, monthly: { ...b.cfg.monthly, ...(d.cfg || {}).monthly } };
    d.start = d.start || b.start;
    for (const k of POTS) d.start[k] = d.start[k] || b.start[k];
    d.start.pos = { ...b.start.pos, ...d.start.pos };
    d.entries = d.entries || []; d.hist = d.hist || [];
    return d;
  }
  let J = store.get(KEY, null);
  if (!J || J.v !== 1) J = seed();
  J = normalize(J); store.set(KEY, J);
  const save = () => store.set(KEY, J);

  /* ---------- Helpers ---------- */
  const num = (v) => { if (v == null) return null; const s = String(v).trim().replace(/\s/g, "").replace(",", "."); if (s === "") return null; const n = Number(s); return isFinite(n) ? n : NaN; };
  const eur = (x) => (x == null || !isFinite(x) ? "–" : fmt(x, 2) + " €");
  const seur = (x) => (x == null || !isFinite(x) ? "–" : sgn(x, 2) + " €");
  const cls = (x) => (x > 0 ? "up" : x < 0 ? "down" : "");
  const today = () => { const t = new Date(), p = (n) => String(n).padStart(2, "0"); return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`; };
  const symMeta = (id) => state.meta && state.meta.symbols[id];
  const lastPx = (id) => { const s = symMeta(id); return s && !s.stale ? s.last : (s ? s.last : null); };
  const dpOf = (id) => (symMeta(id) ? symMeta(id).dp : 3);
  async function rowsOf(id) {
    const s = symMeta(id); if (!s) return null;
    try { return (await loadSymbol(s.file)).rows; } catch (e) { return null; }
  }
  /* Last bar on or before the date (weekend or holiday → previous session). */
  function barAt(rows, iso) {
    if (!rows) return -1;
    let lo = 0, hi = rows.length - 1, k = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (rows[m][0] <= iso) { k = m; lo = m + 1; } else hi = m - 1; }
    return k;
  }

  /* ---------- Engine ---------- */
  /* The starting point is the situation at the end of its day: what happened up to then is history. */
  const isPast = (e) => !!J.start.date && e.d <= J.start.date;
  /* Closed IN → OUT cycles of the past movements. A sale larger than the known purchases means that
     some orders are missing: no cycle is built from it. */
  function pastCycles(list, cycles) {
    for (const s of LEV) {
      let q = 0, c = null;
      for (const e of list) {
        if (e.s !== s || e.t === "dep") continue;
        if (e.t === "buy") {
          if (!c) c = { s, in: e.d, invested: 0, fees: 0, proceeds: 0, ids: [] };
          q += e.q; c.invested += e.q * e.p + (e.f || 0);
        } else {
          if (!c || e.q > q + 1e-9) { q = 0; c = null; continue; }
          q -= e.q; c.proceeds += e.q * e.p - (e.f || 0);
        }
        c.fees += e.f || 0; c.ids.push(e.id);
        if (q < 1e-9) { cycles.push({ ...c, out: e.d, pnl: c.proceeds - c.invested }); q = 0; c = null; }
      }
    }
  }
  function compute() {
    const st = J.start;
    const pots = {};
    for (const k of POTS) pots[k] = { paid: st[k].paid, cash: st[k].cash || 0 };
    const pos = {}, cycles = [], errors = [];
    for (const s of SYMS) {
      const o = st.pos[s] || {}, q = o.qty || 0;
      pos[s] = { qty: q, cost: q * (o.pru || 0), realized: 0, fees: 0, known: o.qty != null && (q === 0 || o.pru != null), open: null };
    }
    const list = [...J.entries].sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : a.id - b.id));
    pastCycles(list.filter(isPast), cycles);
    for (const e of list) {
      if (isPast(e)) continue;   // already included in the positions and cash of the starting point
      if (e.t === "dep") {
        const p = pots[e.pot];
        p.paid = (p.paid || 0) + e.a; p.cash += e.a; continue;
      }
      const P = pos[e.s], pot = pots[POT_OF[e.s]];
      if (e.t === "buy") {
        const c = e.q * e.p + (e.f || 0);
        if (P.qty === 0 && LEV.includes(e.s)) P.open = { s: e.s, in: e.d, invested: 0, fees: 0, proceeds: 0, ids: [] };
        P.qty += e.q; P.cost += c; P.fees += e.f || 0; pot.cash -= c;
        if (P.open) { P.open.invested += c; P.open.fees += e.f || 0; P.open.ids.push(e.id); }
        if (pot.cash < -0.005) errors.push(`${fdate(e.d)} : achat ${e.s} supérieur au cash ${POT_NAME[POT_OF[e.s]]} disponible (${eur(pot.cash)}).`);
      } else if (e.t === "sell") {
        if (e.q > P.qty + 1e-9) { errors.push(`${fdate(e.d)} : vente de ${e.q} ${e.s} alors que tu n'en détiens que ${P.qty}. Mouvement ignoré.`); continue; }
        const pru = P.qty ? P.cost / P.qty : 0, basis = pru * e.q, proceeds = e.q * e.p - (e.f || 0);
        P.realized += proceeds - basis; P.cost -= basis; P.qty -= e.q; P.fees += e.f || 0; pot.cash += proceeds;
        if (P.open) { P.open.proceeds += proceeds; P.open.fees += e.f || 0; P.open.ids.push(e.id); }
        if (P.qty < 1e-9) {
          P.qty = 0; P.cost = 0;
          if (P.open) { const c = P.open; cycles.push({ ...c, out: e.d, pnl: c.proceeds - c.invested, paid: pot.paid, outv: pot.cash }); P.open = null; }
        }
      }
    }
    for (const s of SYMS) {
      const P = pos[s], px = lastPx(s);
      P.pru = P.qty ? P.cost / P.qty : null;
      P.value = P.known && px != null ? P.qty * px : null;
      P.unreal = P.value != null ? P.value - P.cost : null;
    }
    const potVal = (k) => {
      const syms = SYMS.filter((s) => POT_OF[s] === k);
      if (syms.some((s) => pos[s].value == null)) return null;
      return pots[k].cash + syms.reduce((a, s) => a + pos[s].value, 0);
    };
    for (const k of POTS) pots[k].value = potVal(k);
    for (const k of POTS) { const p = pots[k]; p.perf = p.value != null && p.paid != null ? p.value - p.paid : null; }
    return { pots, pos, cycles, errors, list };
  }

  /* ---------- Signals ---------- */
  /* Filter that drives each leveraged ETF: 200 SMA or 60 EMA of its index (Réglages). */
  const filtOf = (s) => (FCOL[J.cfg.filt[s]] ? J.cfg.filt[s] : "sma200");
  function signalOf(s) {
    const sid = J.cfg.sig[s], f = filtOf(s), m = symMeta(sid), ev = m ? fst(m, f).ev : null;
    if (!m || !ev) return { sid, f, inMkt: null, ev: null, stale: !m || m.stale };
    return { sid, f, inMkt: ev.type === "BUY", ev, stale: m.stale };
  }
  /* For a trade: last signal on or before the trade date, first ETF session after it (earliest possible
     execution, the US signal is confirmed after the Paris close), delay in sessions and cost of the delay. */
  async function tradeTiming(e) {
    if (!LEV.includes(e.s) || (e.t !== "buy" && e.t !== "sell")) return null;
    const sid = J.cfg.sig[e.s], ci = FCOL[filtOf(e.s)][1], sr = await rowsOf(sid), er = await rowsOf(e.s);
    if (!sr || !er) return null;
    let k = barAt(sr, e.d);
    while (k >= 0 && !sr[k][ci]) k--;
    if (k < 0) return null;
    const sigType = sr[k][ci] > 0 ? "buy" : "sell", sigDate = sr[k][0];
    const sidF = `${sid} ${FLAB[filtOf(e.s)]}`;
    if (sigType !== e.t) return { against: true, sigDate, sid: sidF, sigType };
    let r = barAt(er, sigDate) + 1;
    if (r <= 0 || r >= er.length) return { sigDate, sid: sidF, sigType };
    const t = barAt(er, e.d);
    const ref = er[r][4], delay = Math.max(0, t - r);
    const cost = e.t === "buy" ? (e.p - ref) * e.q : (ref - e.p) * e.q;
    return { sigDate, sid: sidF, sigType, refDate: er[r][0], ref, delay, cost };
  }

  /* ---------- Rendering ---------- */
  function render() {
    if (!state.meta) { $("jTodo").innerHTML = "<p>Données de cours indisponibles pour l’instant.</p>"; return; }
    const R = compute();
    renderTodo(R); renderAlloc(R); renderPos(R); renderCycles(R); renderMoves(R); renderSettings();
    formPreview();
  }

  function renderTodo(R) {
    const out = [], fee = (J.cfg.feePct || 0) / 100;
    if (!J.entries.length && !J.hist.length && J.start.lev.paid == null)
      out.push(["warn", "Journal vide", "Importe ton point de départ : Réglages et sauvegarde, puis Importer une sauvegarde."]);
    for (const e of R.errors) out.push(["bad", "Incohérence dans le journal", e]);
    const lev = R.pots.lev, levVal = lev.value;
    for (const s of LEV) {
      const P = R.pos[s], g = signalOf(s), px = lastPx(s), m = symMeta(s);
      const sigTxt = g.ev ? `${g.sid} ${FLAB[g.f]} ${g.inMkt ? "▲ IN" : "▼ OUT"} depuis le ${fdate(g.ev.date)}${g.ev.provisional ? " (non confirmé)" : ""}` : `${g.sid} ${FLAB[g.f]} : pas de signal`;
      if (g.inMkt == null) { out.push(["warn", `${s} : signal inconnu`, sigTxt]); continue; }
      const split = s === "CL2" ? J.cfg.cl2Split : 100 - J.cfg.cl2Split;
      const target = levVal != null ? levVal * split / 100 : null;
      if (g.inMkt) {
        const gap = target != null && P.value != null ? target - P.value : null;
        const amt = gap != null ? Math.min(gap, Math.max(0, lev.cash)) : null;
        const q = amt != null && px ? Math.floor(amt / (px * (1 + fee))) : 0;
        if (P.qty === 0 && q > 0) out.push(["bad", `${s} : à acheter, ${q} parts ≈ ${eur(q * px)}`, `${sigTxt}. Cible ${split} % du levier = ${eur(target)}, cours ${fmt(px, dpOf(s))}.`]);
        else if (q > 0) out.push(["warn", `${s} : renfort possible, ${q} parts ≈ ${eur(q * px)}`, `${sigTxt}. Détenu ${eur(P.value)} pour une cible de ${eur(target)} (${split} % du levier).`]);
        else out.push(["ok", `${s} : investi, conforme au signal`, `${sigTxt}. ${P.qty} parts, ${eur(P.value)}.`]);
      } else {
        if (P.qty > 0) out.push(["bad", `${s} : à vendre, ${P.qty} parts ≈ ${eur(P.value)}`, `${sigTxt}. Position encore ouverte.`]);
        else out.push(["ok", `${s} : hors marché, conforme au signal`, `${sigTxt}. ${eur(target)} en attente dans le cash levier.`]);
      }
      if (m && m.stale) out.push(["warn", `${s} : cours non actualisé`, "Les montants utilisent le dernier cours connu."]);
    }
    const d = R.pos.PE500, dc = R.pots.dca, pp = lastPx("PE500");
    if (!d.known) out.push(["warn", "PE500 : point de départ à compléter", "Renseigne tes parts PE500 et ton PRU dans Réglages, plus bas. Sans eux, la poche DCA et l’allocation globale ne sont pas calculées."]);
    else if (dc.cash > 0 && pp) {
      const q = Math.floor(dc.cash / (pp * (1 + fee)));
      if (q > 0) out.push(["warn", `PE500 : ${q} parts à acheter ≈ ${eur(q * pp)}`, `Cash DCA disponible ${eur(dc.cash)}.`]);
    }
    const r5 = R.pos["500"], pc = R.pots.per, p5 = lastPx("500");
    if (!r5.known) out.push(["warn", "PER : point de départ à compléter", "Renseigne tes parts du fonds 500 et ton PRU dans Réglages."]);
    else if (pc.cash >= 1 && p5) out.push(["", `PER : ${eur(pc.cash)} en attente d’investissement`, `Soit ≈ ${fmt(pc.cash / p5, 4)} parts au cours ${fmt(p5, 2)}. Saisis l’achat quand Linxea l’a exécuté.`]);
    const mo = today().slice(0, 7);
    for (const k of POTS) {
      if (!J.entries.some((e) => e.t === "dep" && e.pot === k && e.d.slice(0, 7) === mo) && J.cfg.monthly[k])
        out.push(["", `Versement ${POT_NAME[k]} du mois non saisi`, `Montant habituel ${eur(J.cfg.monthly[k])}. Bouton Versement ci-dessous.`]);
    }
    $("jTodo").innerHTML = out.map(([c, t, d]) => `<li class="${c}"><span class="dot"></span><span>${esc(t)}</span><small>${esc(d)}</small></li>`).join("");
  }

  function renderAlloc(R) {
    const lev = R.pots.lev, dca = R.pots.dca, per = R.pots.per, L = J.cfg.levShare, S = J.cfg.cl2Split, inc = !!J.cfg.perInDca;
    const glob = !!J.cfg.levTarget;      // cible levier appliquée au total, ou seulement répartition CL2/LQQ dans la poche levier
    const dcaV = inc ? (dca.value == null || per.value == null ? null : dca.value + per.value) : dca.value;
    const total = dcaV != null && lev.value != null ? dcaV + lev.value : null;
    const base = glob ? total : lev.value;
    const lines = [
      [inc ? "DCA (PE500 + PER + cash)" : "DCA (PE500 + cash)", dcaV, glob ? 100 - L : null],
      ["CL2", R.pos.CL2.value, glob ? L * S / 100 : S],
      ["LQQ", R.pos.LQQ.value, glob ? L * (100 - S) / 100 : 100 - S],
      ["Cash levier en attente", lev.cash, null],
    ];
    let h = `<div class="jt jt4"><span></span><span>Actuel</span><span>% total</span><span>${glob ? "Cible" : "Cible levier"}</span>`;
    for (const [n, v, tg] of lines) {
      const p = total ? v / total * 100 : null;
      const gap = base && tg != null ? v - base * tg / 100 : null;
      h += `<span>${esc(n)}</span><span>${eur(v)}</span><span>${p == null ? "–" : fmt(p, 1)}</span>` +
        `<span>${tg == null ? "–" : fmt(tg, 1) + " %"}${gap == null ? "" : `<small class="${cls(gap)}">${seur(gap)}</small>`}</span>`;
    }
    h += `<span><b>Total</b></span><span><b>${eur(total)}</b></span><span>${total ? "100" : "–"}</span><span></span>`;
    if (!inc) h += `<span>PER (hors cibles)</span><span>${eur(per.value)}</span><span>–</span><span>–</span>`;
    h += `</div>`;
    h += glob
      ? `<p class="jnote">Écart = montant actuel moins la cible appliquée au total. Cible levier ${fmt(L, 1)} % du total, répartie ${fmt(S, 1)} % CL2 / ${fmt(100 - S, 1)} % LQQ.</p>`
      : `<p class="jnote">Pas de cible sur le total pour l’instant (réglable). Cible levier = répartition de la poche levier (${eur(lev.value)}) : ${fmt(S, 1)} % CL2 / ${fmt(100 - S, 1)} % LQQ. Écart = montant actuel moins cette cible.</p>`;
    $("jAlloc").innerHTML = h;
    const pot = (k) => { const p = R.pots[k]; return `<div class="jkv"><span>${POT_NAME[k]}</span><span>Versé ${eur(p.paid)}</span><span>Valeur ${eur(p.value)}</span><span class="${cls(p.perf)}">${p.perf == null ? "–" : seur(p.perf) + (p.paid ? ` (${pct(p.perf / p.paid * 100)})` : "")}</span></div>`; };
    $("jPots").innerHTML = POTS.map(pot).join("");
  }

  function renderPos(R) {
    let h = `<div class="jt jt5"><span></span><span>Parts</span><span>PRU</span><span>Cours</span><span>P&L latent</span>`;
    for (const s of SYMS) {
      const P = R.pos[s], d = dpOf(s);
      h += `<span><b>${lab(s)}</b></span><span>${P.known ? fmt(P.qty, qdp(s)) : "?"}</span><span>${P.pru == null ? "–" : fmt(P.pru, 3)}</span>` +
        `<span>${fmt(lastPx(s), Math.min(d, 3))}</span><span class="${cls(P.unreal)}">${P.unreal == null || !P.qty ? "–" : seur(P.unreal) + `<small>${pct(P.unreal / P.cost * 100)}</small>`}</span>`;
    }
    h += `</div><p class="jnote">PRU frais inclus. Réalisé depuis le départ : ${SYMS.map((s) => `${lab(s)} ${seur(R.pos[s].realized)}`).join(", ")}.</p>`;
    $("jPos").innerHTML = h;
  }

  let OC = null;   // cycle issu des mouvements dont les ordres sont affichés : id du premier ordre
  let HE = null;   // cycle historique en cours d'édition : index dans J.hist, "new" ou null
  function cycleEditor(c) {
    const v = (x) => esc(x ?? "");
    return `<li><div class="jform jedit" id="jHE">
      <div class="jchips">${LEV.map((x) => `<button class="chip" data-hs="${x}" aria-pressed="${c.s === x}">${x}</button>`).join("")}</div>
      <div class="jrow"><label class="jf"><span>IN le</span><input type="date" id="hIn" value="${v(c.in)}"></label>
      <label class="jf"><span>OUT le</span><input type="date" id="hOut" value="${v(c.out)}"></label></div>
      <div class="jrow"><label class="jf"><span>Versé dans la cagnotte (€)</span><input id="hPaid" inputmode="decimal" value="${v(c.paid)}"></label>
      <label class="jf"><span>Sortie (€)</span><input id="hOutv" inputmode="decimal" value="${v(c.outv)}"></label></div>
      <label class="jf"><span>Frais de sortie (€, facultatif)</span><input id="hFees" inputmode="decimal" value="${v(c.fees)}"></label>
      <p class="jmsg" id="hMsg"></p>
      <button class="primary" data-hact="save">Enregistrer le cycle</button>
      <div class="jrow"><button class="secondary" data-hact="cancel">Annuler</button>${HE === "new" ? "" : `<button class="secondary jdanger" data-hact="del">Supprimer</button>`}</div>
    </div></li>`;
  }
  function renderCycles(R) {
    const rows = [];
    J.hist.forEach((c, i) => rows.push({ hi: i, s: c.s, in: c.in, out: c.out, a: c.paid, b: c.outv, pnl: c.outv - c.paid, pc: (c.outv / c.paid - 1) * 100, fees: c.fees, src: "notes" }));
    for (const c of R.cycles) rows.push({ s: c.s, in: c.in, out: c.out, a: c.invested, b: c.proceeds, pnl: c.pnl, pc: c.pnl / c.invested * 100, fees: c.fees, src: "journal", ids: c.ids });
    for (const s of LEV) {
      const P = R.pos[s];
      if (P.open && P.qty) rows.push({ s, in: P.open.in, out: null, a: P.open.invested - P.open.proceeds, b: P.value, pnl: P.value - (P.open.invested - P.open.proceeds), pc: (P.value / (P.open.invested - P.open.proceeds) - 1) * 100, fees: P.open.fees, src: "en cours", ids: P.open.ids });
    }
    rows.sort((x, y) => (x.in < y.in ? 1 : -1));
    let h = HE === "new" ? cycleEditor({ s: "CL2" }) : "";
    h += rows.map((r) => {
      if (r.hi != null && r.hi === HE) return cycleEditor(J.hist[r.hi]);
      const btn = r.hi != null ? `<button class="jdel" data-hedit="${r.hi}" aria-label="Modifier ce cycle">${PENCIL}</button>`
        : `<button class="jdel" data-orders="${r.ids[0]}" aria-label="Modifier les ordres de ce cycle" aria-expanded="${OC === r.ids[0]}">${PENCIL}</button>`;
      const orders = r.ids && OC === r.ids[0] ? r.ids.map((id) => J.entries.find((x) => x.id === id)).map((e) =>
        `<div class="jmv"><span>${fdate(e.d)} · ${moveText(e)}${e.id === r.ids[0] || e.t === "sell" ? `<div class="when" data-tm="${e.id}"></div>` : ""}</span><button class="jdel" data-edit="${e.id}" aria-label="Modifier cet ordre">${PENCIL}</button></div>`).join("") : "";
      return `<li><div class="jmv"><span><b>${r.s}</b> IN ${fdate(r.in)} → ${r.out ? "OUT " + fdate(r.out) : "<em>en cours</em>"} <span class="${cls(r.pnl)}">${seur(r.pnl)} (${pct(r.pc)})</span>` +
        `<div class="when">${r.src === "notes" ? "Versé dans la cagnotte" : r.out ? "Investi" : "Investi net"} ${eur(r.a)} → ${r.out ? "sortie" : "valeur"} ${eur(r.b)}${r.fees ? `, frais ${eur(r.fees)}` : ""}${r.src === "notes" ? " · saisi à la main" : ""}</div></span>${btn}</div>${orders}</li>`;
    }).join("");
    $("jCycles").innerHTML = h || `<li class="when">Aucun cycle pour l’instant.</li>`;
    // Written straight into the elements of this rendering: a later one cannot receive these sentences.
    for (const el of $("jCycles").querySelectorAll("[data-tm]")) {
      const e = J.entries.find((x) => x.id === Number(el.dataset.tm));
      timingText(e).then((t) => { el.textContent = t; });
    }
  }
  $("jCycles").addEventListener("click", (e) => {
    const ed = e.target.closest("[data-hedit]");
    if (ed) { HE = Number(ed.dataset.hedit); render(); return; }
    const od = e.target.closest("[data-orders]");
    if (od) { const id = Number(od.dataset.orders); OC = OC === id ? null : id; render(); return; }
    const mv = e.target.closest("[data-edit]");
    if (mv) { startEdit(Number(mv.dataset.edit)); return; }
    const hs = e.target.closest("[data-hs]");
    if (hs) { document.querySelectorAll("#jHE [data-hs]").forEach((b) => b.setAttribute("aria-pressed", b === hs)); return; }
    const act = e.target.closest("[data-hact]"); if (!act) return;
    const k = act.dataset.hact;
    if (k === "cancel") { HE = null; render(); return; }
    if (k === "del") {
      if (!confirm("Supprimer ce cycle ?")) return;
      J.hist.splice(HE, 1); HE = null; save(); render(); return;
    }
    const sel = document.querySelector('#jHE [data-hs][aria-pressed="true"]');
    const c = { s: sel ? sel.dataset.hs : "CL2", in: $("hIn").value, out: $("hOut").value, paid: num($("hPaid").value), outv: num($("hOutv").value) };
    const fees = num($("hFees").value);
    const err = !c.in || !c.out ? "Dates IN et OUT obligatoires." : c.out < c.in ? "La date OUT est avant la date IN."
      : !(c.paid > 0) ? "Montant versé manquant." : !(c.outv >= 0) ? "Montant de sortie manquant." : Number.isNaN(fees) || fees < 0 ? "Frais invalides." : "";
    if (err) { $("hMsg").textContent = err; return; }
    if (fees) c.fees = fees;
    if (HE === "new") J.hist.push(c); else J.hist[HE] = c;
    HE = null; save(); render();
  });
  $("jAddCycle").addEventListener("click", () => { HE = "new"; render(); $("jCycles").scrollIntoView({ block: "start", behavior: "smooth" }); });

  const moveText = (e) => (e.t === "dep" ? `Versement ${POT_NAME[e.pot]} <b>${eur(e.a)}</b>`
    : `${e.t === "buy" ? "Achat" : "Vente"} <b>${fmt(e.q, qdp(e.s))} ${esc(lab(e.s))}</b> @ ${fmt(e.p, 3)}${e.f ? `, frais ${eur(e.f)}` : ""} = ${eur(e.q * e.p + (e.t === "buy" ? 1 : -1) * (e.f || 0))}`);
  function renderMoves(R) {
    const list = [...R.list].reverse(), k = list.findIndex(isPast);
    const row = (e) => `<li><div class="jmv"><span>${fdate(e.d)} · ${moveText(e).replace(/^(Achat|Vente)/, (w) => `<span class="${w === "Achat" ? "up" : "down"}">${w}</span>`)}</span>` +
      `<span class="jbtns"><button class="jdel" data-edit="${e.id}" aria-label="Modifier ce mouvement">${PENCIL}</button>` +
      `<button class="jdel" data-del="${e.id}" aria-label="Supprimer ce mouvement">×</button></span></div></li>`;
    $("jMoves").innerHTML = list.map((e, i) =>
      (i === k ? `<li class="when">Historique jusqu’au ${fdate(J.start.date)}, déjà compté dans tes positions :</li>` : "") + row(e)).join("")
      || `<li class="when">Aucun mouvement.</li>`;
  }
  /* Plain sentence on when a cycle was entered or left compared with its signal. Beyond 20 sessions
     the price gap says nothing about the delay any more: no amount is given. */
  async function timingText(e) {
    const tm = await tradeTiming(e); if (!tm) return "";
    const buy = e.t === "buy", did = buy ? "Acheté" : "Vendu", sig = `signal du ${fdate(tm.sigDate)}`;
    if (tm.against) return `${did} sans signal ${buy ? "d’achat" : "de vente"}.`;
    if (tm.ref == null) return "";
    if (tm.delay === 0) return `${did} dès la première séance possible (${sig}).`;
    if (tm.delay > 20) return `${did} bien après le ${sig}.`;
    const gap = eur(Math.abs(tm.cost)), eff = buy ? (tm.cost > 0 ? "payés en plus" : "économisés") : (tm.cost > 0 ? "reçus en moins" : "reçus en plus");
    return `${did} ${tm.delay} séance${tm.delay > 1 ? "s" : ""} trop tard (${sig}) : ${gap} ${eff}.`;
  }
  /* Foldable sections, remembered on this phone. */
  for (const id of ["jCyclesBox", "jMovesBox"]) {
    const box = $(id); box.open = !!store.get("jopen", {})[id];
    box.addEventListener("toggle", () => store.set("jopen", { ...store.get("jopen", {}), [id]: box.open }));
  }

  /* ---------- Entry form ---------- */
  const F = { t: "buy", s: "CL2", pot: "lev", pxEdited: false, edit: null };
  function startEdit(id) {
    const e = J.entries.find((x) => x.id === id); if (!e) return;
    F.edit = id; F.t = e.t;
    if (e.t === "dep") { F.pot = e.pot; $("jAmt").value = e.a; }
    else { F.s = e.s; $("jQty").value = e.q; $("jPx").value = e.p; $("jFee").value = e.f || ""; F.pxEdited = true; }
    $("jDate").value = e.d;
    renderForm();
    $("jType").closest(".card").scrollIntoView({ block: "start", behavior: "smooth" });
  }
  function endEdit() {
    F.edit = null; F.pxEdited = false;
    $("jQty").value = ""; $("jFee").value = ""; $("jAmt").value = ""; $("jDate").value = today();
    renderForm();
  }
  function renderForm() {
    document.querySelectorAll("#jType [data-t]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.t === F.t));
    const dep = F.t === "dep";
    $("jSyms").innerHTML = dep
      ? POTS.map((k) => `<button class="chip" data-pot="${k}" aria-pressed="${F.pot === k}">${POT_NAME[k]}</button>`).join("")
      : SYMS.map((s) => `<button class="chip" data-s="${s}" aria-pressed="${F.s === s}">${esc(lab(s))}</button>`).join("");
    $("jQty").setAttribute("inputmode", FRAC.has(F.s) && !dep ? "decimal" : "numeric");
    $("jTradeF").hidden = dep; $("jDepF").hidden = !dep;
    $("jAdd").textContent = F.edit ? "Mettre à jour le mouvement" : "Enregistrer";
    $("jCancel").hidden = !F.edit;
    $("jFormTitle").textContent = F.edit ? "Modifier un mouvement" : "Saisir un mouvement";
    if (dep && !F.edit && !$("jAmt").value && J.cfg.monthly[F.pot]) $("jAmt").value = J.cfg.monthly[F.pot];
    if (!dep) fillPrice();
    formPreview();
  }
  async function fillPrice() {
    const d = $("jDate").value || today(), rows = await rowsOf(F.s), k = barAt(rows, d);
    if (k < 0) { $("jPxHint").textContent = "Pas de cours pour cette date, saisis le prix."; return; }
    $("jPxHint").textContent = `Clôture ${lab(F.s)} du ${fdate(rows[k][0])} : ${fmt(rows[k][4], dpOf(F.s))}` + (rows[k][0] !== d ? " (séance précédente)" : "");
    if (!F.pxEdited) $("jPx").value = rows[k][4];
    formPreview();
  }
  function formPreview() {
    const el = $("jPrev"); if (!el) return;
    if (F.t === "dep") { const a = num($("jAmt").value); el.textContent = a ? `Cagnotte ${POT_NAME[F.pot]} +${eur(a)}` : ""; return; }
    const q = num($("jQty").value), p = num($("jPx").value), f = num($("jFee").value) || 0;
    if (!q || !p) { el.textContent = ""; return; }
    const R = computeWithout(F.edit), pot = POT_OF[F.s], tot = q * p + (F.t === "buy" ? f : -f);
    const cashAfter = R.pots[pot].cash + (F.t === "buy" ? -tot : tot);
    el.innerHTML = `${F.t === "buy" ? "Coût" : "Produit net"} ${eur(tot)} · cash ${POT_NAME[pot]} après : <span class="${cashAfter < 0 ? "down" : ""}">${eur(cashAfter)}</span>` +
      (f ? ` · frais ${fmt(f / (q * p) * 100, 2)} %` : ` · frais estimés ${fmt(J.cfg.feePct, 2)} % ≈ ${eur(q * p * J.cfg.feePct / 100)}`);
  }
  /* Calculs sans le mouvement en cours de modification. */
  function computeWithout(id) {
    if (!id) return compute();
    const keep = J.entries; J.entries = keep.filter((x) => x.id !== id);
    try { return compute(); } finally { J.entries = keep; }
  }
  /* A sale is checked against the shares held on its own date, not today's: past orders can be entered
     in any order. Returns the new inconsistency caused by this movement, or "". */
  function oversold(ne) {
    const count = (R) => R.errors.filter((x) => x.includes(" : vente de "));
    const before = count(computeWithout(F.edit)), keep = J.entries;
    J.entries = keep.filter((x) => x.id !== ne.id).concat(ne);
    try { return count(compute()).find((x) => !before.includes(x)) || ""; } finally { J.entries = keep; }
  }
  function addEntry() {
    const d = $("jDate").value || today(), msg = $("jMsg");
    const id = F.edit || J.entries.reduce((a, e) => Math.max(a, e.id), 0) + 1;
    let ne;
    if (F.t === "dep") {
      const a = num($("jAmt").value);
      if (!(a > 0)) { msg.textContent = "Montant manquant."; return; }
      ne = { id, d, t: "dep", pot: F.pot, a: Math.round(a * 100) / 100 };
      if (!F.edit) J.cfg.monthly[F.pot] = a;
    } else {
      const q = num($("jQty").value), p = num($("jPx").value), f = num($("jFee").value) || 0;
      if (!(q > 0) || (!FRAC.has(F.s) && !Number.isInteger(q))) { msg.textContent = "Nombre de parts manquant ou non entier."; return; }
      if (!(p > 0)) { msg.textContent = "Prix manquant."; return; }
      if (!(f >= 0)) { msg.textContent = "Frais invalides."; return; }
      ne = { id, d, t: F.t, s: F.s, q, p, f: Math.round(f * 100) / 100 };
      const bad = oversold(ne);
      if (bad) { msg.textContent = bad; return; }
    }
    const wasEdit = !!F.edit;
    J.entries = J.entries.filter((x) => x.id !== id); J.entries.push(ne);
    save();
    const done = wasEdit ? "Mouvement modifié." : "Enregistré.";
    msg.textContent = done; setTimeout(() => { if (msg.textContent === done) msg.textContent = ""; }, 2000);
    endEdit(); render();
  }

  /* ---------- Settings, backup, deletion ---------- */
  const SET = [
    ["start.date", "Date du point de départ (situation en fin de journée)", "date"],
    ["start.pos.PE500.qty", "PE500 : parts détenues au départ"],
    ["start.pos.PE500.pru", "PE500 : PRU au départ (€)"],
    ["start.dca.paid", "DCA : total versé au départ (€)"],
    ["start.dca.cash", "DCA : cash au départ (€)"],
    ["start.lev.paid", "Levier : total versé au départ (€)"],
    ["start.lev.cash", "Levier : cash au départ (€)"],
    ["start.pos.500.qty", "PER : parts du fonds 500 au départ"],
    ["start.pos.500.pru", "PER : PRU au départ (€)"],
    ["start.per.paid", "PER : total versé au départ (€)"],
    ["start.per.cash", "PER : cash / fonds euro au départ (€)"],
    ["cfg.levTarget", "Appliquer une cible levier sur le total", "bool"],
    ["cfg.levShare", "Cible levier, % du total (si appliquée)"],
    ["cfg.cl2Split", "Part CL2 dans le levier, %"],
    ["cfg.filt.CL2", "CL2 : filtre du signal (sur son indice)", "filt"],
    ["cfg.filt.LQQ", "LQQ : filtre du signal (sur son indice)", "filt"],
    ["cfg.feePct", "Frais estimés, % par ordre"],
    ["cfg.monthly.dca", "Versement mensuel DCA (€)"],
    ["cfg.monthly.lev", "Versement mensuel levier (€)"],
    ["cfg.monthly.per", "Versement mensuel PER (€)"],
    ["cfg.perInDca", "Compter le PER dans la cible DCA", "bool"],
  ];
  const getP = (path) => path.split(".").reduce((o, k) => (o == null ? o : o[k]), J);
  const setP = (path, v) => { const ks = path.split("."), last = ks.pop(); ks.reduce((o, k) => (o[k] = o[k] || {}), J)[last] = v; };
  function renderSettings() {
    if (document.activeElement && document.activeElement.closest("#jSet")) return;
    $("jSet").innerHTML = SET.map(([p, l, t]) => t === "bool"
      ? `<label class="jf jck"><input type="checkbox" data-p="${p}" ${getP(p) ? "checked" : ""}><span>${esc(l)}</span></label>`
      : t === "filt"
      ? `<label class="jf"><span>${esc(l)}</span><select data-p="${p}">${Object.keys(FCOL).map((f) => `<option value="${f}" ${getP(p) === f ? "selected" : ""}>${FLAB[f]}</option>`).join("")}</select></label>`
      : `<label class="jf"><span>${esc(l)}</span><input data-p="${p}" ${t === "date" ? 'type="date"' : 'inputmode="decimal"'} value="${esc(getP(p) ?? "")}"></label>`).join("");
  }
  $("jSet").addEventListener("change", (e) => {
    const i = e.target.closest("[data-p]"); if (!i) return;
    const v = i.type === "date" || i.tagName === "SELECT" ? i.value : i.type === "checkbox" ? i.checked : num(i.value);
    if (Number.isNaN(v)) { i.value = getP(i.dataset.p) ?? ""; return; }
    setP(i.dataset.p, v); save(); render();
  });
  $("jExport").addEventListener("click", async () => {
    const name = `TradingChart_Journal_${today()}.json`, text = JSON.stringify(J, null, 1);
    const file = new File([text], name, { type: "application/json" });
    try { if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; } } catch (e) { if (e.name === "AbortError") return; }
    const a = document.createElement("a"); a.href = URL.createObjectURL(file); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  });
  $("jImport").addEventListener("click", () => $("jFile").click());
  $("jFile").addEventListener("change", async (e) => {
    const f = e.target.files[0]; e.target.value = ""; if (!f) return;
    try {
      const d = JSON.parse(await f.text());
      if (d.v !== 1 || !Array.isArray(d.entries) || !d.start || !d.cfg) throw new Error("format");
      if (!confirm("Remplacer le journal de ce téléphone par celui du fichier ?")) return;
      J = normalize(d); save(); render(); renderForm();
    } catch (err) { alert("Fichier non reconnu : ce n’est pas une sauvegarde du journal."); }
  });
  $("jWipe").addEventListener("click", () => {
    if (!confirm("Effacer tout le journal de ce téléphone ? Exporte une sauvegarde avant si besoin.")) return;
    store.del(KEY); J = seed(); save(); render(); renderForm();
  });

  /* ---------- Events ---------- */
  $("jType").addEventListener("click", (e) => { const b = e.target.closest("[data-t]"); if (!b) return; F.t = b.dataset.t; renderForm(); });
  $("jSyms").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.s && b.dataset.s !== F.s) { F.s = b.dataset.s; F.pxEdited = false; }
    if (b.dataset.pot) { F.pot = b.dataset.pot; $("jAmt").value = J.cfg.monthly[F.pot] || ""; }
    renderForm();
  });
  // The close of the day is only a suggestion: a price typed by hand is never replaced.
  $("jDate").addEventListener("change", () => (F.t === "dep" ? formPreview() : fillPrice()));
  $("jPx").addEventListener("input", () => { F.pxEdited = $("jPx").value.trim() !== ""; formPreview(); });
  for (const id of ["jQty", "jFee", "jAmt"]) $(id).addEventListener("input", formPreview);
  $("jAdd").addEventListener("click", addEntry);
  $("jCancel").addEventListener("click", endEdit);
  $("jMoves").addEventListener("click", (e) => {
    const ed = e.target.closest("[data-edit]");
    if (ed) { startEdit(Number(ed.dataset.edit)); return; }
    const b = e.target.closest("[data-del]"); if (!b) return;
    if (!confirm("Supprimer ce mouvement ?")) return;
    const did = Number(b.dataset.del);
    J.entries = J.entries.filter((x) => x.id !== did); if (F.edit === did) endEdit(); save(); render();
  });

  let ready = false;
  window.renderJournal = function () {
    if (!ready) { $("jDate").value = today(); ready = true; }
    render(); renderForm();
  };
  // The page may have routed to #journal before this file finished loading.
  if (location.hash === "#journal" && state.meta) window.renderJournal();
})();
