// Processo principal do Electron.
//  - Guarda as configuracoes LOCAIS (CRM + conta SIP) em userData.
//  - Sobe/para o motor (baresip) via engine.js.
//  - Repassa eventos da ligacao para a UI e para o CRM (/api/phone/events).
const { app, BrowserWindow, ipcMain, shell, screen, powerMonitor, dialog, Tray, Menu } = require("electron");
const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { Engine, localIpToward } = require("./engine");
const { Transcriber } = require("./transcriber");
const { CallJobs } = require("./calljobs");

// ---------------------------------------------------------------------------
// "Ligar pelo CRM": o CRM abre impactos://dial?n=&lead=&ext=&ts=&name=&sig=
// A assinatura (HMAC com o sha256 do token do dispositivo) prova que o link
// veio do CRM deste vendedor; vale 2 minutos. Link sem assinatura valida e
// ignorado: um site qualquer nao consegue fazer o softphone discar.
// ---------------------------------------------------------------------------
// A pasta de dados fica sempre a mesma (%APPDATA%\impactos-softphone), em dev e
// instalado: senao o app instalado ("ImpactOS Softphone") abriria sem a conta
// SIP, o token do CRM e as gravacoes ja salvas.
app.setPath("userData", path.join(app.getPath("appData"), "impactos-softphone"));
app.setAppUserModelId("br.com.grandeimpacto.softphone");

const PROTOCOL = "impactos";
if (process.defaultApp && process.argv.length >= 2) {
  // Rodando com `electron .` (dev): registra apontando para este projeto.
  app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
} else {
  app.setAsDefaultProtocolClient(PROTOCOL);
}
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit(); // ja tem um aberto: ele recebe o link pelo "second-instance"
}

// Numero vindo do CRM (E.164 sem +) -> discagem nacional: tira o 55.
function nationalNumber(n) {
  let d = String(n || "").replace(/\D/g, "");
  if (/^55\d{10,11}$/.test(d)) d = d.slice(2);
  return d;
}

function parseDialLink(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== PROTOCOL + ":") return null;
    const p = u.searchParams;
    const n = p.get("n") || "", lead = p.get("lead") || "", ext = p.get("ext") || "";
    const ts = Number(p.get("ts") || 0), sig = p.get("sig") || "";
    const s = loadSettings();
    if (!s.deviceToken) return { error: "Cole o token do CRM em Configuracoes > CRM para ligar pelo CRM." };
    const key = crypto.createHash("sha256").update(s.deviceToken.trim()).digest("hex");
    const want = crypto.createHmac("sha256", key).update(`${n}|${lead}|${ext}|${ts}`).digest("hex");
    const ok = sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
    if (!ok) return { error: "Link de ligacao invalido (o token do CRM neste app esta certo?)." };
    if (Math.abs(Date.now() - ts) > 2 * 60 * 1000) return { error: "Link de ligacao expirou. Clique em ligar de novo no CRM." };
    return { number: nationalNumber(n), leadId: lead || null, externalId: ext || null, leadName: p.get("name") || null };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// "Conectar o app" pelo CRM: impactos://pair?url=https://...&token=sfp_...
// So aceita o CRM oficial (ou o que ja esta configurado), confere com o CRM de
// quem e o token e pede confirmacao na tela: um site qualquer nao consegue
// desviar as ligacoes deste computador para outra conta.
// ---------------------------------------------------------------------------
const PAIR_HOSTS = ["grandeimpacto.com.br", "www.grandeimpacto.com.br"];

