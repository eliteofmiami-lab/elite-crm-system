"use client";
import { useMemo, useState } from "react";
import { supabase } from "../lib/supabaseClient";

const CHIP = {
  callback: { cls: "hot", label: "Hot" },
  first_touch: { cls: "hot", label: "First contact" },
  quote_followup: { cls: "quote", label: "Quote" },
  confirm_appt: { cls: "appt", label: "Appointment" },
  nice_to_talk: { cls: "quote", label: "Approve" },
};
// prioridade dentro da camada 2: first_touch SEMPRE acima (regra do Rafael)
// REGRAS DO MOTOR §1: posição = CAMADA → GATILHO → SCORE → antiguidade.
// Gatilho L1 (ordem fixa §2): bonus guard crítico > lead novo > inbound perdida >
// respondeu/pediu ligação > 80+ chegando nas 24h. Gatilho L2 (§3): bloco da manhã
// (confirmações até 11h) > sem primeira tentativa > follow-up na hora > quotes/wrap-ups.
function triggerRank(c) {
  const t = (c.title || "");
  if (c.layer === 1) {
    if (t.includes("BONUS GUARD")) return 0;
    if (c.type === "new_lead" || t.includes("NEW LEAD")) return 1;
    if (t.includes("MISSED CALL")) return 2;
    if (t.includes("replied") || t.includes("asked for a call")) return 3;
    if (t.includes("orphan")) return 4;
    return 3;
  }
  if (c.layer === 2) {
    if (c.type === "confirm_appt") return new Date().getHours() < 11 ? 0 : 2.5;
    if (c.type === "first_touch") return 1;
    if (c.type === "follow_up") return 2;
    if (c.type === "quote_followup") return 3;
    return 4;
  }
  return 0;
}
function chipFor(c) {
  if (CHIP[c.type]) return CHIP[c.type];
  const t = (c.title || "") + " " + (c.why || "");
  if (t.includes("HOT LEADS")) return { cls: "hot", label: "Hot" };
  if (t.includes("New Lead")) return { cls: "new", label: "New lead" };
  return { cls: "cold", label: "Cold" };
}
function fmtDur(from) {
  const m = Math.max(0, Math.floor((Date.now() - new Date(from).getTime()) / 60000));
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function Snooze({ card, reload }) {
  const [reason, setReason] = useState("");
  const [chip, setChip] = useState("");
  const CHIPS = ["Client asked for later", "Waiting on info", "Line busy / no channel", "Other"];
  async function send() {
    const txt = [chip, reason].filter(Boolean).join(" — ");
    if (!txt) return;
    const back = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    await supabase.from("cards").update({
      status: "snoozed", snooze_reason: txt, due_at: back,
    }).eq("id", card.id);
    reload();
  }
  return (
    <div className="snooze">
      <div className="sl">Tell the system why — it will reschedule this task and learn from the reason:</div>
      <div className="rchips">
        {CHIPS.map((c) => (
          <span key={c} className={`rchip${chip === c ? " sel" : ""}`} onClick={() => setChip(c)}>{c}</span>
        ))}
      </div>
      <input placeholder="e.g. John texted asking me to call after 3 PM"
        value={reason} onChange={(e) => setReason(e.target.value)} />
      <button className="btn primary sm" onClick={send}>Send &amp; reschedule</button>
    </div>
  );
}

function LogCall({ card, userEmail, reload }) {
  const [f, setF] = useState({ outcome: "", make: "", model: "", year: "", momento: "",
    arrival: "", garaged: "", interest: "", keep_or_trade: "", seen_other_quotes: "",
    other_quotes_detail: "", lost_reason: "", motivation: "", service_interest: "", prices: "", hook: "",
    next_step: "", next_date: "", notes: "" });
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(null);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  async function save() {
    setSaving(true);
    // 1) registro no banco (fonte da verdade; entrada manual VENCE o cérebro)
    const { data: rows } = await supabase.from("manual_logs").insert({
      contact_id: card.contact_id, card_id: card.id, fields: f, logged_by: userEmail,
    }).select();
    const row = rows && rows[0];
    // 2) write-through imediato via API (se o servidor tiver a credencial GHL)
    let instant = false;
    try {
      const { data: s } = await supabase.auth.getSession();
      const res = await fetch("/api/log-call", {
        method: "POST",
        headers: { "Content-Type": "application/json",
                   Authorization: `Bearer ${s.session.access_token}` },
        body: JSON.stringify({ contact_id: card.contact_id, fields: f }),
      });
      instant = res.ok;
      if (instant && row) {
        await supabase.from("manual_logs").update({
          status: "synced", synced_at: new Date().toISOString() }).eq("id", row.id);
      }
    } catch (_) { /* fallback: worker sincroniza em ≤5 min */ }
    if (f.service_interest) {
      await supabase.from("interest_history").insert({
        contact_id: card.contact_id, interest: f.service_interest,
        source: "manual", set_by: userEmail });
    }
    // spec 8.1/A7.2: wrap-up SÓ na PRIMEIRA call atendida do lead
    const { data: prevWrap } = await supabase.from("cards").select("id")
      .eq("contact_id", card.contact_id).in("status", ["done"])
      .eq("closed_by", "manual-quote").not("draft_message", "is", null).limit(1);
    const firstAnswered = !(prevWrap && prevWrap.length);
    if ((f.outcome || "").startsWith("Answered — good") && firstAnswered) {
      const nome = (card.title || "").split("—").pop().split("(")[0].trim().split(" ")[0] || "there";
      const draft = `Great talking to you, ${nome}!` +
        (f.hook ? ` ${f.hook.replace(/\.$/, "")} — noted!` : "") +
        (f.next_step === "Send quote" ? " I'll get your quote over shortly as promised."
          : f.next_step === "Book appointment" ? " Looking forward to seeing you at the shop."
          : f.next_date ? ` I'll follow up as we discussed.` : "") +
        " — Elite Premium Detailing";
      await supabase.from("cards").update({ status: "wrapup", draft_message: draft }).eq("id", card.id);
    }
    setSaving(false);
    setSaved(instant ? "Saved to GHL ✓" : "Saved — syncing to GHL (≤5 min)");
    reload();
  }
  const sel = { width: "100%", border: "1px solid var(--line)", borderRadius: 8,
    padding: "9px 11px", font: "400 13px Inter,system-ui,sans-serif", color: "var(--ink)",
    background: "var(--card)", marginBottom: 8 };
  return (
    <div className="snooze" style={{ marginTop: 10 }}>
      <div className="sl"><b>Log call details</b> — what you type here wins over the AI; it only fills the blanks.</div>
      <select style={sel} value={f.outcome} onChange={set("outcome")}>
        <option value="">Outcome…</option>
        <option>Answered — good talk</option><option>Answered — not interested</option>
        <option>No answer</option><option>Voicemail left</option><option>Wrong number</option>
      </select>
      <div style={{ display: "flex", gap: 8 }}>
        <input style={sel} placeholder="Make" value={f.make} onChange={set("make")} />
        <input style={sel} placeholder="Model" value={f.model} onChange={set("model")} />
        <input style={sel} placeholder="Year" value={f.year} onChange={set("year")} />
      </div>
      <select style={sel} value={f.momento} onChange={set("momento")}>
        <option value="">Car timing…</option>
        <option>Just delivered / brand new</option><option>Arriving soon</option>
        <option>Bought under 3 months ago</option><option>3–6 months</option>
        <option>6–12 months</option><option>Over a year</option><option>Unknown</option>
      </select>
      {f.momento === "Arriving soon" && (
        <input style={sel} placeholder="When does the car arrive? (date or window)"
          value={f.arrival} onChange={set("arrival")} />
      )}
      <select style={sel} value={f.garaged} onChange={set("garaged")}>
        <option value="">Garaged or street?…</option>
        <option>Garage</option><option>Street</option><option>Covered / carport</option>
      </select>
      <select style={sel} value={f.interest} onChange={set("interest")}>
        <option value="">Interest level…</option>
        <option>Hot — ready to move</option><option>Warm — interested, needs follow-up</option>
        <option>Just exploring</option><option>Not interested</option>
      </select>
      {/* A7.1b: enum FIXO — Leasing alimenta o ângulo de PPF vs. taxas de devolução */}
      <select style={sel} value={f.keep_or_trade} onChange={set("keep_or_trade")}>
        <option value="">Keeping or trading the car?…</option>
        <option>Leasing</option><option>Trade in 2–3 years</option>
        <option>Keeping for about 5 years</option><option>Keeping for more than 5 years</option>
      </select>
      {f.keep_or_trade === "Leasing" && (
        <div className="sl" style={{ color: "#067647" }}>
          💡 Lease angle: PPF protects against lease-return charges — wear &amp; tear fees usually cost more than the film.
        </div>
      )}
      <input style={sel} placeholder="Main motivation (why now? what do they care about?)"
        value={f.motivation} onChange={set("motivation")} />
      {/* A9.1: interesse vivo — manual VENCE o cérebro */}
      <select style={sel} value={f.service_interest} onChange={set("service_interest")}>
        <option value="">Service they&apos;re looking for…</option>
        <option>Full front PPF</option><option>Partial front PPF</option>
        <option>Full body PPF</option><option>Track pack PPF</option>
        <option>Color change PPF</option><option>Vinyl wrap</option>
        <option>Ceramic coating</option><option>Paint correction</option>
        <option>Window tint</option><option>Other</option>
      </select>
      <select style={sel} value={f.seen_other_quotes} onChange={set("seen_other_quotes")}>
        <option value="">Seen other quotes?…</option>
        <option>No — we are the first</option><option>Yes — shopping around</option>
      </select>
      {f.seen_other_quotes.startsWith("Yes") && (
        <textarea style={{ ...sel, minHeight: 60 }} value={f.other_quotes_detail}
          onChange={set("other_quotes_detail")}
          placeholder="What did they quote? Shop, service, exact price and what was included — full sentences help the next call." />
      )}
      {f.interest === "Not interested" && (
        <>
          <select style={sel} value={f.lost_reason} onChange={set("lost_reason")}>
            <option value="">Lost reason… (moves the lead to Lost)</option>
            <option>Price too high</option>
            <option>Bad timing — try later</option>
            <option>Bought elsewhere</option>
            <option>Sold / returned the car</option>
            <option>Spam</option>
            <option>Wrong number</option>
            <option>Other</option>
          </select>
          <div className="sl">Price/timing stay eligible for cold calls later · bought elsewhere / sold / spam / wrong number are terminal (never called again).</div>
        </>
      )}
      <input style={sel} placeholder="Prices discussed (e.g. Full front PPF $2,200)"
        value={f.prices} onChange={set("prices")} />
      {/* A13: cupom de $200 — alçada do Eugene p/ travar a visita; todo uso registrado */}
      <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
        <input type="checkbox" checked={!!f.coupon_offered}
          onChange={(e) => setF({ ...f, coupon_offered: e.target.checked })} />
        Offered the <b>$200 booking coupon</b> (logged — shows on Rafael&apos;s briefing)
      </label>
      <input style={sel} placeholder="Personal note / hook (e.g. daughter's birthday trip, back Wednesday)"
        value={f.hook} onChange={set("hook")} />
      <div style={{ display: "flex", gap: 8 }}>
        <select style={sel} value={f.next_step} onChange={set("next_step")}>
          <option value="">Next step…</option>
          <option>Follow up</option><option>Send quote</option>
          <option>Book appointment</option><option>None</option>
        </select>
        <input style={sel} type="datetime-local" value={f.next_date} onChange={set("next_date")} />
      </div>
      <input style={sel} placeholder="Anything else worth remembering"
        value={f.notes} onChange={set("notes")} />
      <button className="btn primary sm" onClick={save} disabled={saving}>
        {saving ? "Saving…" : "Save call log"}
      </button>
      {saved && <span style={{ marginLeft: 10, fontSize: 12.5, color: "#067647", fontWeight: 600 }}>{saved}</span>}
    </div>
  );
}

const TIER_KEYWORDS = {
  Large: ["escalade","suburban","tahoe","yukon","expedition","navigator","silverado","sierra",
          "f150","f-150","f250","ram","tundra","sprinter","g63","gle","gls","x7","range rover",
          "hummer","cybertruck","r1s","r1t","palisade","telluride","sequoia","armada","raptor","denali","cayenne","x6","q7","q8"],
  Medium: ["model y","model x","macan","x5","rsq8","urus","levante",
           "gv80","gv70","xt5","lyriq","highlander","4runner","grand cherokee","wrangler",
           "explorer","bronco","santa fe","sorento","rx350","rx 350","gx550","defender","bentayga","cullinan"],
  Compact: ["miata","mini","golf","gti","civic","corolla","elantra","jetta","kona","venue",
            "hr-v","hrv","crosstrek","fiat","500","smart","spark","rio","yaris","bolt"],
};
const YEAR_LARGE = { minYear: 2026, keywords: ["macan","x5"] }; // geração nova é maior → Large (mesma regra do site)
function tierFor(c) {
  const t = ((c.title || "") + " " + (c.why || "")).toLowerCase();
  const yrs = (t.match(/\b20[2-9][0-9]\b/g) || []).map(Number);
  if (yrs.length && Math.max(...yrs) >= YEAR_LARGE.minYear) {
    const toks = " " + t.replace(/[^a-z0-9 ]/g, " ") + " ";
    if (YEAR_LARGE.keywords.some((k) => toks.includes(" " + k + " "))) return "Large";
  }
  for (const [tier, kws] of Object.entries(TIER_KEYWORDS)) {
    if (kws.some((k) => t.includes(k))) return tier;
  }
  return null; // porte desconhecido → tabela geral, nunca chutar
}
function priceVal(row, tier) {
  if (row.flat != null) return `$${row.flat}`;
  if (row.from != null) return `from $${row.from}`;
  if (tier && row[tier] != null) return `$${row[tier]}`;
  return null;
}

function PriceHint({ c, prices }) {
  // A9.2: preços PELO INTERESSE do lead, no tier do carro. Nunca em card com quote real.
  if (!prices || !prices.matrix || (c.how && c.how.quote)) return null;
  const interest = ((c.how && c.how.interest) || {}).value || "";
  const il = interest.toLowerCase();
  // A9.3: serviço de quote customizada → nunca preço de tabela
  if ((prices.custom_quote_services || []).some((s) => il.includes(s.toLowerCase()))) {
    return (
      <div className="dsec">
        <div className="dl">Pricing</div>
        <p>{prices._custom_quote_msg || "Custom-quote service — priced per project. Check the Urable quote or escalate to Rafael."}</p>
      </div>
    );
  }
  const tier = tierFor(c);
  const labels = prices._labels || {};
  // linhas do serviço de interesse
  let keys = [];
  if (il) {
    for (const [kw, ks] of Object.entries(prices._interest_map || {})) {
      if (il.includes(kw)) { keys = ks; break; }
    }
  }
  // A9.1: classe starting_price (wraps / color change) → "starting at" + jogada da visita
  const startKeys = keys.filter((k) => (prices.starting || {})[k]);
  if (startKeys.length) {
    const k = startKeys[0];
    const row = prices.starting[k];
    const v = tier && row[tier] != null ? `$${row[tier].toLocaleString()}`
      : spanFor(row, prices._tiers);
    const play = (prices._visit_play && prices._visit_play.wrap) || [];
    return (
      <div className="dsec">
        <div className="dl">{labels[k] || k} — starting price{tier ? ` · ${tier}` : " (tier unknown)"}</div>
        <p><b>Starting at {v}</b>{row.note ? ` — ${row.note}` : ""}</p>
        {play.map((s, i) => <p key={i} className="meta">• {s}</p>)}
      </div>
    );
  }
  if (keys.length) {
    const onlyAsk = new Set(prices.mention_only_if_asked || []);
    const rows = keys.map((k) => [
      (labels[k] || k) + (onlyAsk.has(k) ? " (only if asked)" : ""),
      tier ? priceVal(prices.matrix[k] || {}, tier)
           : spanFor(prices.matrix[k] || {}, prices._tiers)]).filter(([, v]) => v);
    if (rows.length) {
      return (
        <div className="dsec">
          <div className="dl">Prices for their interest{tier ? ` · tier: ${tier}` : " (general — tier unknown)"}</div>
          <p>{rows.map(([s, v]) => `${s} — ${String(v).startsWith("from") ? v : `starts at ${v}`}`).join(" · ")}</p>
          <p className="meta">Every number is a <b>starting price</b> — “we lock the exact number when you’re here.” Close the visit.</p>
        </div>
      );
    }
  }
  // interesse indefinido → pergunta de abertura + Price sheet
  return (
    <div className="dsec">
      <div className="dl">Service interest unknown</div>
      <p>Open with: <b>&ldquo;What are you looking to get done on the car — protection, coating or tint?&rdquo;</b> Then use the 💲 Price sheet (top bar) for exact numbers.</p>
    </div>
  );
}
function spanFor(row, tiers) {
  if (row.flat != null) return `$${row.flat}`;
  if (row.from != null) return `from $${row.from}`;
  const vs = (tiers || []).map((t) => row[t]).filter((v) => v != null);
  return vs.length ? `$${Math.min(...vs)}–$${Math.max(...vs)}` : null;
}

function QuoteBlock({ c }) {
  // spec 6.1: card de quote mostra A QUOTE REAL como bloco principal
  const q = (c.how && c.how.quote) || {};
  const sent = q.sent_date ? new Date(q.sent_date).toLocaleDateString("en-US",
    { month: "short", day: "numeric" }) : null;
  if (!q.link && !(q.items && q.items.length)) {
    const created = new Date(c.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
    return (
      <div className="dsec">
        <div className="dl">The quote</div>
        <p>Quote sent {sent || `by ${created}`} — details pending analysis.
          <b> Open the conversation to review before calling.</b></p>
      </div>
    );
  }
  return (
    <div className="dsec">
      <div className="dl">The quote (what THIS client received)</div>
      {(q.items || []).map((it, i) => (
        <p key={i}><b>{it.servico || it.service}</b>{it.escopo ? ` · ${it.escopo}` : ""} — <b>{it.valor || it.value}</b></p>
      ))}
      <p className="meta">
        {sent ? `Sent ${sent}` : ""}{q.sentiment ? ` · call sentiment: ${q.sentiment}` : ""}
      </p>
      {q.link && (
        <span className="exh">
          <a href={q.link} target="_blank" rel="noreferrer"
            style={{ color: "inherit", textDecoration: "none" }}>
            Review the quote ↗ {q.link.replace("https://", "")}
          </a>
        </span>
      )}
    </div>
  );
}

function Task({ c, idx, expanded, onToggle, reload, preview = false, spanish = false,
                sinkSpanish = false, userEmail = "", prices = null, flag = null }) {
  const [showSnooze, setShowSnooze] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const chip = spanish ? { cls: "appt", label: "🇪🇸 Spanish" } : chipFor(c);
  const how = (c.how && c.how.passos) || [];
  async function toggleSpanish() {
    if (preview) return;
    if (spanish) {
      await supabase.from("lead_flags").delete().eq("contact_id", c.contact_id);
    } else {
      await supabase.from("lead_flags").upsert(
        { contact_id: c.contact_id, spanish_only: true, set_by: userEmail },
        { onConflict: "contact_id" }
      );
    }
    reload();
  }
  if (!expanded) {
    return (
      <div className="task">
        <div className="row" onClick={onToggle}>
          <span className="num">{idx}</span>
          <div className="grow">
            <div className="ttl">{c.title}</div>
            <div className="meta">
              {spanish && sinkSpanish ? "🇪🇸 Spanish-only — Rafael handles this one · " : ""}{c.why}
            </div>
          </div>
          <span className={`chip ${chip.cls}`}>{chip.label}</span>
          <span className={`score${c.score ? "" : " mid"}`}>
            {c.score ? `${c.score}${c.score_max ? `/${c.score_max}` : ""}` : "—"}
          </span>
          <span className="chev">›</span>
        </div>
      </div>
    );
  }
  return (
    <div className={`task${idx === 1 ? " current" : ""}`}>
      <div className="row" onClick={idx === 1 ? undefined : onToggle}>
        <span className="num">{idx}</span>
        <div className="grow"><div className="ttl">{c.title}</div></div>
        <span className={`chip ${chip.cls}`}>{chip.label}</span>
        {c.score ? (
          <span className="score" title={c.score_breakdown || ""}>
            Score {c.score}{c.score_max ? `/${c.score_max}` : ""}
            {c.score_badge ? (c.score_badge === "call-verified" ? " · ✓ call-verified" : " · partial") : ""}
          </span>
        ) : null}
      </div>
      <div className="detail">
        {c.score_breakdown && (
          <div className="meta" style={{ marginBottom: 6 }}>
            {c.score_breakdown.replace("car:", "Car ").replace("mom:", "· Timing ")
              .replace("eng:", "· Engagement ").replace("int:", "· Intent ")}
            {c.score_breakdown.includes("?") ? " — ? = no data yet (never counted as zero)" : ""}
          </div>
        )}
        {flag && flag.visited_store && (
          <div className="dsec" style={{ background: "var(--green-soft, #ECFDF3)", borderColor: "#ABEFC6" }}>
            <div className="dl">🏪 Visited the store</div>
            <p>This lead already came in person — <b>maximum intent</b>. Close the next visit or the deal.</p>
          </div>
        )}
        {flag && !flag.visited_store && flag.visit_probable && (
          <div className="dsec" style={{ background: "#FFFAEB", borderColor: "#FEDF89" }}>
            <div className="dl">🏪 Store visit detected on a call — confirm?</div>
            <p className="meta">“{flag.visit_probable.evidencia}”</p>
            {!preview && (
              <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                <button className="btn primary sm" onClick={async () => {
                  await supabase.from("manual_logs").insert({
                    contact_id: c.contact_id, card_id: c.id,
                    fields: { visit_confirmed: true }, logged_by: userEmail });
                  await supabase.from("lead_flags").update({
                    visited_store: true, visit_probable: null }).eq("contact_id", c.contact_id);
                  reload();
                }}>✓ Yes, they visited</button>
                <button className="btn ghost sm" onClick={async () => {
                  await supabase.from("lead_flags").update({ visit_probable: null })
                    .eq("contact_id", c.contact_id);
                  reload();
                }}>No</button>
              </div>
            )}
          </div>
        )}
        {c.how && c.how.interest && c.how.interest.value && (
          <div className="dsec" style={{ background: "var(--blue-soft)", borderColor: "var(--blue-border)" }}>
            <div className="dl">Looking for</div>
            <p><b>{c.how.interest.value}</b>
              <span className="meta"> · source: {c.how.interest.source === "form_seed" ? "intake form" : c.how.interest.source}
              {c.how.interest.updated ? ` · updated ${c.how.interest.updated}` : ""}</span></p>
          </div>
        )}
        {c.how && c.how.quote && <QuoteBlock c={c} />}
        <div className="dsec">
          <div className="dl">Why now</div>
          <p>{c.why}</p>
          {c.how && c.how.exhibit ? <span className="exh">{c.how.exhibit}</span> : null}
        </div>
        {how.length > 0 && (
          <div className="dsec">
            <div className="dl">How to play it</div>
            <p>{how.join(" · ")}</p>
          </div>
        )}
        {c.how && c.how.advice && (
          <div className="dsec">
            <div className="dl">Advice from the last call</div>
            <p>{c.how.advice}</p>
          </div>
        )}
        {(c.type === "quote_followup" || c.type === "warm_call" || c.type === "follow_up") && (
          <div className="meta" style={{ margin: "4px 0" }}>
            🎟️ Booking hesitation? You can offer the <b>$200 coupon</b> to lock the visit — log it
            (checkbox in Log call details). Anything beyond $200: Rafael.
          </div>
        )}
        <PriceHint c={c} prices={prices} />
        <div className="actions">
          <a className="btn primary" href={c.ghl_link} target="_blank" rel="noreferrer">Open in GHL ↗</a>
          {!preview && (
            <button className="btn ghost" onClick={() => setShowLog(!showLog)}>Log call details</button>
          )}
          {!preview && (
            <button className="btn ghost" onClick={() => setShowSnooze(!showSnooze)}>Can&apos;t do now</button>
          )}
          {!preview && (
            <button className="btn ghost" onClick={toggleSpanish}>
              {spanish ? "Remove 🇪🇸 flag" : "🇪🇸 Spanish only"}
            </button>
          )}
          {!preview && c.type === "quote_followup" && (
            <button className="btn ghost" onClick={async () => {
              await supabase.from("cards").update({
                status: "done", result: "confirmado manualmente",
                closed_by: "manual-quote", closed_at: new Date().toISOString(),
              }).eq("id", c.id);
              reload();
            }}>Done ✓</button>
          )}
        </div>
        {showLog && <LogCall card={c} userEmail={userEmail} reload={reload} />}
        {showSnooze && <Snooze card={c} reload={reload} />}
      </div>
    </div>
  );
}

function WrapUp({ c, userEmail, reload, preview }) {
  // spec 8.1: a task só conclui depois do nice-to-talk aprovado
  const [editing, setEditing] = useState(false);
  const [msg, setMsg] = useState(c.draft_message || "");
  async function approve() {
    if (preview) return;
    await supabase.from("outbox").insert({
      contact_id: c.contact_id, card_id: c.id, message: msg, approved_by: userEmail });
    await supabase.from("cards").update({
      status: "done", result: "wrap-up aprovado (nice-to-talk na fila de envio)",
      closed_by: "manual-quote", closed_at: new Date().toISOString(),
      draft_message: msg }).eq("id", c.id);
    reload();
  }
  return (
    <div className="approve">
      <div className="ic">✓</div>
      <div className="msg">
        <div className="t">Wrap-up — approve &amp; send: {c.title.replace(/^[^—]*— /, "")}</div>
        {editing ? (
          <textarea style={{ width: "100%", minHeight: 70, border: "1px solid var(--line)",
            borderRadius: 8, padding: 8, font: "400 13px Inter,system-ui,sans-serif" }}
            value={msg} onChange={(e) => setMsg(e.target.value)} />
        ) : (
          <div className="p">&ldquo;{msg}&rdquo;</div>
        )}
      </div>
      <button className="btn ghost" onClick={() => setEditing(!editing)}>{editing ? "Done" : "Edit"}</button>
      <button className="btn primary" onClick={approve}>Approve &amp; send</button>
    </div>
  );
}

function PriceSheet({ prices, onClose }) {
  // A7.3: matriz completa serviço × porte
  if (!prices || !prices.matrix) return null;
  const tiers = prices._tiers || ["Compact", "Standard", "Medium", "Large"];
  const labels = prices._labels || {};
  return (
    <div className="qcard" style={{ padding: 18, overflowX: "auto" }}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 10 }}>
        <h3 style={{ fontSize: 15, fontWeight: 600 }}>💲 Price sheet (source: config/prices.json)</h3>
        <button className="btn ghost sm" onClick={onClose}>close</button>
      </div>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
        <thead>
          <tr>
            <th style={{ textAlign: "left", padding: "6px 4px", color: "var(--faint)" }}>Service</th>
            {tiers.map((t) => (
              <th key={t} style={{ textAlign: "right", padding: "6px 4px", color: "var(--faint)" }}>{t}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {Object.entries(prices.matrix).map(([k, row]) => (
            <tr key={k} style={{ borderTop: "1px solid var(--line)" }}>
              <td style={{ padding: "7px 4px" }}>
                {labels[k] || k}
                {(prices.mention_only_if_asked || []).includes(k) && (
                  <span className="meta"> · only if asked</span>
                )}
              </td>
              {tiers.map((t) => (
                <td key={t} style={{ textAlign: "right", padding: "7px 4px", fontWeight: 600 }}>
                  {row[t] != null ? `$${row[t]}` : "—"}
                </td>
              ))}
            </tr>
          ))}
          {Object.entries(prices.starting || {}).map(([k, row]) => (
            <tr key={k} style={{ borderTop: "1px solid var(--line)", background: "#FFFAEB" }}>
              <td style={{ padding: "7px 4px" }}>
                {labels[k] || k} <span className="meta">· starting at{row.note ? ` — ${row.note}` : ""}</span>
              </td>
              {tiers.map((t) => (
                <td key={t} style={{ textAlign: "right", padding: "7px 4px", fontWeight: 600 }}>
                  {row[t] != null ? `$${row[t]}+` : "—"}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {prices._politica && <p className="meta" style={{ marginTop: 8 }}>⚠ {prices._politica}</p>}
    </div>
  );
}

export default function EugeneView({ session, data, reload, preview = false, previewEmail = null, sinkSpanish = false }) {
  const email = preview ? previewEmail : session.user.email;
  const [openId, setOpenId] = useState(null);       // acordeão (spec 6.1)
  const [showPrices, setShowPrices] = useState(false);
  // REGRAS DO MOTOR §1: camada → gatilho → score desc → mais ANTIGO primeiro
  const ranked = [...data.cards].sort((a, b) =>
    (a.layer - b.layer) ||
    (triggerRank(a) - triggerRank(b)) ||
    ((b.score || 0) - (a.score || 0)) ||
    (new Date(a.created_at) - new Date(b.created_at))
  );
  // espanhol afunda na fila do Eugene (ele não fala ES); na fila do Rafael fica na ordem normal
  const orderedCards = sinkSpanish
    ? [...ranked.filter((c) => !data.spanish.has(c.contact_id)),
       ...ranked.filter((c) => data.spanish.has(c.contact_id))]
    : ranked;
  const myShift = data.shifts.find((s) => s.user_email === email && !s.clock_out);
  const myPause = data.pauses.find(
    (p) => !p.ended_at && data.shifts.some((s) => s.id === p.shift_id && s.user_email === email)
  );

  const now = new Date();
  const dateStr = now.toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" });
  const timeStr = now.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

  // KPIs
  const callsToday = data.calls.length;
  const inQueue = data.cards.length;
  const quotesPending = data.cards.filter((c) => c.type === "quote_followup").length;

  // commissions
  const conf = data.commissions.filter((c) => c.status === "confirmado");
  const pot = data.commissions.filter((c) => c.status === "potencial");
  const confSum = conf.reduce((a, c) => a + Number(c.amount_usd || 0), 0);
  const potSum = pot.reduce((a, c) => a + Number(c.amount_usd || 0), 0);
  const today0 = new Date(); today0.setHours(0, 0, 0, 0);
  const bookedToday = data.commissions
    .filter((c) => new Date(c.booked_at) >= today0)
    .reduce((a, c) => a + Number(c.amount_usd || 0), 0);
  const day = now.getDate();
  const fortnightDay = day <= 15 ? day : day - 15;
  const fortnightLen = day <= 15 ? 15 : new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() - 15;

  // bonus guard: cards urgentes + lembretes proativos do worker (A5.1)
  const guardItems = data.cards.filter((c) => c.type === "confirm_appt" || c.layer === 1);
  const guardMsgs = ((data.config.bonus_guard || {}).items) || [];
  const monthName = now.toLocaleDateString("en-US", { month: "long" });

  // inactivity (visual): minutes since last event today
  const lastEvents = [
    ...data.doneToday.map((c) => c.closed_at),
    myShift && myShift.clock_in,
  ].filter(Boolean).map((t) => new Date(t).getTime());
  const idleMin = myShift && !myPause && lastEvents.length
    ? Math.floor((Date.now() - Math.max(...lastEvents)) / 60000) : 0;

  const advices = useMemo(
    () => data.analyses
      .map((a) => ({
        text: a.payload && (a.payload.advice_en || a.payload.coaching),
        cid: a.calls && a.calls.contact_id,
      }))
      .filter((a) => a.text),
    [data.analyses]
  );

  async function clockIn() {
    if (preview) return; // somente leitura no modo espiar
    await supabase.from("shifts").insert({ user_email: email });
    reload();
  }
  async function clockOut() {
    if (preview) return;
    await supabase.from("shifts").update({ clock_out: new Date().toISOString() }).eq("id", myShift.id);
    reload();
  }
  async function toggleBreak() {
    if (preview) return;
    if (myPause) {
      await supabase.from("pauses").update({ ended_at: new Date().toISOString() }).eq("id", myPause.id);
    } else {
      await supabase.from("pauses").insert({ shift_id: myShift.id });
    }
    reload();
  }

  return (
    <div className="wrap">
      <div className="topbar">
        <div className="brand">
          <div className="logoplate"><img src="/elite-logo.png" alt="Elite Premium Detailing" /></div>
          <div>
            <div className="t">Work queue</div>
            <div className="d">{dateStr} · {timeStr}</div>
          </div>
        </div>
        <div className="pills">
          <button className="btn ghost sm" onClick={() => setShowPrices(!showPrices)}>💲 Price sheet</button>
          {myShift ? (
            <>
              <span className="pill ok"><span className="dot"></span>
                Clocked in {new Date(myShift.clock_in).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })} · {fmtDur(myShift.clock_in)}
              </span>
              <span className="pill money">$ Today +${bookedToday}</span>
              <button className="btn ghost sm" onClick={toggleBreak}>
                {myPause ? "End break" : "Start break"}
              </button>
              <button className="btn ghost sm out" onClick={clockOut}>Clock out</button>
            </>
          ) : (
            <span className="pill"><span className="dot"></span>Off shift</span>
          )}
        </div>
      </div>

      {!myShift && preview ? (
        <div className="gate">
          <h2>Eugene ainda não bateu o ponto</h2>
          <p>{inQueue} tasks esperando na fila dele · a tela abaixo é o que ele verá ao entrar</p>
        </div>
      ) : null}
      {!myShift && !preview ? (
        <div className="gate">
          <h2>Your day is ready</h2>
          <p>{inQueue} tasks in the queue · {data.cards.filter((c) => c.type === "confirm_appt").length} appointments to confirm</p>
          <button className="btn primary big" onClick={clockIn}>▶ Clock in</button>
        </div>
      ) : null}
      {showPrices && <PriceSheet prices={data.config.prices} onClose={() => setShowPrices(false)} />}

      {(myShift || preview) && (
        <>
          <div className="kpis">
            <div className="kpi"><div className="l">Calls today</div><div className="v">{callsToday}<small> / ~100</small></div></div>
            <div className="kpi"><div className="l">In queue</div><div className="v">{inQueue}</div></div>
            <div className="kpi"><div className="l">Quotes pending</div><div className="v">{quotesPending}</div></div>
            <div className="kpi"><div className="l">Avg response</div><div className="v">—<small> min</small></div></div>
          </div>

          <div className="earn">
            <div>
              <div className="lbl">My commissions — {monthName}</div>
              <div className="big">${confSum} <small>confirmed</small></div>
            </div>
            <div className="mini">${potSum}<small>potential</small></div>
            <div className="mini">{pot.length}<small>awaiting sale</small></div>
            <div className="mini">+${bookedToday}<small>booked today</small></div>
            {(data.config.bonus_state || {}).status === "lost" ? (
              <div className="mini" style={{ color: "#B42318" }}>$0<small>bonus lost this period — {(data.config.bonus_state.motivo || "").slice(0, 40)} ({data.config.bonus_state.date}) · clean restart {data.config.bonus_state.next_start}</small></div>
            ) : (
              <div className="mini" style={{ color: "#067647" }}>$50<small>rule bonus · on track {fortnightDay}/{fortnightLen}</small></div>
            )}
            <div className="note">$10 per booked appointment that closes · +$50 every 2 weeks with zero critical misses</div>
            {guardItems.length + guardMsgs.length > 0 ? (
              <div className="guard"><b>Bonus guard</b> · {guardMsgs[0] || `${guardItems.length} item(s) need attention today: ${guardItems[0].title}`}</div>
            ) : (
              <div className="guard clear"><b>Bonus guard</b> · all clear — nothing threatens your bonus today</div>
            )}
          </div>

          {idleMin >= 10 && (
            <div className={`banner${idleMin >= 15 ? " red" : ""}`}>
              ⚠ {idleMin} min without activity — {inQueue} leads are waiting in your queue
            </div>
          )}

          <div className="qcard">
            <div className="qhead">
              <h2>Task queue <span>· {inQueue}</span></h2>
              <span className="cap">Auto-sorted by priority — always take task 1</span>
            </div>
            {orderedCards.map((c, i) => (
              <Task key={c.id} c={c} idx={i + 1}
                expanded={i === 0 || c.id === openId}
                onToggle={() => setOpenId(openId === c.id ? null : c.id)}
                reload={reload} preview={preview}
                spanish={data.spanish.has(c.contact_id)}
                sinkSpanish={sinkSpanish} userEmail={session.user.email}
                prices={data.config.prices}
                flag={(data.flags || {})[c.contact_id]} />
            ))}
            {data.snoozed.map((c) => (
              <div className="task snoozed" key={c.id}>
                <div className="row">
                  <span className="num">↷</span>
                  <div className="grow">
                    <div className="ttl">{c.title}</div>
                    <div className="meta">
                      Snoozed{c.due_at ? ` to ${new Date(c.due_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}` : ""} — “{c.snooze_reason}”
                    </div>
                  </div>
                  <span className="chip snz">Snoozed</span>
                  <span className="score mid">{c.score || "—"}</span>
                </div>
              </div>
            ))}
            {inQueue === 0 && data.snoozed.length === 0 && (
              <div className="center">🎉 Queue clear — nothing pending.</div>
            )}
          </div>

          {(data.wrapups || []).map((c) => (
            <WrapUp key={`wr-${c.id}`} c={c} userEmail={session.user.email}
              reload={reload} preview={preview} />
          ))}

          <div className="advice">
            <h3>Advice from today&apos;s calls</h3>
            {advices.length === 0 && <div className="center" style={{ padding: "14px 0" }}>No calls analyzed yet today.</div>}
            {advices.map((a, i) => (
              <div className="arow" key={i}>
                <span className="atag">Advice</span>
                <span>{a.text}</span>
                {a.cid && (
                  <a href={`https://app.gohighlevel.com/v2/location/Ao5ER8XBg3AtCJMccesF/contacts/detail/${a.cid}`}
                    target="_blank" rel="noreferrer">View lead ↗</a>
                )}
              </div>
            ))}
            <div className="afoot">Advice never affects your pay — it exists to help you close more. Each note also reappears on that lead&apos;s card the next time you call.</div>
          </div>

          <div className="rules">
            <h3>The rules — read once, live by them</h3>
            <div className="rgrid">
              <div className="rcol earnc">
                <div className="rt">How you earn</div>
                <ul>
                  <li><b>$10</b> for every appointment you book that turns into a <b>closed sale</b> — shows as potential when booked, confirmed when it closes.</li>
                  <li><b>+$50 rule bonus</b> every fortnight (1–15 and 16–end of month) with <b>zero critical misses</b>.</li>
                  <li>No-shows that never rebook and lost deals expire the potential — confirmations and connection protect your money.</li>
                </ul>
              </div>
              <div className="rcol missc">
                <div className="rt">Critical misses — these cost the $50</div>
                <ul>
                  <li>A new lead (business hours) with <b>no contact attempt</b> all day</li>
                  <li>A quote discussed on a call <b>not sent</b> by end of next business day</li>
                  <li>An appointment in the next 2 days <b>left unconfirmed</b></li>
                  <li>A score-80+ lead <b>orphaned 24h+</b> (no contact, no dated task)</li>
                  <li>Inactivity over <b>45 min</b> with no break or reason</li>
                  <li><b>3+ postponements</b> with rejected reasons in the period</li>
                </ul>
              </div>
            </div>
            <div className="rfoot">Minor slips — one late call, one missed voicemail — do <b>not</b> take the bonus; they show up as advice notes. If a critical miss happens, the panel tells you the same day. Next fortnight always starts clean.</div>
          </div>

          <p className="footnote">Tasks complete themselves when the call or text is detected in GHL — nothing to mark as done.</p>
        </>
      )}
    </div>
  );
}
