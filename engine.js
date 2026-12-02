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
const dgram = require("node:dgram");
const dns = require("node:dns");
const { EventEmitter } = require("node:events");

// ---------------------------------------------------------------------------
// Rede: por que o app resolve o servidor SIP por conta propria (02/12/2026)
//
// 1. DNS: o baresip tem cliente DNS proprio e, a cada REGISTER/INVITE, consulta
//    NAPTR -> SRV -> A. Muitos roteadores domesticos nao respondem SRV (o do
//    Ricardo levava 4,3 s e depois "No response from server"), entao a ligacao
//    ficava segurando ou falhava calada e o "online" continuava verde. Aqui o
//    Node resolve o dominio pelo resolvedor do Windows (com cache e fallback em
//    DNS publico) e o motor manda tudo direto para o IP (outbound proxy).
// 2. Interface: programas como o modulo de banco (Warsaw/Topaz) criam placas de
//    rede falsas com IP publico. O baresip escutava nelas tambem e, se a consulta
//    de rota falhasse, caia na PRIMEIRA placa da lista (a falsa). Agora o motor
//    fica preso ao IP que o Windows usa de fato para chegar no servidor.
// ---------------------------------------------------------------------------

function parseHostPort(domain) {
  const m = String(domain || "").trim().match(/^\[?([^\]]+?)\]?(?::(\d+))?$/);
  return { host: m ? m[1] : String(domain || "").trim(), port: m && m[2] ? Number(m[2]) : 5060 };
}

async function resolveSipServer(host) {
  if (net.isIPv4(host)) return host;
  try {
    const r = await dns.promises.lookup(host, { family: 4 });
    if (r && r.address) return r.address;
  } catch {}
  for (const server of ["1.1.1.1", "8.8.8.8"]) {
    try {
      const res = new dns.promises.Resolver({ timeout: 2000, tries: 1 });
      res.setServers([server]);
      const a = await res.resolve4(host);
      if (a && a[0]) return a[0];
    } catch {}
  }
  return null;
}

// IP local que o Windows usa para chegar em `ip` (sem mandar nenhum pacote).
function localIpToward(ip, port = 5060) {
  return new Promise((resolve) => {
    const s = dgram.createSocket("udp4");
    const done = (v) => { try { s.close(); } catch {} resolve(v); };
    s.on("error", () => done(null));
    try {
      s.connect(port, ip, () => {
        try {
          const a = s.address().address;
          done(a && !a.startsWith("169.254.") && a !== "0.0.0.0" ? a : null);
        } catch { done(null); }
      });
    } catch { done(null); }
    setTimeout(() => done(null), 1500);
  });
}

// Motivo do fim da ligacao (texto do motor) -> frase para o usuario.
function friendlyReason(reason) {
  const r = String(reason || "");
  const code = (r.match(/\b([3-6]\d\d)\b/) || [])[1];
  switch (code) {
    case "404": case "484": case "604": return "Numero invalido ou inexistente.";
    case "486": case "600": return "Numero ocupado.";
    case "480": case "408": return "O numero nao atendeu ou a operadora nao respondeu.";
    case "403": return "Ligacao recusada pela operadora (verifique plano/creditos).";
    case "401": case "407": return "Falha de autenticacao no provedor (verifique usuario/senha).";
    case "487": return "";
    case "503": case "502": case "500": case "504": return "Operadora indisponivel no momento. Tente de novo.";
    case "603": return "Ligacao recusada.";
  }
  if (/timed out|timeout/i.test(r)) return "Sem resposta do servidor de telefonia. Verifique a internet.";
  if (/refused|unreachable|network/i.test(r)) return "Sem conexao com o servidor de telefonia.";
  return "";
}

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

// Ganho: 1 = normal, ate 4x no app (o motor aceita ate 8x e nunca deixa estourar).
function gainVal(g) {
  const n = Number(g);
  return Number.isFinite(n) && n > 0 ? Math.min(4, Math.max(0.5, n)).toFixed(2) : "1.00";
}

