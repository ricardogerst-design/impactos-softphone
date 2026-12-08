// UI do ImpactOS Softphone. Dirige o motor (baresip) via window.sfp (preload).

const $ = (id) => document.getElementById(id);
const show = (id, on) => $(id).classList.toggle("hidden", !on);

let toastTimer;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), 1900);
}

function flash(msg) {
  try { $("pillTxt").textContent = msg; } catch {}
  try { log(msg); } catch {}
}
window.addEventListener("error", (e) => flash("erro: " + (e.message || e.error)));
window.addEventListener("unhandledrejection", (e) => flash("erro: " + (e.reason?.message || e.reason)));

let connected = false;
let call = null; // { direction, number, startedAt, timer }
let leadId = null;
let leadName = null;

function log(msg) {
  const el = $("log");
  if (!el) return;
  el.textContent = `[${new Date().toLocaleTimeString()}] ${msg}\n` + el.textContent;
}
function fmtDur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
function initials(name, number) {
  if (name) {
    const p = name.trim().split(/\s+/);
    return ((p[0]?.[0] || "") + (p[1]?.[0] || "")).toUpperCase() || "#";
  }
  return number ? "#" : "?";
}

// ---------- Navegacao ----------
const TITLES = { dial: "Teclado", recents: "Recentes", contacts: "Contatos", settings: "Configuracoes" };
function setView(name) {
  for (const v of ["dial", "recents", "contacts", "settings"]) show(`view-${v}`, v === name);
  document.querySelectorAll("#nav button").forEach((b) => b.classList.toggle("active", b.dataset.view === name));
  document.querySelector('[data-view="settings"]').classList.toggle("active", name === "settings");
  $("title").textContent = TITLES[name] || "";
  if (name === "recents") renderRecents();
  if (name === "dial") setTimeout(() => { try { $("number").focus(); } catch {} }, 0);
}
document.querySelectorAll("[data-view]").forEach((b) => (b.onclick = () => setView(b.dataset.view)));

// Sub-abas das configuracoes
document.querySelectorAll("#subtabs button").forEach((b) => (b.onclick = () => {
  document.querySelectorAll("#subtabs button").forEach((x) => x.classList.toggle("active", x === b));
  for (const t of ["conta", "crm", "som", "geral"]) show(`tab-${t}`, t === b.dataset.tab);
}));

// ---------- Teclado + som de discagem (DTMF) ----------
const DTMF = {
  "1":[697,1209],"2":[697,1336],"3":[697,1477],
  "4":[770,1209],"5":[770,1336],"6":[770,1477],
  "7":[852,1209],"8":[852,1336],"9":[852,1477],
  "*":[941,1209],"0":[941,1336],"#":[941,1477],
};
let actx;
function playDtmf(k) {
  const pair = DTMF[k];
  if (!pair) return;
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === "suspended") actx.resume();
    const now = actx.currentTime, dur = 0.13;
    const g = actx.createGain();
    g.gain.setValueAtTime(0.14, now);
    g.gain.exponentialRampToValueAtTime(0.0008, now + dur);
    g.connect(actx.destination);
    for (const f of pair) {
      const o = actx.createOscillator();
      o.type = "sine"; o.frequency.value = f; o.connect(g);
      o.start(now); o.stop(now + dur);
    }
  } catch {}
}

const KEYS = [["1",""],["2","ABC"],["3","DEF"],["4","GHI"],["5","JKL"],["6","MNO"],["7","PQRS"],["8","TUV"],["9","WXYZ"],["*",""],["0","+"],["#",""]];
const keysEl = $("keys");
for (const [d, l] of KEYS) {
  const b = document.createElement("button");
  b.className = "key";
  b.innerHTML = `<span class="d">${d}</span><span class="l">${l}</span>`;
  b.onclick = () => { playDtmf(d); $("number").value += d; };
  keysEl.appendChild(b);
}
$("back").onclick = () => { $("number").value = $("number").value.slice(0, -1); };

