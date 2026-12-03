// Transcricao das ligacoes NO PC do vendedor, com o Whisper (whisper.cpp).
//
// Por que local: nao tem custo por minuto nem servico contratado, e o audio e
// transcrito na propria maquina. O app baixa uma vez o programa (~9 MB), o
// modelo (~500 MB) e o detector de fala (~1 MB), sempre conferindo o SHA-256 da
// versao testada: arquivo diferente e descartado.
//
// Como a gravacao ja vem separada (enc = voz do vendedor, dec = voz do
// cliente), cada lado e transcrito sozinho: a fala sai com o dono certo, sem
// adivinhar quem falou. O detector de fala (VAD) pula o silencio, o que evita o
// Whisper "inventar" frases nos trechos mudos.

const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { readWav, resample, writeWav16, level } = require("./recording");

const RELEASE = "https://github.com/ggml-org/whisper.cpp/releases/download/b5454/whisper-bin-x64.zip";
const FILES = {
  bin: {
    url: RELEASE,
    name: "whisper-bin-x64.zip",
    sha256: "6ba69e3482d7826214f90a6a9c84ca07782aec1e1d0c6a7c30c994fd5d816ccb",
    size: 8928640,
  },
  vad: {
    url: "https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin",
    name: "ggml-silero-v5.1.2.bin",
    sha256: "29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf",
    size: 885098,
  },
  // Precisa: melhor em audio de telefone. Rapida: menor e mais leve no PC.
  turbo: {
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin",
    name: "ggml-large-v3-turbo-q5_0.bin",
    sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
    size: 574041195,
  },
  small: {
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin",
    name: "ggml-small.bin",
    sha256: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
    size: 487601967,
  },
};

// Frases que o Whisper costuma inventar em silencio/ruido (legenda de video).
const HALLUCINATION = /(legendas? (pela|por|da)|amara\.org|inscreva-se no canal|obrigad[oa] por assistir|^\s*\[.*\]\s*$|^\s*\(.*\)\s*$|^[.\s♪-]*$)/i;

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    fs.createReadStream(file).on("data", (d) => h.update(d)).on("end", () => resolve(h.digest("hex"))).on("error", reject);
  });
}

async function download(spec, dest, onProgress) {
  const tmp = dest + ".download";
  const res = await fetch(spec.url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`download falhou (${res.status}) ${spec.name}`);
  const total = Number(res.headers.get("content-length")) || spec.size;
  const out = fs.createWriteStream(tmp);
  let got = 0;
  let lastPct = -1;
  for await (const chunk of res.body) {
    got += chunk.length;
    if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
    const pct = Math.floor((got / total) * 100);
    if (pct !== lastPct) { lastPct = pct; onProgress && onProgress(spec.name, pct); }
  }
  await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
  const sum = await sha256File(tmp);
  if (sum !== spec.sha256) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`arquivo ${spec.name} nao confere (SHA-256 diferente); descartado`);
  }
  fs.renameSync(tmp, dest);
}

class Transcriber {
  constructor(baseDir, log = () => {}) {
    this.dir = baseDir; // userData/whisper
    this.binDir = path.join(baseDir, "bin");
    this.modelsDir = path.join(baseDir, "models");
    this.log = log;
    this.installing = null;
  }

  exe() {
    // O zip traz Release/whisper-cli.exe (e as DLLs ao lado).
    const a = path.join(this.binDir, "Release", "whisper-cli.exe");
    const b = path.join(this.binDir, "whisper-cli.exe");
    return fs.existsSync(a) ? a : b;
  }
  modelPath(kind) { return path.join(this.modelsDir, FILES[kind].name); }
  vadPath() { return path.join(this.modelsDir, FILES.vad.name); }

  isInstalled(kind = "turbo") {
    return fs.existsSync(this.exe()) && fs.existsSync(this.modelPath(kind)) && fs.existsSync(this.vadPath());
  }

  // Baixa o que faltar (uma vez). onProgress(nome, pct).
  install(kind = "turbo", onProgress) {
    if (this.installing) return this.installing;
    this.installing = (async () => {
      fs.mkdirSync(this.binDir, { recursive: true });
      fs.mkdirSync(this.modelsDir, { recursive: true });
      if (!fs.existsSync(this.exe())) {
        const zip = path.join(this.dir, FILES.bin.name);
        await download(FILES.bin, zip, onProgress);
        // tar do Windows (10+) abre .zip.
        execFileSync("tar", ["-xf", zip, "-C", this.binDir], { windowsHide: true });
        fs.rmSync(zip, { force: true });
        if (!fs.existsSync(this.exe())) throw new Error("whisper-cli.exe nao veio no pacote");
      }
      if (!fs.existsSync(this.vadPath())) await download(FILES.vad, this.vadPath(), onProgress);
      if (!fs.existsSync(this.modelPath(kind))) await download(FILES[kind], this.modelPath(kind), onProgress);
    })().finally(() => { this.installing = null; });
    return this.installing;
  }