function buildConfig({ audioPath, audioIn, audioOut, ringtone, record, recordPath, localIp, micGain, playGain }) {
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
${localIp ? `net_interface\t\t${localIp}` : "#net_interface"}
net_af			ipv4
# DNS de reserva se o do roteador nao responder (o normal e nem precisar de DNS:
# o servidor ja vai resolvido como outbound proxy na conta).
dns_fallback		1.1.1.1:53
dns_fallback		8.8.8.8:53

call_local_timeout	120
call_max_calls		4
call_hold_other_calls	yes
call_accept		no

${ap ? `audio_path\t\t${ap}` : "#audio_path"}
audio_player		wasapi,${outDev}
audio_source		wasapi,${inDev}
audio_alert		wasapi,${outDev}
audio_level		no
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
# Volume extra do microfone e do som recebido (antes do gravador: a sua voz
# sai gravada como o cliente ouviu).
module			augain.dll
augain			${gainVal(micGain)}
augain_play		${gainVal(playGain)}
${rec}module			uuid.dll
module			stun.dll
module			turn.dll
module			ice.dll

module_app		account.dll
module_app		contact.dll
module_app		menu.dll
module_app		ctrl_tcp.dll
module_app		debug_cmd.dll
# Sem netroam: o motor fica preso a um IP; troca de rede/suspensao e tratada
# pelo app (reinicia o motor com o IP novo).

# Controle local (so 127.0.0.1): e por aqui que o app dirige as ligacoes.
ctrl_tcp_listen		${CTRL_HOST}:${CTRL_PORT}

opus_bitrate		28000
ring_aufile		${ringtone === "none" ? "none" : "ring.wav"}
# Sem o "placar" de bitrate impresso varias vezes por segundo durante a ligacao.
statmode_default	off
`;
}

function buildAccounts({ domain, user, pass, proxyIp, proxyPort }) {
  // So G.711: com Opus na oferta a ligacao nao completa no FalePaco (02/12).
  // PCMU primeiro, PCMA de reserva (mesma ordem do app oficial do provedor).
  // outbound: manda REGISTER/INVITE direto para o IP ja resolvido (sem DNS no
  // meio da ligacao). O dominio continua na URI, que e o que o servidor confere.
  const host = parseHostPort(domain).host;
  const outbound = proxyIp ? `;outbound="sip:${proxyIp}:${proxyPort || 5060};transport=udp"` : "";
  return `#
# Conta SIP - LOCAL, so nesta maquina. Nao vai para o repositorio nem o servidor.
#
<sip:${user}@${host};transport=udp>;auth_user=${user};auth_pass=${pass};regint=300;audio_codecs=pcmu,pcma;mwi=no;pubint=0${outbound}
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
    this.registered = false;
    this.ctrlReady = false;
    this.pendingDial = null; // { number, at, meta } discagem feita antes de ficar online
    this.dialMeta = []; // { leadId, externalId, at } da proxima ligacao de saida
    this.netInfo = { proxyIp: null, proxyPort: 5060, localIp: null };
    this._reconnectTimer = null;
    this._healthTimer = null;
    this._inTrace = false;
    this._startSeq = 0;
    this.devices = { inputs: [], outputs: [] }; // dispositivos de audio detectados
  }

  log(msg) {
    this.emit("log", msg);
  }

  engineReady() {
    return !!this.enginePath && fs.existsSync(this.enginePath);
  }

  _setRegistered(on, text) {
    const changed = this.registered !== on;
    this.registered = on;
    this.emit("status", { registered: on, text });
    if (on && changed) this._flushPendingDial();
  }

  // Descobre IP do servidor SIP e a placa de rede certa. Guarda o ultimo IP
  // bom para funcionar mesmo se o DNS falhar na proxima abertura.
  async prepareNetwork(domain) {
    const { host, port } = parseHostPort(domain);
    const proxyIp = (await resolveSipServer(host)) || this.netInfo.proxyIp;
    const localIp = proxyIp ? await localIpToward(proxyIp, port) : null;
    this.netInfo = { proxyIp, proxyPort: port, localIp };
    this.log(`rede: servidor ${proxyIp || "?"}:${port}, placa local ${localIp || "automatica"}`);
    return this.netInfo;
  }

  async start(opts) {
    const seq = ++this._startSeq;
    if (this.proc) await this.stop();
    if (seq !== this._startSeq) return; // outro start chegou no meio
    if (!this.engineReady()) {
      this.emit("status", { registered: false, text: "Motor nao encontrado. Rode `npm run engine:fetch`." });
      return;
    }
    this.devices = { inputs: [], outputs: [] };
    this.registered = false;
    this.ctrlReady = false;
    this.emit("status", { registered: false, text: "Subindo o motor..." });

    const netInfo = await this.prepareNetwork(opts.domain);
    if (seq !== this._startSeq) return;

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
        localIp: netInfo.localIp,
        micGain: opts.micGain,
        playGain: opts.playGain,
      })
    );
    fs.writeFileSync(
      path.join(this.configDir, "accounts"),
      buildAccounts({ ...opts, proxyIp: netInfo.proxyIp, proxyPort: netInfo.proxyPort })
    );

    // Mata qualquer baresip orfao (de sessoes/crashes anteriores) para liberar
    // a porta de controle; senao o nosso motor nao sobe o ctrl_tcp e trava em
    // "conectando...".
    try { execFileSync("taskkill", ["/F", "/IM", "baresip.exe", "/T"], { stdio: "ignore" }); } catch {}

    // -4: so IPv4. -c: log sem cor. -s: trace SIP (vai so para o arquivo de log,
    // a tela mostra o resumo) para diagnosticar ligacao que nao sai.
    const proc = spawn(this.enginePath, ["-4", "-c", "-s", "-f", this.configDir], {
      cwd: engineRoot,
      windowsHide: true,
    });
    this.proc = proc;
    this.running = true;
    this._inTrace = false;

    proc.stdout.on("data", (d) => this._onEngineStdout(d.toString()));
    // O "registered successfully" sai no stderr; passamos pelo mesmo parser.
    proc.stderr.on("data", (d) => this._onEngineStdout(d.toString()));
    proc.on("exit", (code) => {
      this.log(`baresip saiu (code=${code})`);
      if (this.proc !== proc) return; // era o motor antigo
      this.proc = null;
      this.running = false;
      this.ctrlReady = false;
      this.registered = false;
      this.emit("status", { registered: false, text: "Motor parado." });
    });

    this._connectCtrl();
    if (this._healthTimer) clearInterval(this._healthTimer);
    // Confere o registro de verdade a cada 20 s (o "online" nao pode mentir).
    this._healthTimer = setInterval(() => this._send("reginfo", "", "reginfo", true), 20000);
  }

  // Para o motor se desregistrando no servidor ("quit"); se nao sair em 1,5 s,
  // mata. Sem isso o servidor ficava com registros velhos a cada reabertura.
  stop() {
    this.running = false;
    this.ctrlReady = false;
    this.registered = false;
    this.pendingDial = null;
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    if (this._healthTimer) clearInterval(this._healthTimer);
    this._healthTimer = null;
    const proc = this.proc;
    const sock = this.sock;
    this.proc = null;
    this.sock = null;
    this.calls.clear();
    return new Promise((resolve) => {
      if (!proc) { try { sock && sock.destroy(); } catch {} resolve(); return; }
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        try { sock && sock.destroy(); } catch {}
        try { proc.kill(); } catch {}
        resolve();
      };
      proc.once("exit", finish);
      try {
        if (sock && !sock.destroyed) {
          const p = Buffer.from(JSON.stringify({ command: "quit", params: "" }));
          sock.write(Buffer.concat([Buffer.from(`${p.length}:`), p, Buffer.from(",")]));
        } else {
          finish();
        }
      } catch { finish(); }
      setTimeout(finish, 1500);
    });
  }

  // Linhas do motor: tudo vai para o arquivo ("raw"); a tela recebe so o que
  // nao for trace SIP.
  _onEngineStdout(text) {
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/\u001B\[[0-9;]*m/g, "");
      this.emit("raw", line);
      const t = line.trim();
      // Bloco do trace SIP: "#", "UDP a -> b", cabecalhos, linha vazia e,
      // se Content-Length > 0, o corpo (SDP). Fim exato pelo Content-Length.
      if (/^(\d\d:\d\d:\d\d\.\d+)?#$/.test(t)) { this._inTrace = true; this._tr = { cl: 0, body: false, got: 0 }; continue; }
      if (this._inTrace) {
        const tr = this._tr;
        if (tr.body) {
          tr.got += rawLine.length + 2;
          if (tr.got >= tr.cl) this._inTrace = false;
          continue;
        }
        const mcl = t.match(/^(Content-Length|l):\s*(\d+)/i);
        if (mcl) tr.cl = Number(mcl[2]);
        if (!t) {
          if (tr.cl > 0) tr.body = true;
          else this._inTrace = false;
        }
        continue;
      }
      if (!t) continue;
      this.log(t);
      if (/registered successfully/i.test(t)) {
        this._setRegistered(true, "Registrado.");
      }
      // Dispositivos de audio detectados pelo wasapi na inicializacao.
      const md = t.match(/wasapi\/device\/(play|src):\s*(.+)$/i);
      if (md) {
        const name = md[2].replace(/\s*\(\{.*\}\)\s*$/, "").trim();
        const arr = md[1].toLowerCase() === "play" ? this.devices.outputs : this.devices.inputs;
        if (name && !arr.includes(name)) arr.push(name);
      }
      if (/baresip is ready/i.test(t)) {
        this.emit("devices", { inputs: [...this.devices.inputs], outputs: [...this.devices.outputs] });
      }
    }
  }

  _connectCtrl() {
    if (!this.running) return;
    const sock = net.connect(CTRL_PORT, CTRL_HOST);
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    sock.on("connect", () => {
      this.ctrlReady = true;
      this.log("ctrl_tcp conectado");
      // NAO rebaixar o status aqui: o registro pode ter acontecido ANTES de a
      // gente conectar (~30ms). So perguntamos o status atual (reginfo).
      this._send("reginfo", "", "reginfo");
      setTimeout(() => this._send("reginfo", "", "reginfo"), 1500);
      this._flushPendingDial();
    });
    sock.on("data", (d) => this._onCtrlData(d));
    sock.on("error", () => {});
    sock.on("close", () => {
      if (this.sock === sock) this.ctrlReady = false;
      if (this.running && this.sock === sock) {
        // baresip ainda esta subindo o listener; tenta de novo.
        this._reconnectTimer = setTimeout(() => this._connectCtrl(), 300);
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
      const data = (typeof msg.data === "string" ? msg.data : "").replace(/\u001B\[[0-9;]*m/g, "");
      if (msg.token === "reginfo" || /User Agents/i.test(data)) {
        // "OK ... Expires Ns" = registrado de verdade.
        const ok = /Expires\s+\d+\s*s/i.test(data) && /\bOK\b/.test(data);
        if (ok && !this.registered) this._setRegistered(true, "Registrado.");
        if (!ok && this.registered && /User Agents/i.test(data)) {
          this.log("reginfo: registro caiu; o motor vai tentar de novo.");
          this._setRegistered(false, "Reconectando...");
        }
        return;
      }
      if (msg.token === "dial" && msg.ok === false) {
        const why = data.trim() || "erro";
        this.log("discagem recusada pelo motor: " + why);
        this.emit("dialError", { message: "Nao foi possivel ligar: " + why });
      }
      return;
    }
    const type = msg.type || msg.event;
    if (!type) return;

    switch (type) {
      case "REGISTER_OK":
        this._setRegistered(true, "Registrado.");
        return;
      case "REGISTER_FAIL":
        this.log("registro falhou: " + (msg.param || ""));
        this._setRegistered(false, /40[13]/.test(msg.param || "")
          ? "Falha no registro SIP (ver usuario/senha)."
          : "Reconectando...");
        return;
      case "UNREGISTERING":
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
      // Ligacao de saida disparada pelo CRM: herda o lead e o id combinados
      // (o CRM liga a ligacao ao lead certo e o desfecho cai nela mesma).
      if (direction === "outbound" && this.dialMeta.length) {
        const meta = this.dialMeta.shift();
        if (Date.now() - meta.at < 30000) {
          call.leadId = meta.leadId || null;
          call.externalId = meta.externalId || null;
        }
      }
      this.calls.set(id, call);
    }
    if (peer && !call.number) call.number = peer;

    const externalId = call.externalId || "baresip_" + id;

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
        const reason = msg.param || "";
        if (!call.establishedAt) this.log(`ligacao encerrada antes de atender: ${reason || "sem motivo"}`);
        this._emitCall(externalId, call, status, {
          durationSec,
          reason,
          friendly: !call.establishedAt && call.direction === "outbound" ? friendlyReason(reason) : "",
        });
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
      friendly: extra.friendly || "",
      leadId: call.leadId || null,
    });
  }

  // --- comandos ---
  _send(command, params = "", token = command, quiet = false) {
    if (!this.sock || this.sock.destroyed || !this.ctrlReady) {
      if (!quiet) this.log("ctrl_tcp offline; comando ignorado: " + command);
      return false;
    }
    const json = JSON.stringify({ command, params, token });
    const payload = Buffer.from(json, "utf8");
    const ns = Buffer.concat([Buffer.from(`${payload.length}:`, "ascii"), payload, Buffer.from(",", "ascii")]);
    this.sock.write(ns);
    return true;
  }

  _flushPendingDial() {
    const p = this.pendingDial;
    if (!p || !this.registered || !this.ctrlReady) return;
    this.pendingDial = null;
    if (Date.now() - p.at > 20000) { this.log("discagem pendente descartada (demorou demais)"); return; }
    this.log("online: discando o numero que estava na fila");
    this._sendDial(p.number, p.meta);
  }

  _sendDial(n, meta) {
    this.dialMeta = meta && (meta.leadId || meta.externalId)
      ? [{ leadId: meta.leadId || null, externalId: meta.externalId || null, at: Date.now() }]
      : [];
    this._send("dial", n, "dial");
  }

  // Disca na hora se estiver online; senao guarda e disca assim que registrar.
  // meta (opcional, ligacao vinda do CRM): { leadId, externalId }.
  // Retorna "sent" | "queued".
  dial(number, meta = null) {
    const n = String(number || "").trim();
    if (!n) return "invalid";
    if (this.registered && this.ctrlReady) {
      this._sendDial(n, meta);
      return "sent";
    }
    this.pendingDial = { number: n, at: Date.now(), meta };
    this.log("ainda conectando: a ligacao sai assim que ficar online");
    return "queued";
  }
  hangup() { this.pendingDial = null; this._send("hangup"); }
  // Muda o volume na hora (vale ate na ligacao em curso). Sem motor ligado, so
  // vale na proxima vez que ele subir (vai pelo config).
  setGain({ micGain, playGain } = {}) {
    if (micGain !== undefined) this._send("augain", gainVal(micGain), "augain", true);
    if (playGain !== undefined) this._send("augain_play", gainVal(playGain), "augain_play", true);
  }
  answer() { this._send("accept"); }
}

module.exports = { Engine, localIpToward, buildConfig, buildAccounts };
