// UI do softphone. Dirige o motor (baresip) pelo processo principal via
// window.sfp (preload) e reage aos eventos reais da ligacao.

const $ = (id) => document.getElementById(id);

// Mostra qualquer erro de JS na tela (senao fica escondido no devtools).
function flash(msg) {
  try { $("reg").textContent = msg; } catch {}
  try { log(msg); } catch {}
}
window.addEventListener("error", (e) => flash("erro: " + (e.message || e.error)));
window.addEventListener("unhandledrejection", (e) =>
  flash("erro: " + (e.reason?.message || e.reason))
);

let connected = false; // motor ligado (botao Conectar)
let call = null; // { direction, number, startedAt, timer }
let leadId = null; // lead casado pelo CRM na ligacao atual
let leadName = null;

function log(msg) {
  const el = $("log");
  if (!el) return;
  el.textContent = `[${new Date().toLocaleTimeString()}] ${msg}\n` + el.textContent;
}

// Confirma visualmente no botao que algo foi salvo/feito.
function ok(btn, label = "Salvo ✓") {
  const old = btn.textContent;
  btn.textContent = label;
  btn.disabled = true;
  setTimeout(() => { btn.textContent = old; btn.disabled = false; }, 1400);
}

function fmtTime(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function show(id, on) {
  $(id).classList.toggle("hidden", !on);
}

function clearCall() {
  if (call?.timer) clearInterval(call.timer);
  call = null;
  leadId = null;
  leadName = null;
  show("incoming", false);
  show("active", false);
  show("inOpenLead", false);
  show("acOpenLead", false);
  show("dialer", true);
}

async function init() {
  if (!window.sfp) {
    flash("Falha: preload nao carregou (window.sfp indefinido).");
    return;
  }
  const s = await window.sfp.getSettings();
  $("crmUrl").value = s.crmUrl || "https://grandeimpacto.com.br";
  $("token").value = s.deviceToken || "";
  $("sipDomain").value = s.sipDomain || "";
  $("sipUser").value = s.sipUser || "";
  $("sipPass").value = s.sipPass || "";
  if (!s.deviceToken) $("cfgCrm").open = true;
  if (!s.sipDomain) $("cfgSip").open = true;

  const ready = await window.sfp.engineReady();
  show("noEngine", !ready);
  $("connectBtn").disabled = !ready;
  $("reg").textContent = "pronto";
}

async function saveCrm() {
  const s = await window.sfp.getSettings();
  s.crmUrl = $("crmUrl").value.trim();
  s.deviceToken = $("token").value.trim();
  await window.sfp.saveSettings(s);
  log("Conexao com o CRM salva.");
  ok($("saveCrm"));
}

async function saveSip() {
  const s = await window.sfp.getSettings();
  s.sipDomain = $("sipDomain").value.trim();
  s.sipUser = $("sipUser").value.trim();
  s.sipPass = $("sipPass").value.trim();
  await window.sfp.saveSettings(s);
  log("Conta SIP salva (so neste computador).");
  ok($("saveSip"));
}

async function toggleConnect() {
  if (!connected) {
    const r = await window.sfp.startEngine();
    if (!r.ok) { flash(r.error); return; }
    connected = true;
    $("connectBtn").textContent = "Desconectar";
  } else {
    await window.sfp.stopEngine();
    connected = false;
    $("connectBtn").textContent = "Conectar";
    $("dot").classList.remove("on");
    $("reg").textContent = "desconectado";
    clearCall();
  }
}

function onStatus(st) {
  $("dot").classList.toggle("on", !!st.registered);
  if (st.text) $("reg").textContent = st.text;
}

function onCall(ev) {
  // ev = { externalId, direction, number, status, durationSec }
  if (ev.status === "ringing") {
    call = { direction: ev.direction, number: ev.number, startedAt: null, timer: null };
    if (ev.direction === "inbound") {
      $("inName").textContent = leadName || "Recebendo ligacao";
      $("inNum").textContent = ev.number || "";
      show("incoming", true);
      show("active", false);
      show("dialer", false);
    } else {
      $("acName").textContent = leadName || "Chamando";
      $("acNum").textContent = ev.number || "";
      $("acTimer").textContent = "--:--";
      show("active", true);
      show("incoming", false);
      show("dialer", false);
    }
    return;
  }

  if (ev.status === "in_progress") {
    if (!call) call = { direction: ev.direction, number: ev.number };
    show("incoming", false);
    show("dialer", false);
    $("acName").textContent = leadName || "Em ligacao";
    $("acNum").textContent = ev.number || call.number || "";
    show("active", true);
    if (!call.startedAt) {
      call.startedAt = Date.now();
      call.timer = setInterval(() => {
        $("acTimer").textContent = fmtTime(Date.now() - call.startedAt);
      }, 500);
    }
    return;
  }

  if (["completed", "missed", "rejected", "failed"].includes(ev.status)) {
    const label = ev.status === "completed" ? `Encerrada (${ev.durationSec || 0}s)` : "Nao atendida / perdida";
    log(label + (ev.number ? ` · ${ev.number}` : ""));
    clearCall();
  }
}

function onLead(d) {
  leadId = d.leadId || null;
  leadName = d.leadName || null;
  if (leadName) {
    $("inName").textContent = leadName;
    $("acName").textContent = leadName;
  }
  // Os botoes ficam dentro dos cards; se o card estiver oculto, nao aparecem.
  show("inOpenLead", !!leadId);
  show("acOpenLead", !!leadId);
}

// --- wiring ---
$("saveCrm").onclick = saveCrm;
$("saveSip").onclick = saveSip;
$("connectBtn").onclick = toggleConnect;
$("dial").onclick = () => {
  const n = $("number").value.trim();
  if (!n) { flash("Digite um numero."); return; }
  if (!connected) { flash("Conecte primeiro."); return; }
  window.sfp.dial(n);
};
$("answer").onclick = () => window.sfp.answer();
$("rejectIn").onclick = () => window.sfp.hangup();
$("hangup").onclick = () => window.sfp.hangup();
$("inOpenLead").onclick = () => { if (leadId) window.sfp.openLead(leadId); };
$("acOpenLead").onclick = () => { if (leadId) window.sfp.openLead(leadId); };

if (window.sfp) {
  window.sfp.onStatus(onStatus);
  window.sfp.onCall(onCall);
  window.sfp.onLead(onLead);
  window.sfp.onLog(log);
}

init();
