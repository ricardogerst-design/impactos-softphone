// Ponte segura entre o renderer (UI) e o processo principal.
// Expoe window.sfp com metodos de comando e assinatura de eventos.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("sfp", {
  getSettings: () => ipcRenderer.invoke("settings:get"),
  saveSettings: (s) => ipcRenderer.invoke("settings:save", s),
  setGain: (g) => ipcRenderer.invoke("audio:gain", g),
  engineReady: () => ipcRenderer.invoke("engine:ready"),
  startEngine: () => ipcRenderer.invoke("engine:start"),
  stopEngine: () => ipcRenderer.invoke("engine:stop"),
  dial: (number, meta) => ipcRenderer.invoke("call:dial", number, meta || null),
  crmReady: () => ipcRenderer.invoke("crm:ready"),
  sendOutcome: (externalId, outcome, note) => ipcRenderer.invoke("call:outcome", externalId, outcome, note),
  transcriberStatus: () => ipcRenderer.invoke("transcriber:status"),
  installTranscriber: () => ipcRenderer.invoke("transcriber:install"),
  onTranscriberProgress: (cb) => ipcRenderer.on("transcriber:progress", (_e, d) => cb(d)),
  onCrmDial: (cb) => ipcRenderer.on("crm:dial", (_e, d) => cb(d)),
  onCrmPaired: (cb) => ipcRenderer.on("crm:paired", (_e, d) => cb(d)),
  onPolicy: (cb) => ipcRenderer.on("policy:changed", (_e, p) => cb(p)),
  hangup: () => ipcRenderer.invoke("call:hangup"),
  answer: () => ipcRenderer.invoke("call:answer"),
  openLead: (leadId) => ipcRenderer.invoke("lead:open", leadId),
  getRecents: () => ipcRenderer.invoke("recents:get"),
  clearRecents: () => ipcRenderer.invoke("recents:clear"),
  setAlwaysOnTop: (on) => ipcRenderer.invoke("win:alwaysOnTop", on),
  setAutoLaunch: (on) => ipcRenderer.invoke("app:autoLaunch", on),
  openRecordings: () => ipcRenderer.invoke("recordings:open"),
  openLogs: () => ipcRenderer.invoke("logs:open"),

  onStatus: (cb) => ipcRenderer.on("engine:status", (_e, st) => cb(st)),
  onCall: (cb) => ipcRenderer.on("engine:call", (_e, ev) => cb(ev)),
  onLead: (cb) => ipcRenderer.on("engine:lead", (_e, d) => cb(d)),
  onDevices: (cb) => ipcRenderer.on("engine:devices", (_e, d) => cb(d)),
  onRecents: (cb) => ipcRenderer.on("recents:changed", () => cb()),
  onRecordingSaved: (cb) => ipcRenderer.on("recording:saved", (_e, d) => cb(d)),
  onLog: (cb) => ipcRenderer.on("log", (_e, m) => cb(m)),
  onDialError: (cb) => ipcRenderer.on("engine:dialError", (_e, d) => cb(d)),
});
