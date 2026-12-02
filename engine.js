// Motor SIP (baresip) controlado pelo processo principal do Electron.
//
// O que este modulo faz:
//  1. Escreve a config/conta do baresip a partir das credenciais SIP que o
//     usuario digitou (ficam so na maquina, em userData).
//  2. Sobe o baresip como processo filho, headless, apontando para essa config.
//  3. Abre o canal de controle ctrl_tcp (JSON por netstring) e:
//       - manda comandos (dial/hangup/accept);
//       - escuta os eventos reais da ligacao e os normaliza para o CRM.
//
// Formato do ctrl_tcp: netstring "<tamanho>:<json>," nos dois sentidos.

const { spawn, execFileSync } = require("node:child_process");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const CTRL_HOST = "127.0.0.1";
const CTRL_PORT = 4444;

// Status normalizados que o CRM entende (iguais ao /api/phone/events).
const CRM = {
  RINGING: "ringing",
  IN_PROGRESS: "in_progress",
  COMPLETED: "completed",
  MISSED: "missed",
  FAILED: "failed",
};

function buildConfig({ audioPath, audioIn, audioOut, ringtone, record, recordPath }) {
  // audioPath aponta para os .wav (ring/busy) que vem junto do motor.
  const ap = audioPath ? audioPath.replace(/\\/g, "/") : "";
  const outDev = audioOut || "default";
  const inDev = audioIn || "default";
  // Gravacao: carregar o modulo sndfile grava toda ligacao (2 .wav por chamada,
  // enc = sua voz, dec = a do cliente) na pasta snd_path.
  const rec = record
    ? `module\t\t\tsndfile.dll\nsnd_path\t\t${(recordPath || ".").replace(/\\/g, "/")}\n`
    : "";
  return `#
# baresip - ImpactOS Softphone (gerado automaticamente; nao editar a mao)
#
sip_trans_def		udp
sip_tos			160

call_local_timeout	120
call_max_calls		4
call_hold_other_calls	yes
call_accept		no

${ap ? `audio_path\t\t${ap}` : "#audio_path"}
audio_player		wasapi,${outDev}
audio_source		wasapi,${inDev}
audio_alert		wasapi,${outDev}
audio_level		no
# Placa de som sempre a 48 kHz: o motor (auresamp, FIR) converte o G.711 de
# 8 kHz. Sem isso o wasapi abre a 8 kHz e o Windows reamostra no modo
# SRC_DEFAULT_QUALITY, que gera "espelhos" agudos da voz (chiado so quando a
# pessoa fala). A gravacao (sndfile) segue em 8 kHz, antes da conversao.
auplay_srate		48000
ausrc_srate		48000
ausrc_format		s16
auplay_format		s16
auenc_format		s16
audec_format		s16
audio_buffer		20-60
audio_telev_pt		101

rtp_tos			184
audio_jitter_buffer_type	adaptive
audio_jitter_buffer_ms	40-120
audio_jitter_buffer_size	50
rtp_stats		no

# Modulos (build estatico: o nome .dll casa com o modulo embutido)
module			wincons.dll
module			g711.dll
module			opus.dll
module			auconv.dll
module			auresamp.dll
module			wasapi.dll
${rec}module			uuid.dll
module			stun.dll
module			turn.dll
module			ice.dll

module_app		account.dll
module_app		contact.dll
module_app		menu.dll
module_app		ctrl_tcp.dll
module_app		netroam.dll

# Controle local (so 127.0.0.1): e por aqui que o app dirige as ligacoes.
ctrl_tcp_listen		${CTRL_HOST}:${CTRL_PORT}

opus_bitrate		28000
ring_aufile		${ringtone === "none" ? "none" : "ring.wav"}
# Sem o "placar" de bitrate impresso varias vezes por segundo durante a ligacao.
statmode_default	off
`;
}

function buildAccounts({ domain, user, pass }) {
  // So G.711: com Opus na oferta a ligacao nao completa no FalePaco (02/12).
  // PCMU primeiro: com PCMA o servidor entregava a voz com ruido granulado
  // (provavel conversao mu-law -> A-law no caminho). Teste em 02/12.
  return `#
# Conta SIP - LOCAL, so nesta maquina. Nao vai para o repositorio nem o servidor.
#
<sip:${user}@${domain};transport=udp>;auth_user=${user};auth_pass=${pass};regint=300;audio_codecs=pcmu,pcma;mwi=no;pubint=0
`;
}

// Extrai o numero/usuario de uma SIP URI "sip:5511...@dominio".
function numberFromUri(uri) {
  if (!uri) return "";
  const m = String(uri).match(/sip:([^@;>]+)/i);
  return m ? m[1] : String(uri);
}

