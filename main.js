// Processo principal do Electron.
//  - Guarda as configuracoes LOCAIS (CRM + conta SIP) em userData.
//  - Sobe/para o motor (baresip) via engine.js.
//  - Repassa eventos da ligacao para a UI e para o CRM (/api/phone/events).
const { app, BrowserWindow, ipcMain, shell, screen } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { Engine } = require("./engine");
const { mergeAll } = require("./recording");

const SETTINGS_FILE = () => path.join(app.getPath("userData"), "settings.json");
const RECENTS_FILE = () => path.join(app.getPath("userData"), "recents.json");
const CONFIG_DIR = () => path.join(app.getPath("userData"), "engine-config");
const RECORDINGS_DIR = () => path.join(app.getPath("userData"), "recordings");
const ENGINE_EXE = path.join(__dirname, "engine", "baresip.exe");

let win = null;
let engine = null;
const leadByExt = new Map(); // externalId -> { leadId, leadName } (enriquecido pelo CRM)

function loadSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE(), "utf8"));
  } catch {
    return { crmUrl: "https://grandeimpacto.com.br", deviceToken: "", sipDomain: "", sipUser: "", sipPass: "" };
  }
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

// Junta as partes da gravacao (sua voz + cliente) num .wav so. Nao mexe se ainda
// houver ligacao em andamento (os arquivos dela podem estar abertos).
function mergeRecordings(leadName) {
  if (engine && engine.calls && engine.calls.size > 0) return;
  try {
    const res = mergeAll(RECORDINGS_DIR(), { leadName });
    for (const r of res) {
      if (r.file) {
        toRenderer("log", "Gravacao salva: " + path.basename(r.file));
        toRenderer("recording:saved", { file: path.basename(r.file), seconds: r.seconds });
      } else if (r.error) {
        toRenderer("log", "Falha ao juntar gravacao: " + r.error);
      }
    }
  } catch (e) {
    toRenderer("log", "Falha ao juntar gravacao: " + e.message);
  }
}

function ensureEngine() {
  if (engine) return engine;
  engine = new Engine({ enginePath: ENGINE_EXE, configDir: CONFIG_DIR() });
  engine.on("log", (m) => toRenderer("log", m));
  engine.on("status", (st) => toRenderer("engine:status", st));
  engine.on("devices", (d) => toRenderer("engine:devices", d));
  engine.on("call", async (ev) => {
    const s = loadSettings();
    // Nao perturbe: recusa ligacao recebida automaticamente.
    if (ev.status === "ringing" && ev.direction === "inbound" && s.dnd) {
      engine.hangup();
      toRenderer("log", "Nao perturbe ativo: ligacao recusada.");
      return;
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
        setTimeout(() => mergeRecordings(lead.leadName), 2500);
      }
    }
  });
  return engine;
}

function createWindow() {
  const s = loadSettings();
  win = new BrowserWindow({
    width: 560,
    height: 800,
    minWidth: 480,
    minHeight: 620,
    resizable: true,
    title: "ImpactOS Softphone",
    alwaysOnTop: !!s.alwaysOnTop,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile("index.html");

  // Posiciona no canto superior direito pra nao cobrir o CRM no navegador.
  try {
    const area = screen.getPrimaryDisplay().workArea;
    const [w] = win.getSize();
    win.setPosition(area.x + area.width - w - 24, area.y + 24);
  } catch {}
}

// --- IPC ---
ipcMain.handle("settings:get", () => loadSettings());
ipcMain.handle("settings:save", (_e, s) => { saveSettings(s); return true; });
ipcMain.handle("engine:ready", () => fs.existsSync(ENGINE_EXE));
ipcMain.handle("engine:start", () => {
  const s = loadSettings();
  if (!s.sipDomain || !s.sipUser || !s.sipPass) {
    return { ok: false, error: "Preencha dominio, usuario e senha SIP." };
  }
  const recDir = RECORDINGS_DIR();
  if (s.record) { try { fs.mkdirSync(recDir, { recursive: true }); } catch {} }
  ensureEngine().start({
    domain: s.sipDomain, user: s.sipUser, pass: s.sipPass,
    audioIn: s.audioIn, audioOut: s.audioOut, ringtone: s.ringtone,
    audioProfile: s.audioProfile,
    record: !!s.record, recordPath: recDir,
  });
  return { ok: true };
});
ipcMain.handle("engine:stop", () => { if (engine) engine.stop(); return true; });
ipcMain.handle("call:dial", (_e, number) => { ensureEngine().dial(number); return true; });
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
  app.setLoginItemSettings({ openAtLogin: !!on });
  const s = loadSettings(); s.autoLaunch = !!on; saveSettings(s);
  return true;
});
ipcMain.handle("recordings:open", () => {
  const dir = RECORDINGS_DIR();
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  shell.openPath(dir);
  return true;
});

app.whenReady().then(() => {
  try { app.setLoginItemSettings({ openAtLogin: !!loadSettings().autoLaunch }); } catch {}
  createWindow();
  // Junta gravacoes que ficaram pendentes (app fechado no meio, versao antiga).
  setTimeout(() => mergeRecordings(null), 3000);
});
app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
app.on("window-all-closed", () => {
  if (engine) engine.stop();
  if (process.platform !== "darwin") app.quit();
});