async function fetchPolicy(crmUrl, token) {
  const res = await fetch(crmUrl.replace(/\/+$/, "") + "/api/phone/policy", {
    headers: { "x-device-token": token },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return { status: res.status };
  return { status: 200, data: await res.json() };
}

async function handlePair(u) {
  const token = (u.searchParams.get("token") || "").trim();
  let host = "";
  try {
    const c = new URL(u.searchParams.get("url") || "");
    if (c.protocol === "https:") host = c.host;
  } catch {}
  let curHost = "";
  try { curHost = new URL(loadSettings().crmUrl).host; } catch {}
  if (!host || (!PAIR_HOSTS.includes(host) && host !== curHost) || !/^sfp_[a-f0-9]{20,100}$/.test(token)) {
    fileLog(`[app] link de conexao recusado (${host || "sem endereco"})`);
    return;
  }
  if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }

  let who = null;
  try {
    const r = await fetchPolicy("https://" + host, token);
    if (r.status === 200) who = r.data;
  } catch {}
  if (!who) {
    await dialog.showMessageBox(win, {
      type: "error",
      title: "Conectar ao CRM",
      message: "Nao consegui confirmar a conexao com o CRM.",
      detail: "Confira a internet e clique de novo em Conectar o app, em Configurar > Softphone no CRM.",
    });
    return;
  }
  const { response } = await dialog.showMessageBox(win, {
    type: "question",
    buttons: ["Conectar", "Cancelar"],
    defaultId: 0,
    cancelId: 1,
    title: "Conectar ao CRM",
    message: `Conectar este app ao CRM como ${who.userName}?`,
    detail: `${who.orgName ? who.orgName + " (" + host + ")" : host}\nAs ligacoes feitas neste computador vao ficar registradas no nome de ${who.userName}.`,
  });
  if (response !== 0) return;

  const before = loadSettings().record;
  const cur = loadSettings();
  cur.crmUrl = "https://" + host;
  cur.deviceToken = token;
  cur.policy = { record: !!who.record, transcribe: !!who.transcribe };
  saveSettings(cur);
  fileLog(`[app] conectado ao CRM como ${who.userName}`);
  toRenderer("crm:paired", { crmUrl: cur.crmUrl, deviceToken: token, userName: who.userName, policy: cur.policy });
  if (!before && loadSettings().record) restartForPolicy("gestor exige gravacao");
}

// Regras do gestor (gravar / transcrever obrigatorio): busca no CRM ao abrir,
// a cada 10 min e quando o token muda. Ficam salvas: valem mesmo sem internet
// e mesmo se o token for apagado, ate o CRM dizer o contrario.
async function syncPolicy(why) {
  const s = loadSettings();
  if (!s.deviceToken || !s.crmUrl) return;
  checkUpdate(why);
  try {
    const r = await fetchPolicy(s.crmUrl, s.deviceToken);
    if (r.status !== 200) return;
    const p = { record: !!r.data.record, transcribe: !!r.data.transcribe };
    const old = s.policy || {};
    if (old.record === p.record && old.transcribe === p.transcribe) return;
    const before = s.record;
    const cur = loadSettings();
    cur.policy = p;
    saveSettings(cur);
    fileLog(`[app] regras do gestor (${why}): gravar=${p.record} transcrever=${p.transcribe}`);
    toRenderer("policy:changed", p);
    if (!before && loadSettings().record) restartForPolicy("gestor exige gravacao");
  } catch {}
}

// ---------------------------------------------------------------------------
// Atualizacao: o app pergunta ao CRM (com o token do aparelho) qual e a versao
// mais nova publicada. Se for mais nova que a instalada, a tela mostra o aviso
// "Atualizar agora": o app baixa o instalador, confere o SHA-256 informado pelo
// CRM e roda. O instalador fecha o app, instala por cima (configuracoes,
// gravacoes e token ficam) e abre a versao nova sozinho.
// ---------------------------------------------------------------------------
let updateInfo = null; // { version, size, sha256 }
let updating = false;

function isNewer(a, b) {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}
function updatePayload() {
  return updateInfo ? { version: updateInfo.version, current: app.getVersion(), size: updateInfo.size } : null;
}

async function checkUpdate(why) {
  const s = loadSettings();
  if (!s.deviceToken || !s.crmUrl || updating) return;
  try {
    const res = await fetch(s.crmUrl.replace(/\/+$/, "") + "/api/phone/update", {
      headers: { "x-device-token": s.deviceToken },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return;
    const d = await res.json();
    const ok = typeof d.version === "string" && /^\d+\.\d+\.\d+$/.test(d.version) &&
      typeof d.sha256 === "string" && /^[a-f0-9]{64}$/.test(d.sha256) && isNewer(d.version, app.getVersion());
    const next = ok ? { version: d.version, size: Number(d.size) || 0, sha256: d.sha256 } : null;
    if (next && (!updateInfo || updateInfo.version !== next.version)) {
      fileLog(`[app] atualizacao disponivel (${why}): ${app.getVersion()} -> ${next.version}`);
    }
    updateInfo = next;
    toRenderer("update:status", updatePayload());
  } catch {}
}

async function installUpdate() {
  if (!updateInfo) return { ok: false, error: "Nenhuma atualizacao disponivel." };
  if (updating) return { ok: false, error: "A atualizacao ja esta em andamento." };
  if (engine && engine.calls.size > 0) return { ok: false, error: "Termine a ligacao antes de atualizar." };
  if (!app.isPackaged) return { ok: false, error: "Rodando pelo codigo-fonte: atualize com git pull." };
  updating = true;
  const info = updateInfo;
  const s = loadSettings();
  const dir = path.join(app.getPath("temp"), "impactos-update");
  const file = path.join(dir, `ImpactOS-Softphone-Setup-${info.version}.exe`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const res = await fetch(s.crmUrl.replace(/\/+$/, "") + "/api/phone/update/download", {
      headers: { "x-device-token": s.deviceToken },
    });
    if (!res.ok || !res.body) throw new Error(`o CRM respondeu ${res.status}`);
    const total = Number(res.headers.get("content-length")) || info.size;
    const h = crypto.createHash("sha256");
    const out = fs.createWriteStream(file);
    let got = 0, last = -1;
    for await (const chunk of res.body) {
      h.update(chunk);
      got += chunk.length;
      if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
      const pct = total ? Math.floor((got / total) * 100) : 0;
      if (pct !== last) { last = pct; toRenderer("update:progress", pct); }
    }
    await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
    if (h.digest("hex") !== info.sha256) {
      fs.rmSync(file, { force: true });
      throw new Error("o arquivo baixado nao confere; tente de novo");
    }
    if (engine && engine.calls.size > 0) throw new Error("Termine a ligacao antes de atualizar.");
    fileLog(`[app] instalando a versao ${info.version}`);
    spawn(file, [], { detached: true, stdio: "ignore" }).unref();
    setTimeout(() => app.quit(), 800);
    return { ok: true };
  } catch (e) {
    updating = false;
    fileLog(`[app] atualizacao falhou: ${e.message || e}`);
    // Os dados da versao podem ter vindo de um instalador ainda subindo:
    // busca de novo para o proximo clique ja usar os certos.
    checkUpdate("depois de falhar");
    return { ok: false, error: String(e.message || e) };
  }
}

// Gravacao so entra em vigor reiniciando o motor; nunca no meio de uma ligacao
// (o verificador de 10 s tenta de novo quando ela acabar).
let policyRestart = null;
function restartForPolicy(why) {
  policyRestart = why;
  if (engineWanted && engine && engine.calls.size === 0) {
    policyRestart = null;
    restartEngine(why);
  }
}

let rendererReady = false;
let pendingLinks = [];
function handleDeepLink(url) {
  try {
    const u = new URL(url);
    if (u.protocol === PROTOCOL + ":" && u.host === "pair") { handlePair(u); return; }
  } catch {}
  const req = parseDialLink(url);
  if (!req) return;
  fileLog(`[app] link do CRM: ${req.error ? "recusado (" + req.error + ")" : "discar " + req.number}`);
  showWindow();
  if (rendererReady) toRenderer("crm:dial", req);
  else pendingLinks.push(req);
}
app.on("second-instance", (_e, argv) => {
  const url = argv.find((a) => a.startsWith(PROTOCOL + "://"));
  if (url) handleDeepLink(url);
  else showWindow();
});
const { mergeAll } = require("./recording");

const SETTINGS_FILE = () => path.join(app.getPath("userData"), "settings.json");
const RECENTS_FILE = () => path.join(app.getPath("userData"), "recents.json");
const CONFIG_DIR = () => path.join(app.getPath("userData"), "engine-config");
const RECORDINGS_DIR = () => path.join(app.getPath("userData"), "recordings");
// Instalado: o motor vai fora do pacote do app (resources/engine), porque um
// .exe nao roda de dentro do app.asar. Em dev fica em ./engine.
const ENGINE_EXE = app.isPackaged
  ? path.join(process.resourcesPath, "engine", "baresip.exe")
  : path.join(__dirname, "engine", "baresip.exe");

const LOG_DIR = () => path.join(app.getPath("userData"), "logs");

let win = null;
let engine = null;
let engineWanted = false; // usuario mandou conectar (para religar sozinho)
const leadByExt = new Map(); // externalId -> { leadId, leadName } (enriquecido pelo CRM)

// Log tecnico em arquivo (inclui o trace SIP) para diagnosticar ligacao que nao
// sai. Fica so na maquina; gira em 5 MB (mantem 1 arquivo antigo).
let logStream = null;
function fileLog(line) {
  try {
    if (!logStream) {
      fs.mkdirSync(LOG_DIR(), { recursive: true });
      const f = path.join(LOG_DIR(), "softphone.log");
      try {
        if (fs.statSync(f).size > 5 * 1024 * 1024) fs.renameSync(f, path.join(LOG_DIR(), "softphone.old.log"));
      } catch {}
      logStream = fs.createWriteStream(f, { flags: "a" });
    }
    const d = new Date(); // hora local (o usuario fala "as 11h40")
    const p = (n, w = 2) => String(n).padStart(w, "0");
    const ts = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
    logStream.write(`${ts} ${line}\n`);
  } catch {}
}

function loadSettings() {
  let s;
  try {
    s = JSON.parse(fs.readFileSync(SETTINGS_FILE(), "utf8"));
  } catch {
    s = { crmUrl: "https://grandeimpacto.com.br", deviceToken: "", sipDomain: "", sipUser: "", sipPass: "" };
  }
  // Regra do gestor vale por cima da escolha do vendedor.
  const p = s.policy || {};
  if (p.transcribe) { s.record = true; s.transcribe = true; }
  else if (p.record) s.record = true;
  return s;
}

function saveSettings(s) {
  fs.mkdirSync(path.dirname(SETTINGS_FILE()), { recursive: true });
  fs.writeFileSync(SETTINGS_FILE(), JSON.stringify(s, null, 2));
}

function loadRecents() {
  try {
    return JSON.parse(fs.readFileSync(RECENTS_FILE(), "utf8"));
  } catch {
    return [];
  }
}

function addRecent(entry) {
  const list = loadRecents();
  list.unshift(entry);
  const trimmed = list.slice(0, 80);
  try {
    fs.mkdirSync(path.dirname(RECENTS_FILE()), { recursive: true });
    fs.writeFileSync(RECENTS_FILE(), JSON.stringify(trimmed, null, 2));
  } catch {}
  return trimmed;
}

function toRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// Manda o evento da ligacao para o CRM (mesma rota que o prototipo usava).
async function postCall(ev) {
  const s = loadSettings();
  if (!s.deviceToken || !s.crmUrl) return;
  const url = s.crmUrl.replace(/\/+$/, "") + "/api/phone/events";
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-device-token": s.deviceToken },
      body: JSON.stringify({
        externalId: ev.externalId,
        direction: ev.direction,
        number: ev.number,
        status: ev.status,
        durationSec: ev.durationSec || undefined,
        leadId: ev.leadId || undefined, // ligacao disparada pelo CRM
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      toRenderer("log", `CRM erro ${res.status}: ${data.error || "falha"}`);
    } else {
      if (ev.status === "ringing" || ev.status === "in_progress") {
        toRenderer("log", `CRM: ${ev.status} -> lead ${data.leadName || "nao casado"}`);
      }
      // Manda o lead casado para a UI mostrar o nome + botao "Abrir lead".
      if (data.leadId || data.leadName) {
        toRenderer("engine:lead", {
          externalId: ev.externalId,
          leadId: data.leadId || null,
          leadName: data.leadName || null,
        });
      }
    }
    return data;
  } catch (e) {
    toRenderer("log", "CRM sem conexao: " + e.message);
  }
}

// Pos-ligacao (gravacao -> CRM, transcricao local, analise SPIN no CRM).
let transcriber = null;
let jobs = null;
function ensureJobs() {
  if (jobs) return jobs;
  transcriber = new Transcriber(path.join(app.getPath("userData"), "whisper"), (m) => {
    fileLog("[stt] " + m);
    toRenderer("log", m);
  });
  jobs = new CallJobs({
    file: path.join(app.getPath("userData"), "calljobs.json"),
    getSettings: loadSettings,
    transcriber,
    log: (m) => { fileLog("[jobs] " + m); toRenderer("log", m); },
  });
  return jobs;
}

// Junta as partes da gravacao (sua voz + cliente) num .wav so. Nao mexe se ainda
// houver ligacao em andamento (os arquivos dela podem estar abertos). Se a
// ligacao e conhecida (externalId), agenda o envio ao CRM e a transcricao.
function mergeRecordings(leadName, externalId = null) {
  if (engine && engine.calls && engine.calls.size > 0) return;
  try {
    const res = mergeAll(RECORDINGS_DIR(), { leadName });
    const ok = res.filter((r) => r.file);
    for (const r of res) {
      if (r.file) {
        toRenderer("log", "Gravacao salva: " + path.basename(r.file));
        toRenderer("recording:saved", { file: path.basename(r.file), seconds: r.seconds });
      } else if (r.error) {
        toRenderer("log", "Falha ao juntar gravacao: " + r.error);
      }
    }
    // A gravacao desta ligacao e a mais recente que acabou de ser juntada.
    if (externalId && ok.length) {
      const newest = ok.reduce((a, b) => (b.mtime > a.mtime ? b : a));
      ensureJobs().add({ externalId, merged: newest.file, enc: newest.enc, dec: newest.dec });
    }
  } catch (e) {
    toRenderer("log", "Falha ao juntar gravacao: " + e.message);
  }
}

// Desfecho marcado no app ("Como foi?") -> mesma regra da Prospeccao no CRM.
async function postOutcome(externalId, outcome, note) {
  const s = loadSettings();
  if (!s.deviceToken || !s.crmUrl) return { ok: false, error: "CRM nao configurado." };
  try {
    const res = await fetch(s.crmUrl.replace(/\/+$/, "") + "/api/phone/outcome", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-device-token": s.deviceToken },
      body: JSON.stringify({ externalId, outcome, note: note || undefined }),
    });
    const d = await res.json().catch(() => ({}));
    fileLog(`[app] desfecho ${outcome}: ${res.status}`);
    return res.ok ? { ok: true } : { ok: false, error: d.error || `erro ${res.status}` };
  } catch (e) {
    return { ok: false, error: "Sem conexao com o CRM." };
  }
}

function ensureEngine() {
  if (engine) return engine;
  engine = new Engine({ enginePath: ENGINE_EXE, configDir: CONFIG_DIR() });
  engine.on("log", (m) => toRenderer("log", m));
  engine.on("raw", (l) => { if (l.trim()) fileLog(l); });
  engine.on("status", (st) => { fileLog(`[app] status: ${st.registered ? "online" : st.text}`); setTrayStatus(!!st.registered); toRenderer("engine:status", st); });
  engine.on("devices", (d) => toRenderer("engine:devices", d));
  engine.on("dialError", (e) => { fileLog(`[app] ${e.message}`); toRenderer("engine:dialError", e); });
  engine.on("call", async (ev) => {
    fileLog(`[app] call ${ev.direction} ${ev.number} ${ev.status}${ev.reason ? " (" + ev.reason + ")" : ""}`);
    const s = loadSettings();
    // Nao perturbe: recusa ligacao recebida automaticamente.
    if (ev.status === "ringing" && ev.direction === "inbound" && s.dnd) {
      engine.hangup();
      toRenderer("log", "Nao perturbe ativo: ligacao recusada.");
      return;
    }
    // Ligacao chegando com o app escondido na bandeja: a janela aparece.
    if (ev.status === "ringing" && ev.direction === "inbound") {
      showWindow();
      try { win.flashFrame(true); } catch {}
    }
    toRenderer("engine:call", ev); // UI (card/timer)
    const data = await postCall(ev); // CRM (historico + screen-pop)
    if (data && (data.leadId || data.leadName)) {
      leadByExt.set(ev.externalId, { leadId: data.leadId || null, leadName: data.leadName || null });
    }
    // Historico de chamadas recentes ao terminar.
    if (["completed", "missed", "rejected", "failed"].includes(ev.status)) {
      const lead = leadByExt.get(ev.externalId) || {};
      addRecent({
        direction: ev.direction,
        number: ev.number,
        status: ev.status,
        durationSec: ev.durationSec || 0,
        leadName: lead.leadName || null,
        leadId: lead.leadId || null,
        at: Date.now(),
      });
      leadByExt.delete(ev.externalId);
      toRenderer("recents:changed");
      // Gravacao: o motor fecha os .wav logo apos a ligacao cair; espera um
      // pouco e junta as duas vozes num arquivo so.
      if (s.record && ev.status === "completed") {
        setTimeout(() => mergeRecordings(lead.leadName, ev.externalId), 2500);
      }
    }
  });
  return engine;
}

// ---------------------------------------------------------------------------
// Bandeja (perto do relogio): fechar a janela NAO fecha o app. O ramal continua
// conectado e recebendo ligacoes; sair de verdade e pelo menu "Sair" do icone.
// Aberto junto com o Windows, o app ja comeca escondido na bandeja.
// ---------------------------------------------------------------------------
let tray = null;
let quitting = false;
const START_HIDDEN = process.argv.includes("--hidden");
const LOGIN_ARGS = ["--hidden"];

function showWindow() {
  if (!win || win.isDestroyed()) { createWindow(true); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function quitApp() {
  if (engine && engine.calls.size > 0) {
    const r = dialog.showMessageBoxSync(win && !win.isDestroyed() ? win : undefined, {
      type: "warning",
      buttons: ["Sair mesmo assim", "Cancelar"],
      defaultId: 1,
      cancelId: 1,
      title: "ImpactOS Softphone",
      message: "Tem uma ligacao em andamento. Sair vai derrubar a ligacao.",
    });
    if (r !== 0) return;
  }
  app.quit();
}

function setTrayStatus(online) {
  if (tray) tray.setToolTip(`ImpactOS Softphone (${online ? "conectado, recebendo ligacoes" : "desconectado"})`);
}

function createTray() {
  if (tray) return;
  tray = new Tray(path.join(__dirname, "build", "icon.ico"));
  setTrayStatus(false);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Abrir o Softphone", click: () => showWindow() },
    { type: "separator" },
    { label: "Sair (para de receber ligacoes)", click: () => quitApp() },
  ]));
  tray.on("click", () => showWindow());
  tray.on("double-click", () => showWindow());
}

function createWindow(forceShow = false) {
  const s = loadSettings();
  win = new BrowserWindow({
    show: forceShow || !START_HIDDEN,
    width: 560,
    height: 800,
    minWidth: 480,
    minHeight: 620,
    resizable: true,
    title: "ImpactOS Softphone",
    icon: path.join(__dirname, "build", "icon.ico"),
    autoHideMenuBar: true,
    alwaysOnTop: !!s.alwaysOnTop,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile("index.html");
  win.webContents.on("did-start-loading", () => { rendererReady = false; });
  win.on("close", (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    // Na primeira vez, explica onde o app foi parar.
    const cur = loadSettings();
    if (!cur.trayHintShown && tray) {
      try {
        tray.displayBalloon({
          iconType: "info",
          title: "O Softphone continua ligado",
          content: "Ele fica aqui perto do relogio recebendo ligacoes. Para sair, clique com o botao direito no icone e escolha Sair.",
        });
      } catch {}
      cur.trayHintShown = true;
      saveSettings(cur);
    }
  });

  // Posiciona no canto superior direito pra nao cobrir o CRM no navegador.
  try {
    const area = screen.getPrimaryDisplay().workArea;
    const [w] = win.getSize();
    win.setPosition(area.x + area.width - w - 24, area.y + 24);
  } catch {}
}

// --- IPC ---
ipcMain.handle("settings:get", () => loadSettings());
ipcMain.handle("app:version", () => app.getVersion());
ipcMain.handle("settings:save", (_e, s) => {
  // A regra do gestor so muda pelo CRM: a tela nao sobrescreve.
  const cur = loadSettings();
  const tokenChanged = (s.deviceToken || "") !== (cur.deviceToken || "") || (s.crmUrl || "") !== (cur.crmUrl || "");
  s.policy = cur.policy;
  saveSettings(s);
  if (tokenChanged) syncPolicy("token novo");
  return true;
});
ipcMain.handle("engine:ready", () => fs.existsSync(ENGINE_EXE));
async function startEngine(why) {
  const s = loadSettings();
  if (!s.sipDomain || !s.sipUser || !s.sipPass) {
    return { ok: false, error: "Preencha dominio, usuario e senha SIP." };
  }
  const recDir = RECORDINGS_DIR();
  if (s.record) { try { fs.mkdirSync(recDir, { recursive: true }); } catch {} }
  engineWanted = true;
  starting = true;
  fileLog(`[app] iniciando motor (${why})`);
  try {
    await ensureEngine().start({
      domain: s.sipDomain, user: s.sipUser, pass: s.sipPass,
      audioIn: s.audioIn, audioOut: s.audioOut, ringtone: s.ringtone,
      record: !!s.record, recordPath: recDir,
      micGain: s.micGain, playGain: s.playGain,
    });
  } finally {
    starting = false;
  }
  return { ok: true };
}
let starting = false;

// Religa o motor quando a rede muda (Wi-Fi trocou, cabo, VPN) ou o PC volta da
// suspensao: o registro/NAT antigos ficam invalidos e o "online" mentiria.
let restarting = false;
async function restartEngine(why) {
  if (!engineWanted || restarting) return;
  if (engine && engine.calls.size > 0) return; // nunca derruba ligacao em curso
  restarting = true;
  try {
    toRenderer("log", `Reconectando (${why})...`);
    await startEngine(why);
  } finally {
    restarting = false;
  }
}
setInterval(async () => {
  if (policyRestart && engineWanted && engine && engine.calls.size === 0 && !restarting && !starting) {
    const why = policyRestart;
    policyRestart = null;
    restartEngine(why);
    return;
  }
  if (!engineWanted || !engine || !engine.netInfo.proxyIp || restarting || starting) return;
  const ip = await localIpToward(engine.netInfo.proxyIp, engine.netInfo.proxyPort);
  if (ip && ip !== engine.netInfo.localIp) restartEngine(`rede mudou: ${engine.netInfo.localIp || "?"} -> ${ip}`);
  else if (!engine.running) restartEngine("motor parou");
}, 10000);

ipcMain.handle("engine:start", () => startEngine("usuario"));
ipcMain.handle("engine:stop", async () => { engineWanted = false; if (engine) await engine.stop(); return true; });
ipcMain.handle("call:dial", (_e, number, meta) => {
  const r = ensureEngine().dial(number, meta || null);
  fileLog(`[app] discar ${number}${meta && meta.leadId ? " (lead do CRM)" : ""}: ${r}`);
  return r;
});
// A UI terminou de carregar e ligou o motor: entrega os links que chegaram antes.
ipcMain.handle("crm:ready", () => {
  rendererReady = true;
  const list = pendingLinks;
  pendingLinks = [];
  return list;
});
// Volume do microfone / da chamada: salva e aplica na hora (ate no meio da ligacao).
ipcMain.handle("audio:gain", (_e, g) => {
  const s = loadSettings();
  if (g && g.micGain !== undefined) s.micGain = Number(g.micGain);
  if (g && g.playGain !== undefined) s.playGain = Number(g.playGain);
  saveSettings(s);
  if (engine && engine.running) engine.setGain(g || {});
  return true;
});
ipcMain.handle("call:hangup", () => { if (engine) engine.hangup(); return true; });
ipcMain.handle("call:answer", () => { if (engine) engine.answer(); return true; });
ipcMain.handle("lead:open", (_e, leadId) => {
  const s = loadSettings();
  if (!leadId || !s.crmUrl) return false;
  shell.openExternal(s.crmUrl.replace(/\/+$/, "") + "/leads/" + leadId);
  return true;
});
ipcMain.handle("recents:get", () => loadRecents());
ipcMain.handle("recents:clear", () => {
  try { fs.writeFileSync(RECENTS_FILE(), "[]"); } catch {}
  return true;
});
ipcMain.handle("win:alwaysOnTop", (_e, on) => {
  if (win) win.setAlwaysOnTop(!!on);
  const s = loadSettings(); s.alwaysOnTop = !!on; saveSettings(s);
  return true;
});
ipcMain.handle("app:autoLaunch", (_e, on) => {
  app.setLoginItemSettings({ openAtLogin: !!on, args: LOGIN_ARGS });
  const s = loadSettings(); s.autoLaunch = !!on; saveSettings(s);
  return true;
});
ipcMain.handle("recordings:open", () => {
  const dir = RECORDINGS_DIR();
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  shell.openPath(dir);
  return true;
});

ipcMain.handle("update:get", () => updatePayload());
ipcMain.handle("update:install", () => installUpdate());
ipcMain.handle("call:outcome", (_e, externalId, outcome, note) => postOutcome(externalId, outcome, note));
ipcMain.handle("transcriber:status", () => {
  const s = loadSettings();
  const kind = s.transcribeModel === "small" ? "small" : "turbo";
  ensureJobs();
  return { installed: transcriber.isInstalled(kind), kind, pending: jobs.pending() };
});
// Baixa o transcritor ao ligar a opcao (progresso vai para a tela).
ipcMain.handle("transcriber:install", async () => {
  const s = loadSettings();
  const kind = s.transcribeModel === "small" ? "small" : "turbo";
  ensureJobs();
  try {
    await transcriber.install(kind, (name, pct) => toRenderer("transcriber:progress", { name, pct }));
    jobs.run();
    return { ok: true };
  } catch (e) {
    fileLog("[stt] instalacao falhou: " + e.message);
    return { ok: false, error: e.message };
  }
});

ipcMain.handle("logs:open", () => {
  try { fs.mkdirSync(LOG_DIR(), { recursive: true }); } catch {}
  shell.openPath(LOG_DIR());
  return true;
});

app.whenReady().then(() => {
  if (!gotLock) return; // segunda instancia: so repassou o link e esta saindo
  try { app.setLoginItemSettings({ openAtLogin: !!loadSettings().autoLaunch, args: LOGIN_ARGS }); } catch {}
  createTray();
  createWindow();
  // Aberto por um link do CRM (app estava fechado): o link vem no argv.
  const firstUrl = process.argv.find((a) => a.startsWith(PROTOCOL + "://"));
  if (firstUrl) handleDeepLink(firstUrl);
  powerMonitor.on("resume", () => setTimeout(() => restartEngine("PC voltou da suspensao"), 2500));
  powerMonitor.on("unlock-screen", () => {
    if (engine && engineWanted && !engine.registered) restartEngine("tela desbloqueada sem registro");
  });
  // Junta gravacoes que ficaram pendentes (app fechado no meio, versao antiga)
  // e retoma envios/transcricoes que nao terminaram.
  setTimeout(() => { mergeRecordings(null); ensureJobs().run(); }, 3000);
  // Regras do gestor (gravar/transcrever obrigatorio).
  setTimeout(() => syncPolicy("abrindo o app"), 2000);
  setInterval(() => syncPolicy("verificacao periodica"), 10 * 60 * 1000);
});
app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
// Saindo de verdade (menu Sair, atualizacao, desligar o PC): desregistra o ramal
// antes, para a central nao ficar tocando num aparelho que nao existe mais.
app.on("before-quit", async (e) => {
  quitting = true;
  if (engine) {
    e.preventDefault();
    engineWanted = false;
    const eng = engine;
    engine = null;
    try { await eng.stop(); } catch {}
    app.quit();
  }
});
app.on("window-all-closed", async () => {
  engineWanted = false;
  // Desregistra no servidor antes de sair (ate 1,5 s).
  if (engine) await engine.stop();
  if (process.platform !== "darwin") app.quit();
});