  // Roda o Whisper num .wav 16 kHz mono; devolve [{t0, t1, text}] em segundos.
  _run(wav16, kind) {
    return new Promise((resolve, reject) => {
      const outBase = wav16.replace(/\.wav$/i, "");
      const threads = String(Math.max(1, Math.min(4, os.cpus().length - 2)));
      const args = [
        "-m", this.modelPath(kind),
        "-f", wav16,
        "-l", "pt",
        "-t", threads,
        "-oj", "-of", outBase,
        "-np",
        "--vad", "-vm", this.vadPath(),
        // Folga em volta de cada trecho de fala: com o padrao (30 ms) o comeco
        // de palavra dita mais baixo era cortado ("perfeito" virava "feito").
        "-vp", "400",
        // Mais sensivel a fala baixa de telefone (padrao 0.5).
        "-vt", "0.35",
        // Nao separa trechos em pausas curtas entre palavras (padrao 100 ms).
        "-vsd", "300",
      ];
      const child = spawn(this.exe(), args, { cwd: path.dirname(this.exe()), windowsHide: true });
      // Prioridade baixa: transcrever nao pode picotar o audio da proxima ligacao.
      try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
      let err = "";
      child.stderr.on("data", (d) => { err = (err + d.toString()).slice(-2000); });
      child.on("error", reject);
      child.on("exit", (code) => {
        const jsonFile = outBase + ".json";
        if (code !== 0 || !fs.existsSync(jsonFile)) {
          reject(new Error(`whisper saiu com codigo ${code}: ${err.split("\n").slice(-3).join(" ")}`));
          return;
        }
        try {
          const j = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
          fs.rmSync(jsonFile, { force: true });
          const segs = (j.transcription || [])
            .map((s) => ({
              t0: (s.offsets?.from ?? 0) / 1000,
              t1: (s.offsets?.to ?? 0) / 1000,
              text: String(s.text || "").trim(),
            }))
            .filter((s) => s.text && !HALLUCINATION.test(s.text));
          resolve(segs);
        } catch (e) { reject(e); }
      });
    });
  }

  // Transcreve uma ligacao a partir das duas metades. Os tempos sao alinhados
  // pelo FINAL dos arquivos (mesma regra do mixPair que junta o audio).
  async transcribeCall(encFile, decFile, kind = "turbo") {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "impactos-stt-"));
    try {
      const enc = readWav(encFile);
      const dec = readWav(decFile);
      const encSec = enc.samples.length / enc.rate;
      const decSec = dec.samples.length / dec.rate;
      const total = Math.max(encSec, decSec);
      const out = [];
      for (const [who, w, sec] of [["vendedor", enc, encSec], ["cliente", dec, decSec]]) {
        const f = path.join(tmpDir, who + ".wav");
        // Volume nivelado: voz baixa (comum no lado do cliente) atrapalha o
        // detector de fala e o reconhecimento.
        const s16 = level(resample(w.samples, w.rate, 16000));
        writeWav16(f, s16, 16000);
        const started = Date.now();
        const segs = snapToVoice(await this._run(f, kind), s16, 16000);
        this.log(`transcricao (${who}): ${segs.length} trecho(s) em ${Math.round((Date.now() - started) / 1000)}s`);
        const shift = total - sec;
        for (const s of segs) out.push({ s: who, t0: +(s.t0 + shift).toFixed(2), t1: +(s.t1 + shift).toFixed(2), text: s.text });
      }
      return out.sort((a, b) => a.t0 - b.t0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

// Acerta o inicio/fim de cada trecho pela voz de verdade. O Whisper marca o
// trecho a partir de onde o detector achou fala, o que pode incluir segundos de
// ruido de linha antes (a fala das 00:22 aparecia em 00:16). Como cada lado da
// ligacao esta num arquivo separado, a energia do audio mostra onde a voz
// comeca: primeiro quadro de 20 ms bem acima do ruido de fundo e que se
// sustenta. Se nao achar voz clara no trecho, mantem o tempo do Whisper.
function snapToVoice(segs, samples, rate) {
  const hop = Math.round(rate * 0.02);
  const n = Math.floor(samples.length / hop);
  if (!n || !segs.length) return segs;
  const rms = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let e = 0;
    for (let i = f * hop, end = i + hop; i < end; i++) e += samples[i] * samples[i];
    rms[f] = Math.sqrt(e / hop);
  }
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const noise = sorted[Math.floor(n * 0.2)] || 0;
  const thr = Math.max(noise * 4, 0.02);
  const voiced = (f) => {
    // voz sustentada: 3 dos 5 quadros a partir daqui acima do limiar
    let c = 0;
    for (let k = f; k < Math.min(n, f + 5); k++) if (rms[k] > thr) c++;
    return c >= 3;
  };
  const toF = (t) => Math.max(0, Math.min(n - 1, Math.floor((t * rate) / hop)));
  return segs.map((s) => {
    const a = toF(s.t0), b = toF(s.t1);
    let first = -1, last = -1;
    for (let f = a; f <= b; f++) if (voiced(f)) { first = f; break; }
    for (let f = b; f >= a; f--) if (rms[f] > thr) { last = f; break; }
    if (first < 0) return s;
    const t0 = Math.max(0, (first * hop) / rate - 0.15); // folga para a consoante inicial
    const t1 = last > first ? Math.min(s.t1, ((last + 1) * hop) / rate + 0.1) : s.t1;
    return { ...s, t0, t1: Math.max(t1, t0 + 0.2) };
  });
}

module.exports = { Transcriber, FILES, snapToVoice };