class Engine extends EventEmitter {
  constructor({ enginePath, configDir }) {
    super();
    this.enginePath = enginePath; // .../engine/baresip.exe
    this.configDir = configDir; // pasta de config gerada (userData)
    this.proc = null;
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.calls = new Map(); // id -> { direction, number, establishedAt, ringingSent, terminal }
    this.running = false;
    this._reconnectTimer = null;
    this.devices = { inputs: [], outputs: [] }; // dispositivos de audio detectados
  }

  log(msg) {
    this.emit("log", msg);
  }

  engineReady() {
    return !!this.enginePath && fs.existsSync(this.enginePath);
  }

  start(opts) {
    if (this.running) this.stop();
    if (!this.engineReady()) {
      this.emit("status", { registered: false, text: "Motor nao encontrado. Rode `npm run engine:fetch`." });
      return;
    }
    this.devices = { inputs: [], outputs: [] };
    const engineRoot = path.dirname(this.enginePath);
    const audioPath = path.join(engineRoot, "share", "baresip");

    fs.mkdirSync(this.configDir, { recursive: true });
    fs.writeFileSync(
      path.join(this.configDir, "config"),
      buildConfig({
        audioPath,
        audioIn: opts.audioIn,
        audioOut: opts.audioOut,
        ringtone: opts.ringtone,
        record: opts.record,
        recordPath: opts.recordPath,
      })
    );
    fs.writeFileSync(path.join(this.configDir, "accounts"), buildAccounts(opts));

    // Mata qualquer baresip orfao (de sessoes/crashes anteriores) para liberar
    // a porta de controle; senao o nosso motor nao sobe o ctrl_tcp e trava em
    // "conectando...".
    try { execFileSync("taskkill", ["/F", "/IM", "baresip.exe", "/T"], { stdio: "ignore" }); } catch {}

    this.emit("status", { registered: false, text: "Subindo o motor..." });
    // -4: so IPv4 (operadoras BR sao IPv4; com IPv6/VPN na maquina o motor
    //     podia mandar a ligacao pela rede errada e dar 408).
    // -c: log sem codigos de cor. (Para diagnostico, -s liga o trace SIP.)
    this.proc = spawn(this.enginePath, ["-4", "-c", "-f", this.configDir], {
      cwd: engineRoot,
      windowsHide: true,
    });
    this.running = true;

    this.proc.stdout.on("data", (d) => this._onEngineStdout(d.toString()));
    // O "registered successfully" sai no stderr; passamos pelo mesmo parser.
    this.proc.stderr.on("data", (d) => this._onEngineStdout(d.toString()));
    this.proc.on("exit", (code) => {
      this.log(`baresip saiu (code=${code})`);
      this.running = false;
      this.emit("status", { registered: false, text: "Motor parado." });
    });

    this._connectCtrl();
  }

  stop() {
    this.running = false;
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    if (this.sock) {
      try { this.sock.destroy(); } catch {}
      this.sock = null;
    }
    if (this.proc) {
      try { this.proc.kill(); } catch {}
      this.proc = null;
    }
    this.calls.clear();
  }