// Teclado fisico: digita o numero (so na tela do discador, sem ligacao aberta).
const DIALABLE = /^[0-9*#+]$/;

// Limpa numero colado/digitado: "+55 (11) 94213-7717" -> "11942137717".
// Tira o 55 do Brasil quando vem junto (12-13 digitos), igual discagem nacional.
function cleanNumber(raw) {
  const s = String(raw || "").trim();
  if (/^[*#]/.test(s)) return s.replace(/[^0-9*#]/g, ""); // codigos de servico
  let d = s.replace(/\D/g, "");
  if (/^55\d{10,11}$/.test(d)) d = d.slice(2);
  return d;
}

function dialScreenActive() {
  const dialVisible = !$("view-dial").classList.contains("hidden");
  const inCall = !$("ovIncoming").classList.contains("hidden") || !$("ovActive").classList.contains("hidden");
  const ae = document.activeElement;
  const otherInput = ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.tagName === "SELECT") && ae.id !== "number";
  return dialVisible && !inCall && !otherInput;
}

// Ctrl+V na tela do discador: cola o numero ja limpo; quem liga e o vendedor.
document.addEventListener("paste", (e) => {
  if (!dialScreenActive()) return;
  const text = (e.clipboardData || window.clipboardData)?.getData("text") || "";
  const n = cleanNumber(text);
  e.preventDefault();
  if (!n) { toast("Nada de numero no que foi colado."); return; }
  $("number").value = n;
});

document.addEventListener("keydown", (e) => {
  if (!dialScreenActive()) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return; // deixa Ctrl+V/C/A funcionarem
  const num = $("number");
  if (e.key === "Enter") { e.preventDefault(); doDial(num.value); return; }
  if (e.key === "Backspace") { e.preventDefault(); num.value = num.value.slice(0, -1); return; }
  if (DIALABLE.test(e.key)) { e.preventDefault(); playDtmf(e.key); num.value += e.key; return; }
  if (e.key.length === 1) e.preventDefault(); // bloqueia letras no campo de numero
});

// ---------- Init ----------
async function init() {
  if (!window.sfp) { flash("Falha: preload nao carregou."); return; }
  const ver = await window.sfp.getVersion();
  $("verTop").textContent = "v" + ver;
  $("verGeral").textContent = "Versao instalada: " + ver;
  const s = await window.sfp.getSettings();
  $("crmUrl").value = s.crmUrl || "https://grandeimpacto.com.br";
  $("token").value = s.deviceToken || "";
  $("sipDomain").value = s.sipDomain || "";
  $("sipUser").value = s.sipUser || "";
  $("sipPass").value = s.sipPass || "";
  $("selRing").value = s.ringtone || "default";
  showGain("playGain", s.playGain);
  showGain("micGain", s.micGain);
  applyDnd(!!s.dnd);
  $("aotSwitch").classList.toggle("on", !!s.alwaysOnTop);
  $("autoSwitch").classList.toggle("on", !!s.autoLaunch);
  $("recSwitch").classList.toggle("on", !!s.record);
  $("txSwitch").classList.toggle("on", !!s.transcribe);
  $("selTxModel").value = s.transcribeModel === "small" ? "small" : "turbo";
  crmOn = !!(s.deviceToken && s.crmUrl);
  applyPolicyUI(s.policy, false);

  const ready = await window.sfp.engineReady();
  show("noEngine", !ready);
  $("connectBtn").disabled = !ready;

  if (ready && s.sipDomain && s.sipUser && s.sipPass) {
    await toggleConnect(true);
  } else {
    if (!s.sipDomain) setView("settings");
    $("pillTxt").textContent = "desconectado";
  }
  renderRecents();
  // Links do CRM que chegaram enquanto o app abria (a ligacao entra na fila do
  // motor e sai assim que ficar online).
  if (window.sfp.crmReady) {
    const list = await window.sfp.crmReady();
    for (const req of list || []) handleCrmDial(req);
  }
}

function ok(btn, label = "Salvo ✓") {
  const old = btn.textContent;
  btn.textContent = label; btn.disabled = true;
  setTimeout(() => { btn.textContent = old; btn.disabled = false; }, 1400);
}

$("saveCrm").onclick = async () => {
  const s = await window.sfp.getSettings();
  s.crmUrl = $("crmUrl").value.trim();
  s.deviceToken = $("token").value.trim();
  await window.sfp.saveSettings(s);
  crmOn = !!(s.deviceToken && s.crmUrl);
  ok($("saveCrm"));
};
$("saveSip").onclick = async () => {
  const s = await window.sfp.getSettings();
  s.sipDomain = $("sipDomain").value.trim();
  s.sipUser = $("sipUser").value.trim();
  s.sipPass = $("sipPass").value.trim();
  await window.sfp.saveSettings(s);
  ok($("saveSip"));
};

async function reconnect() {
  if (!connected) return;
  await window.sfp.stopEngine();
  await window.sfp.startEngine();
}
async function saveAudioPref(key, val) {
  const s = await window.sfp.getSettings();
  s[key] = val;
  await window.sfp.saveSettings(s);
  if (connected) { toast("Reaplicando audio..."); await reconnect(); }
}
$("selMic").onchange = (e) => saveAudioPref("audioIn", e.target.value);
$("selSpk").onchange = (e) => saveAudioPref("audioOut", e.target.value);
$("selRing").onchange = (e) => saveAudioPref("ringtone", e.target.value);

// Volume da chamada / do microfone: barrinhas no Teclado e na tela da ligacao
// (as duas ficam sincronizadas). Aplica na hora, sem reconectar.
const VOLS = [
  { k: "playGain", title: "Volume da chamada (voz do cliente no seu fone)",
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 5 6 9H2v6h4l5 4V5z" fill="currentColor"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/></svg>' },
  { k: "micGain", title: "Volume do microfone (sua voz para o cliente e na gravacao)",
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="2" width="6" height="12" rx="3" fill="currentColor"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4M8 22h8"/></svg>' },
];
const GMIN = 1, GMAX = 4;
document.querySelectorAll(".volbox").forEach((box) => {
  box.innerHTML = VOLS.map((v) =>
    `<div class="vol" title="${v.title}">${v.icon}<input type="range" min="${GMIN}" max="${GMAX}" step="0.05" value="1" data-k="${v.k}" /><b data-v="${v.k}">100%</b></div>`
  ).join("");
});
function showGain(k, v) {
  const n = Math.min(GMAX, Math.max(GMIN, Number(v) > 0 ? Number(v) : 1));
  const p = ((n - GMIN) / (GMAX - GMIN)) * 100 + "%";
  document.querySelectorAll(`input[data-k="${k}"]`).forEach((i) => { i.value = String(n); i.style.setProperty("--p", p); });
  document.querySelectorAll(`b[data-v="${k}"]`).forEach((b) => { b.textContent = Math.round(n * 100) + "%"; });
}
showGain("playGain", 1);
showGain("micGain", 1);
const gainTimers = {};
document.addEventListener("input", (e) => {
  const k = e.target && e.target.dataset && e.target.dataset.k;
  if (!k) return;
  showGain(k, e.target.value);
  clearTimeout(gainTimers[k]);
  gainTimers[k] = setTimeout(() => window.sfp.setGain({ [k]: Number(e.target.value) }), 120);
});
// Duplo clique na barrinha volta para 100%.
document.addEventListener("dblclick", (e) => {
  const k = e.target && e.target.dataset && e.target.dataset.k;
  if (!k) return;
  showGain(k, 1);
  window.sfp.setGain({ [k]: 1 });
});

async function toggleConnect(forceOn) {
  const wantOn = forceOn === true ? true : !connected;
  if (wantOn) {
    const r = await window.sfp.startEngine();
    if (!r.ok) { flash(r.error); setView("settings"); return; }
    connected = true;
    $("connectBtn").textContent = "Desconectar";
    $("connectBtn").classList.replace("btn-primary", "btn-ghost");
    setPill("wait", "registrando...");
  } else {
    await window.sfp.stopEngine();
    connected = false;
    $("connectBtn").textContent = "Conectar";
    $("connectBtn").classList.replace("btn-ghost", "btn-primary");
    setPill("off", "desconectado");
    $("sideDot").classList.remove("on");
    closeOverlays();
  }
}
$("connectBtn").onclick = () => toggleConnect();

// ---------- Nao perturbe ----------
function applyDnd(on) {
  $("dndSwitch").classList.toggle("on", on);
  $("dndMini").classList.toggle("dndon", on);
  show("dndPill", on);
}
async function setDnd(on) {
  applyDnd(on);
  const s = await window.sfp.getSettings();
  s.dnd = on; await window.sfp.saveSettings(s);
  toast(on ? "Nao perturbe ativado" : "Nao perturbe desativado");
}
$("dndSwitch").onclick = () => setDnd(!$("dndSwitch").classList.contains("on"));
$("dndMini").onclick = () => setDnd(!$("dndSwitch").classList.contains("on"));

// ---------- Geral: sempre no topo / iniciar com Windows ----------
$("aotSwitch").onclick = async () => {
  const on = !$("aotSwitch").classList.contains("on");
  $("aotSwitch").classList.toggle("on", on);
  await window.sfp.setAlwaysOnTop(on);
  toast(on ? "Sempre no topo ligado" : "Sempre no topo desligado");
};
$("autoSwitch").onclick = async () => {
  const on = !$("autoSwitch").classList.contains("on");
  $("autoSwitch").classList.toggle("on", on);
  await window.sfp.setAutoLaunch(on);
  toast(on ? "Inicia com o Windows" : "Nao inicia com o Windows");
};
$("recSwitch").onclick = async () => {
  if ($("recSwitch").classList.contains("locked")) { toast(LOCK_HINT); return; }
  const on = !$("recSwitch").classList.contains("on");
  $("recSwitch").classList.toggle("on", on);
  const s = await window.sfp.getSettings();
  s.record = on; await window.sfp.saveSettings(s);
  if (connected) { toast("Aplicando gravacao..."); await reconnect(); }
  else toast(on ? "Gravacao ligada" : "Gravacao desligada");
};
$("openRec").onclick = () => window.sfp.openRecordings();

// ---------- Transcricao + analise SPIN no CRM ----------
const TX_HINT = $("txHint").textContent;
async function installTranscriber() {
  $("txHint").textContent = "Preparando o transcritor...";
  const r = await window.sfp.installTranscriber();
  $("txHint").textContent = TX_HINT;
  if (r.ok) toast("Transcritor pronto. As proximas ligacoes serao analisadas no CRM.");
  else toast("Nao consegui baixar o transcritor: " + (r.error || "erro"));
  return r.ok;
}
if (window.sfp.onTranscriberProgress) {
  window.sfp.onTranscriberProgress((d) => {
    const nome = /ggml-(large|small)/.test(d.name) ? "modelo de transcricao" : /silero/.test(d.name) ? "detector de fala" : "programa";
    $("txHint").textContent = `Baixando ${nome}: ${d.pct}%`;
  });
}
$("txSwitch").onclick = async () => {
  if ($("txSwitch").classList.contains("locked")) { toast(LOCK_HINT); return; }
  const on = !$("txSwitch").classList.contains("on");
  const s = await window.sfp.getSettings();
  if (on && !(s.deviceToken && s.crmUrl)) {
    toast("Cole o token do CRM em Configuracoes > CRM antes.");
    return;
  }
  $("txSwitch").classList.toggle("on", on);
  s.transcribe = on;
  // Transcrever precisa da gravacao.
  const needRec = on && !s.record;
  if (needRec) { s.record = true; $("recSwitch").classList.add("on"); }
  await window.sfp.saveSettings(s);
  if (needRec && connected) await reconnect();
  if (!on) { toast("Transcricao desligada"); return; }
  const st = await window.sfp.transcriberStatus();
  if (!st.installed) await installTranscriber();
  else toast("Transcricao ligada");
};
$("selTxModel").onchange = async (e) => {
  const s = await window.sfp.getSettings();
  s.transcribeModel = e.target.value;
  await window.sfp.saveSettings(s);
  if (s.transcribe) {
    const st = await window.sfp.transcriberStatus();
    if (!st.installed) await installTranscriber();
  }
};

// ---------- Desfecho da ligacao (vai para o CRM) ----------
let crmOn = false;
let outcomeExt = null;
function showOutcome(ev) {
  outcomeExt = ev.externalId;
  $("ocName").textContent = leadName || ev.number || "Ligacao";
  $("ocInfo").textContent = ev.durationSec ? `Duracao ${fmtDur(ev.durationSec * 1000)}` : "Sem conversa";
  $("ocNote").value = "";
  show("ovOutcome", true);
}
function hideOutcome() { outcomeExt = null; show("ovOutcome", false); }
document.querySelectorAll("#ovOutcome .ocbtn").forEach((b) => {
  b.onclick = async () => {
    const ext = outcomeExt;
    if (!ext) return hideOutcome();
    const note = $("ocNote").value.trim();
    hideOutcome();
    const r = await window.sfp.sendOutcome(ext, b.dataset.oc, note);
    toast(r.ok ? "Registrado no CRM" : "Nao registrou no CRM: " + (r.error || "erro"));
  };
});
$("ocSkip").onclick = hideOutcome;
$("openLogs").onclick = () => window.sfp.openLogs();

// ---------- Status ----------
function setPill(kind, text) {
  $("pillDot").className = "dot" + (kind === "on" ? " on" : kind === "wait" ? " wait" : "");
  $("pillTxt").textContent = text;
}
function onStatus(st) {
  $("sideDot").classList.toggle("on", !!st.registered);
  if (st.registered) {
    setPill("on", "online");
    return;
  }
  // Fora do ar: mostra erro se houver, senao "conectando..." (nada de provedor).
  const t = String(st.text || "");
  const isError = /falha|nao encontrado|erro/i.test(t);
  setPill("wait", isError ? t : /reconect/i.test(t) ? "reconectando..." : "conectando...");
}

// ---------- Dispositivos de audio ----------
function fillSelect(sel, items, saved) {
  sel.innerHTML = "";
  sel.add(new Option("Padrao do sistema", ""));
  let found = false;
  for (const n of items) { sel.add(new Option(n, n)); if (n === saved) found = true; }
  if (saved && !found) sel.add(new Option(saved, saved));
  sel.value = saved || "";
}
async function onDevices(d) {
  const s = await window.sfp.getSettings();
  fillSelect($("selMic"), d.inputs || [], s.audioIn);
  fillSelect($("selSpk"), d.outputs || [], s.audioOut);
}

// ---------- Ligacao ----------
function closeOverlays() {
  if (call?.timer) clearInterval(call.timer);
  show("ovIncoming", false); show("ovActive", false);
  call = null; leadId = null; leadName = null;
  show("inOpenLead", false); show("acOpenLead", false);
}
function onCall(ev) {
  if (ev.status === "ringing") {
    hideOutcome(); // nova ligacao: o painel da anterior sai
    if (call?.timer) clearInterval(call.timer);
    call = { direction: ev.direction, number: ev.number, startedAt: null, timer: null };
    if (ev.direction === "inbound") {
      // Quem esta ligando nao tem nada a ver com o lead da ultima discagem.
      leadId = null; leadName = null;
      show("inOpenLead", false); show("acOpenLead", false);
      $("inName").textContent = leadName || "Recebendo";
      $("inNum").textContent = ev.number || "";
      $("inAv").textContent = initials(leadName, ev.number);
      show("ovActive", false); show("ovIncoming", true);
    } else {
      $("acState").textContent = "Chamando";
      $("acName").textContent = leadName || ev.number || "Chamando";
      $("acNum").textContent = ev.number || "";
      $("acAv").textContent = initials(leadName, ev.number);
      $("acTimer").textContent = "--:--";
      show("ovIncoming", false); show("ovActive", true);
    }
    return;
  }
  if (ev.status === "in_progress") {
    if (!call) call = { direction: ev.direction, number: ev.number };
    $("acState").textContent = "Em ligacao";
    $("acName").textContent = leadName || ev.number || call.number || "Em ligacao";
    $("acNum").textContent = ev.number || call.number || "";
    $("acAv").textContent = initials(leadName, ev.number || call.number);
    show("ovIncoming", false); show("ovActive", true);
    if (!call.startedAt) {
      const c = call;
      c.startedAt = Date.now();
      c.timer = setInterval(() => { $("acTimer").textContent = fmtDur(Date.now() - c.startedAt); }, 500);
    }
    return;
  }
  if (["completed", "missed", "rejected", "failed"].includes(ev.status)) {
    const nameForOutcome = leadName;
    closeOverlays();
    // Ligacao que nem chegou a ser atendida: diz o motivo em vez de sumir calada.
    if (ev.friendly) toast(ev.friendly);
    // Ligacao de saida: pergunta como foi (resultado vai para o CRM).
    if (crmOn && ev.direction === "outbound" && ev.externalId) {
      leadName = nameForOutcome;
      showOutcome(ev);
      leadName = null;
    }
  }
}
function onLead(d) {
  leadId = d.leadId || null;
  leadName = d.leadName || null;
  if (leadName) {
    $("inName").textContent = leadName; $("acName").textContent = leadName;
    $("inAv").textContent = initials(leadName); $("acAv").textContent = initials(leadName);
  }
  show("inOpenLead", !!leadId); show("acOpenLead", !!leadId);
}

// ---------- Discar / atender ----------
// meta (ligacao vinda do CRM): { leadId, externalId, leadName }
async function doDial(n, meta = null) {
  const num = cleanNumber(n);
  if (!num) { flash("Digite um numero."); return; }
  if (!connected) { toast("Conecte primeiro (Configuracoes)"); setView("settings"); return; }
  setView("dial");
  $("number").value = num;
  // Mostra "Chamando" na hora: o clique sempre tem resposta visivel.
  leadId = (meta && meta.leadId) || null;
  leadName = (meta && meta.leadName) || null;
  $("acState").textContent = "Chamando";
  $("acName").textContent = (meta && meta.leadName) || num;
  $("acNum").textContent = meta && meta.leadName ? num : "";
  $("acAv").textContent = initials(meta && meta.leadName, num); $("acTimer").textContent = "--:--";
  show("acOpenLead", !!(meta && meta.leadId));
  show("ovIncoming", false); show("ovActive", true);
  clearTimeout(dialGuard);
  // Se em 30 s o motor nao der nenhum sinal da ligacao, fecha e avisa.
  dialGuard = setTimeout(() => {
    if (!call && !$("ovActive").classList.contains("hidden")) {
      closeOverlays();
      toast("A ligacao nao saiu. Verifique a internet e tente de novo.");
    }
  }, 30000);
  const r = await window.sfp.dial(num, meta ? { leadId: meta.leadId, externalId: meta.externalId } : null);
  if (r === "queued") {
    $("acState").textContent = "Conectando...";
    toast("Conectando a linha, a ligacao sai em instantes.");
  }
}
$("dial").onclick = () => doDial($("number").value);
$("answer").onclick = () => window.sfp.answer();
$("rejectIn").onclick = () => window.sfp.hangup();
$("hangup").onclick = () => {
  window.sfp.hangup();
  if (!call) { clearTimeout(dialGuard); closeOverlays(); } // ainda nao tinha chamado
};
let dialGuard = null;
$("inOpenLead").onclick = () => leadId && window.sfp.openLead(leadId);
$("acOpenLead").onclick = () => leadId && window.sfp.openLead(leadId);

// ---------- Recentes ----------
function timeAgo(ts) {
  const min = Math.floor((Date.now() - ts) / 60000);
  if (min < 1) return "agora";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h`;
  return new Date(ts).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" });
}
const A_IN = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M7 7l10 10"/><path d="M17 7v10H7"/></svg>`;
const A_OUT = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 17L7 7"/><path d="M7 17V7h10"/></svg>`;
const PHONE = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6.6 10.8c1.4 2.8 3.8 5.1 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1C10.3 21 3 13.7 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.2.2 2.4.6 3.6.1.4 0 .7-.2 1l-2.3 2.2z"/></svg>`;
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

async function renderRecents() {
  const list = await window.sfp.getRecents();
  const el = $("recentsList");
  if (!list.length) { el.innerHTML = `<div class="empty">${PHONE}<div>Sem chamadas ainda</div></div>`; return; }
  el.innerHTML = list.map((r) => {
    const miss = r.status === "missed" || r.status === "rejected" || r.status === "failed";
    const cls = miss ? "miss" : r.direction === "inbound" ? "in" : "out";
    const icon = r.direction === "inbound" ? A_IN : A_OUT;
    const title = esc(r.leadName || r.number || "Desconhecido");
    const dur = miss ? "nao atendida" : (r.durationSec ? fmtDur(r.durationSec * 1000) : "-");
    const sub = `${r.leadName ? esc(r.number || "") + " · " : ""}${timeAgo(r.at)} · ${dur}`;
    return `<div class="rec"><div class="av ${cls}">${icon}</div><div class="meta"><div class="t">${title}</div><div class="s">${sub}</div></div><button class="cb" data-num="${esc(r.number || "")}">${PHONE}</button></div>`;
  }).join("");
  el.querySelectorAll(".cb").forEach((b) => (b.onclick = () => {
    const n = b.dataset.num; if (!n) return;
    setView("dial"); $("number").value = n; doDial(n);
  }));
}
$("clearRecents").onclick = async () => { await window.sfp.clearRecents(); renderRecents(); };

// ---------- Assinaturas ----------
if (window.sfp) {
  window.sfp.onStatus(onStatus);
  window.sfp.onCall(onCall);
  window.sfp.onLead(onLead);
  window.sfp.onDevices(onDevices);
  window.sfp.onRecents(renderRecents);
  if (window.sfp.onRecordingSaved) window.sfp.onRecordingSaved(() => toast("Gravacao salva"));
  window.sfp.onLog(log);
  if (window.sfp.onDialError) window.sfp.onDialError((d) => { closeOverlays(); toast(d.message || "Nao foi possivel ligar."); });
  if (window.sfp.onCrmDial) window.sfp.onCrmDial(handleCrmDial);
  if (window.sfp.onPolicy) window.sfp.onPolicy((p) => applyPolicyUI(p, true));

  // Aviso de versao nova (o CRM informa; o app baixa, confere e instala).
  if (window.sfp.onUpdate) {
    const bar = $("updBar"), txt = $("updTxt"), err = $("updErr"), go = $("updGo");
    let hiddenFor = null;
    const showUpdate = (u) => {
      if (!u || hiddenFor === u.version) { bar.classList.add("hidden"); return; }
      txt.innerHTML = "";
      const b = document.createElement("b");
      b.textContent = "Nova versão " + u.version + " disponível.";
      txt.append(b, document.createTextNode(" Você está na " + u.current + ". Leva menos de 1 minuto e suas configurações ficam."));
      bar.classList.remove("hidden");
    };
    window.sfp.onUpdate(showUpdate);
    window.sfp.getUpdate().then(showUpdate);
    window.sfp.onUpdateProgress((p) => { go.textContent = "Baixando " + p + "%"; });
    $("updLater").addEventListener("click", async () => {
      const u = await window.sfp.getUpdate();
      hiddenFor = u ? u.version : null;
      bar.classList.add("hidden");
    });
    go.addEventListener("click", async () => {
      err.textContent = "";
      go.disabled = true;
      go.textContent = "Baixando...";
      const r = await window.sfp.installUpdate();
      if (r && r.ok) { go.textContent = "Instalando..."; return; }
      go.disabled = false;
      go.textContent = "Atualizar agora";
      err.textContent = (r && r.error) || "Não foi possível atualizar.";
    });
  }
  if (window.sfp.onCrmPaired) {
    window.sfp.onCrmPaired((d) => {
      $("crmUrl").value = d.crmUrl || "";
      $("token").value = d.deviceToken || "";
      crmOn = true;
      applyPolicyUI(d.policy, false);
      toast(`Conectado ao CRM como ${d.userName}`);
    });
  }
}

// Regras do gestor: com a regra ligada, a chave fica ligada e travada.
const LOCK_HINT = "Definido pelo gestor no CRM.";
function lockSwitch(id, locked) {
  const el = $(id);
  el.classList.toggle("locked", !!locked);
  if (locked) el.classList.add("on");
  el.title = locked ? LOCK_HINT : "";
}
async function applyPolicyUI(p, changed) {
  p = p || {};
  lockSwitch("recSwitch", p.record || p.transcribe);
  lockSwitch("txSwitch", p.transcribe);
  if (changed && (p.record || p.transcribe)) toast("O gestor ligou a gravacao" + (p.transcribe ? " e a transcricao" : "") + " para a equipe.");
  // Transcricao obrigatoria: ja deixa o transcritor baixado (uma vez).
  if (p.transcribe) {
    const st = await window.sfp.transcriberStatus();
    if (!st.installed) installTranscriber();
  }
}

// Ligacao pedida pelo CRM (botao "Ligar pelo softphone").
function handleCrmDial(req) {
  if (!req) return;
  if (req.error) { toast(req.error); return; }
  const inCall = !$("ovActive").classList.contains("hidden") && call;
  if (inCall) { toast("Termine a ligacao atual antes de ligar para outro lead."); return; }
  doDial(req.number, req);
}

init();
