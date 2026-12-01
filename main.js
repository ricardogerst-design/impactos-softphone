// Processo principal do Electron: só abre a janela. Toda a lógica do protótipo
// (pareamento + envio de eventos ao CRM) está no renderer (index.html/renderer.js).
// O motor SIP real (áudio/registro no FalePaco) entra depois, provavelmente como
// um processo nativo ao lado (baresip/PJSUA) controlado por este main.
const { app, BrowserWindow } = require("electron");

function createWindow() {
  const win = new BrowserWindow({
    width: 440,
    height: 680,
    resizable: true,
    title: "ImpactOS Softphone",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile("index.html");
}

app.whenReady().then(createWindow);

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
