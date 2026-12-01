// Protótipo do softphone: pareia com o CRM e SIMULA o ciclo de uma ligação,
// mandando os eventos para /api/phone/events. Prova o fluxo (registro no lead +
// screen-pop) sem o motor SIP. Quando o motor entrar, estas mesmas chamadas a
// sendEvent() passam a ser disparadas pelo estado REAL da ligação.

const $ = (id) => document.getElementById(id);

const store = {
  get crmUrl() {
    return (localStorage.getItem("crmUrl") || "https://grandeimpacto.com.br").replace(/\/+$/, "");
  },
  get token() {
    return localStorage.getItem("deviceToken") || "";
  },
};

let current = null; // { externalId, number, direction, answeredAt }

function log(msg) {
  const el = $("log");
  el.textContent = `[${new Date().toLocaleTimeString()}] ${msg}\n` + el.textContent;
}

function setStatus(msg) {
  $("status").textContent = msg;
}

function refreshDot() {
  $("dot").classList.toggle("on", !!store.token);
}

function loadCfg() {
  $("crmUrl").value = store.crmUrl;
  $("token").value = store.token;
  if (!store.token) $("cfg").open = true;
  // Conta SIP (guardada só localmente; usada pelo motor de áudio quando entrar).
  $("sipDomain").value = localStorage.getItem("sipDomain") || "";
  $("sipUser").value = localStorage.getItem("sipUser") || "";
  $("sipPass").value = localStorage.getItem("sipPass") || "";
  refreshDot();
}

async function sendEvent(status, extra = {}) {
  if (!store.token) {
    setStatus("Configure o endereço do CRM e o token primeiro.");
    $("cfg").open = true;
    return null;
  }
  const body = {
    externalId: current.externalId,
    direction: current.direction,
    number: current.number,
    status,
    ...extra,
  };
  try {
    const res = await fetch(`${store.crmUrl}/api/phone/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-device-token": store.token },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      log(`ERRO ${res.status}: ${data.error || "falha"}`);
      setStatus(`Erro: ${data.error || res.status}`);
      return null;
    }
    log(`${status} → lead: ${data.leadName || "não casado"}`);
    return data;
  } catch (e) {
    log(`ERRO de rede: ${e.message}`);
    setStatus("Sem conexão com o CRM.");
    return null;
  }
}

function startCall(direction) {
  const number = $("number").value.trim();
  if (!number) {
    setStatus("Digite um número.");
    return;
  }
  current = {
    externalId: "proto_" + Math.random().toString(36).slice(2, 12),
    number,
    direction,
    answeredAt: null,
  };
  $("answer").disabled = false;
  $("hangup").disabled = false;
  $("callOut").disabled = true;
  $("callIn").disabled = true;
  setStatus(direction === "inbound" ? `Recebendo de ${number}…` : `Chamando ${number}…`);
  sendEvent("ringing").then((d) => {
    if (d && d.leadName) setStatus(`${direction === "inbound" ? "Recebendo" : "Chamando"}: ${d.leadName}`);
  });
}

async function answer() {
  if (!current) return;
  current.answeredAt = Date.now();
  setStatus("Em ligação…");
  await sendEvent("in_progress");
}

async function hangup() {
  if (!current) return;
  const durationSec = current.answeredAt ? Math.round((Date.now() - current.answeredAt) / 1000) : 0;
  const status = current.answeredAt ? "completed" : "missed";
  await sendEvent(status, { durationSec });
  setStatus(status === "completed" ? `Encerrada (${durationSec}s).` : "Perdida / não atendida.");
  current = null;
  $("answer").disabled = true;
  $("hangup").disabled = true;
  $("callOut").disabled = false;
  $("callIn").disabled = false;
}

$("saveCfg").onclick = () => {
  localStorage.setItem("crmUrl", $("crmUrl").value.trim());
  localStorage.setItem("deviceToken", $("token").value.trim());
  refreshDot();
  setStatus("Conexão salva.");
  log("Configuração salva.");
};
$("saveSip").onclick = () => {
  localStorage.setItem("sipDomain", $("sipDomain").value.trim());
  localStorage.setItem("sipUser", $("sipUser").value.trim());
  localStorage.setItem("sipPass", $("sipPass").value.trim());
  setStatus("Conta SIP salva (só neste computador).");
  log("Conta SIP salva localmente.");
};
$("callOut").onclick = () => startCall("outbound");
$("callIn").onclick = () => startCall("inbound");
$("answer").onclick = answer;
$("hangup").onclick = hangup;

loadCfg();