  // Alguns eventos de registro tambem chegam no stdout; usamos como fallback.
  _onEngineStdout(text) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      this.log(line.trim());
      if (/registered successfully/i.test(line)) {
        this.emit("status", { registered: true, text: "Registrado no FalePaco." });
      }
      // Dispositivos de audio detectados pelo wasapi na inicializacao.
      const md = line.match(/wasapi\/device\/(play|src):\s*(.+)$/i);
      if (md) {
        const name = md[2].replace(/\s*\(\{.*\}\)\s*$/, "").trim();
        const arr = md[1].toLowerCase() === "play" ? this.devices.outputs : this.devices.inputs;
        if (name && !arr.includes(name)) arr.push(name);
      }
      if (/baresip is ready/i.test(line)) {
        this.emit("devices", { inputs: [...this.devices.inputs], outputs: [...this.devices.outputs] });
      }
    }
  }

  _connectCtrl() {
    if (!this.running) return;
    const sock = net.connect(CTRL_PORT, CTRL_HOST);
    this.sock = sock;
    sock.on("connect", () => {
      this.log("ctrl_tcp conectado");
      // NAO rebaixar o status aqui: o registro pode ter acontecido ANTES de a
      // gente conectar (~30ms). So perguntamos o status atual (reginfo).
      this._send("reginfo");
      setTimeout(() => this._send("reginfo"), 1500);
      setTimeout(() => this._send("reginfo"), 4000);
    });
    sock.on("data", (d) => this._onCtrlData(d));
    sock.on("error", () => {});
    sock.on("close", () => {
      if (this.running) {
        // baresip ainda esta subindo o listener; tenta de novo.
        this._reconnectTimer = setTimeout(() => this._connectCtrl(), 500);
      }
    });
  }

  // Desempacota netstrings "<len>:<json>," e trata cada mensagem.
  _onCtrlData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const colon = this.buf.indexOf(0x3a); // ':'
      if (colon < 0) return;
      const len = parseInt(this.buf.slice(0, colon).toString("ascii"), 10);
      if (!Number.isFinite(len)) { this.buf = Buffer.alloc(0); return; }
      const start = colon + 1;
      if (this.buf.length < start + len + 1) return; // ainda nao chegou tudo
      const json = this.buf.slice(start, start + len).toString("utf8");
      this.buf = this.buf.slice(start + len + 1); // pula a virgula final
      try {
        this._handleMessage(JSON.parse(json));
      } catch (e) {
        this.log("ctrl_tcp json invalido: " + e.message);
      }
    }
  }

  _handleMessage(msg) {
    if (msg.response) {
      // Resposta do reginfo: se algum ramal esta "OK ... Expires Ns", registrado.
      // Limpa os codigos de cor ANSI (o "OK" vem colado neles, ex.: "\x1b[32mOK").
      const data = (typeof msg.data === "string" ? msg.data : "").replace(/\u001B\[[0-9;]*m/g, "");
      if (/Expires\s+\d+\s*s/i.test(data) && /\bOK\b/.test(data)) {
        this.emit("status", { registered: true, text: "Registrado." });
      }
      return;
    }
    const type = msg.type || msg.event;
    if (!type) return;

    switch (type) {
      case "REGISTER_OK":
        this.emit("status", { registered: true, text: "Registrado no FalePaco." });
        return;
      case "REGISTER_FAIL":
        this.emit("status", { registered: false, text: "Falha no registro SIP (ver usuario/senha)." });
        return;
      case "UNREGISTERING":
        this.emit("status", { registered: false, text: "Desregistrando..." });
        return;
    }

    if (!String(msg.class || "").includes("call") && !String(type).startsWith("CALL_")) return;

    const id = msg.id || msg.call_id || "";
    if (!id) return;
    const peer = numberFromUri(msg.peeruri || msg.peer);
    const direction = (msg.direction === "incoming") ? "inbound" : "outbound";

    let call = this.calls.get(id);
    if (!call) {
      call = { direction, number: peer, establishedAt: null, ringingSent: false, terminal: false };
      this.calls.set(id, call);
    }
    if (peer && !call.number) call.number = peer;

    const externalId = "baresip_" + id;

    switch (type) {
      case "CALL_INCOMING":
      case "CALL_RINGING":
      case "CALL_OUTGOING":
      case "CALL_PROGRESS": {
        if (!call.ringingSent) {
          call.ringingSent = true;
          this._emitCall(externalId, call, CRM.RINGING);
        }
        return;
      }
      case "CALL_ANSWERED":
      case "CALL_ESTABLISHED": {
        // O motor manda ANSWERED e ESTABLISHED; avisa o CRM uma vez so.
        if (call.establishedAt) return;
        call.establishedAt = Date.now();
        this._emitCall(externalId, call, CRM.IN_PROGRESS);
        return;
      }
      case "CALL_CLOSED": {
        if (call.terminal) { this.calls.delete(id); return; }
        call.terminal = true;
        const durationSec = call.establishedAt ? Math.round((Date.now() - call.establishedAt) / 1000) : 0;
        const status = call.establishedAt ? CRM.COMPLETED : CRM.MISSED;
        this._emitCall(externalId, call, status, { durationSec, reason: msg.param || "" });
        this.calls.delete(id);
        return;
      }
      default:
        return;
    }
  }

  _emitCall(externalId, call, status, extra = {}) {
    this.emit("call", {
      externalId,
      direction: call.direction,
      number: call.number,
      status,
      durationSec: extra.durationSec || 0,
      reason: extra.reason || "",
    });
  }

  // --- comandos ---
  _send(command, params = "") {
    if (!this.sock || this.sock.destroyed) { this.log("ctrl_tcp offline; comando ignorado: " + command); return; }
    const json = JSON.stringify({ command, params });
    const payload = Buffer.from(json, "utf8");
    const ns = Buffer.concat([Buffer.from(`${payload.length}:`, "ascii"), payload, Buffer.from(",", "ascii")]);
    this.sock.write(ns);
  }

  dial(number) { this._send("dial", String(number || "").trim()); }
  hangup() { this._send("hangup"); }
  answer() { this._send("accept"); }
}

module.exports = { Engine };
