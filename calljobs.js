// Fila do pos-ligacao: envia a gravacao ao CRM, transcreve (Whisper local) e
// envia a transcricao (o CRM dispara a analise SPIN). Fica salva em disco: se o
// app fechar ou a internet cair, continua de onde parou depois.
//
// Um job por ligacao: { externalId, merged, enc, dec, at, recDone, txDone, tries }

const fs = require("node:fs");

const RETRY_MS = 2 * 60 * 1000;
const GIVE_UP_MS = 48 * 60 * 60 * 1000;
const PART_BYTES = 8 * 1024 * 1024; // < 16 MB do nginx

class CallJobs {
  constructor({ file, getSettings, transcriber, log }) {
    this.file = file;
    this.getSettings = getSettings;
    this.transcriber = transcriber;
    this.log = log;
    this.running = false;
    this.timer = setInterval(() => this.run(), RETRY_MS);
  }

  _load() {
    try { return JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { return []; }
  }
  _save(list) {
    try { fs.writeFileSync(this.file, JSON.stringify(list, null, 2)); } catch {}
  }

  add(job) {
    const list = this._load();
    if (list.some((j) => j.externalId === job.externalId)) return;
    list.push({ ...job, at: Date.now(), recDone: false, txDone: false, tries: 0 });
    this._save(list);
    this.run();
  }

  pending() { return this._load().length; }

  async _post(path, { json, body, query }) {
    const s = this.getSettings();
    const base = (s.crmUrl || "").replace(/\/+$/, "");
    const url = base + path + (query ? "?" + new URLSearchParams(query).toString() : "");
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "x-device-token": s.deviceToken,
        "Content-Type": json ? "application/json" : "application/octet-stream",
      },
      body: json ? JSON.stringify(json) : body,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const e = new Error(`${res.status} ${data.error || ""}`.trim());
      e.status = res.status;
      throw e;
    }
    return data;
  }

  async _uploadRecording(job) {
    const buf = fs.readFileSync(job.merged);
    const parts = Math.max(1, Math.ceil(buf.length / PART_BYTES));
    for (let i = 0; i < parts; i++) {
      await this._post("/api/phone/recording", {
        body: buf.subarray(i * PART_BYTES, (i + 1) * PART_BYTES),
        query: { externalId: job.externalId, part: String(i), parts: String(parts) },
      });
    }
    this.log(`gravacao enviada ao CRM (${(buf.length / 1048576).toFixed(1)} MB)`);
  }

  async _transcribe(job, kind) {
    if (!this.transcriber.isInstalled(kind)) {
      this.log("baixando o transcritor (so na primeira vez, ~500 MB)...");
      let last = "";
      await this.transcriber.install(kind, (name, pct) => {
        const step = `${name} ${Math.floor(pct / 10) * 10}%`;
        if (step !== last) { last = step; this.log("download: " + step); }
      });
    }
    this.log("transcrevendo a ligacao no seu computador...");
    const segments = await this.transcriber.transcribeCall(job.enc, job.dec, kind);
    await this._post("/api/phone/transcript", { json: { externalId: job.externalId, segments } });
    this.log(`transcricao enviada (${segments.length} falas); a IA vai analisar no CRM.`);
  }

  async run() {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const s = this.getSettings();
        if (!s.crmUrl || !s.deviceToken) return; // sem CRM: nada a enviar
        const list = this._load();
        const now = Date.now();
        const job = list.find((j) => !(j.nextTry > now));
        if (!job) return;
        try {
          if (!fs.existsSync(job.merged) && !job.recDone) throw Object.assign(new Error("arquivo sumiu"), { fatal: true });
          if (!job.recDone) { await this._uploadRecording(job); job.recDone = true; this._save(list); }
          const kind = s.transcribeModel === "small" ? "small" : "turbo";
          if (s.transcribe && !job.txDone && job.enc && job.dec && fs.existsSync(job.enc) && fs.existsSync(job.dec)) {
            await this._transcribe(job, kind);
          }
          job.txDone = true;
          this._save(list.filter((j) => j !== job));
        } catch (e) {
          job.tries = (job.tries || 0) + 1;
          // 404 = a ligacao ainda nao chegou no CRM (ou nao existe); tenta depois.
          const giveUp = e.fatal || now - job.at > GIVE_UP_MS || (e.status && e.status >= 400 && e.status < 500 && e.status !== 404 && e.status !== 429);
          this.log(`pos-ligacao: ${e.message}${giveUp ? " (desistindo deste envio)" : " (tento de novo depois)"}`);
          if (giveUp) this._save(list.filter((j) => j !== job));
          else { job.nextTry = now + RETRY_MS; this._save(list); }
        }
      }
    } finally {
      this.running = false;
    }
  }
}

module.exports = { CallJobs };
