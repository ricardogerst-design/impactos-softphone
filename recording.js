// Junta as duas metades da gravacao (o motor grava separado: "-enc" = sua voz,
// "-dec" = voz do cliente) num unico .wav mono com a conversa inteira.
//
// Os dois arquivos TERMINAM juntos (fecham quando a ligacao cai), mas o "dec"
// so comeca quando chega o primeiro audio do outro lado. Por isso alinhamos
// pelo FINAL: o mais curto ganha silencio no comeco.
//
// As partes originais vao para a subpasta "partes" (nada e apagado).

const fs = require("node:fs");
const path = require("node:path");

// ---------- WAV ----------
function readWav(file) {
  const b = fs.readFileSync(file);
  if (b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("nao e WAV: " + path.basename(file));
  }
  let fmt = null;
  let data = null;
  let o = 12;
  while (o + 8 <= b.length) {
    const id = b.toString("ascii", o, o + 4);
    const sz = b.readUInt32LE(o + 4);
    if (id === "fmt ") {
      fmt = {
        format: b.readUInt16LE(o + 8),
        channels: b.readUInt16LE(o + 10),
        rate: b.readUInt32LE(o + 12),
        bits: b.readUInt16LE(o + 22),
      };
    } else if (id === "data") {
      data = b.subarray(o + 8, Math.min(b.length, o + 8 + sz));
    }
    o += 8 + sz + (sz & 1);
  }
  if (!fmt || !data) throw new Error("WAV sem fmt/data: " + path.basename(file));

  // Converte para float mono [-1, 1].
  const ch = fmt.channels || 1;
  let frames;
  let get;
  if (fmt.format === 1 && fmt.bits === 16) {
    frames = Math.floor(data.length / (2 * ch));
    get = (i) => data.readInt16LE(i * 2) / 32768;
  } else if (fmt.format === 3 && fmt.bits === 32) {
    frames = Math.floor(data.length / (4 * ch));
    get = (i) => data.readFloatLE(i * 4);
  } else {
    throw new Error(`formato nao suportado (${fmt.format}/${fmt.bits} bits)`);
  }
  const mono = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let s = 0;
    for (let c = 0; c < ch; c++) s += get(f * ch + c);
    mono[f] = s / ch;
  }
  return { rate: fmt.rate, samples: mono };
}

function resample(samples, from, to) {
  if (from === to) return samples;
  const out = new Float32Array(Math.round((samples.length * to) / from));
  const ratio = from / to;
  for (let i = 0; i < out.length; i++) {
    const x = i * ratio;
    const i0 = Math.floor(x);
    const i1 = Math.min(i0 + 1, samples.length - 1);
    const t = x - i0;
    out[i] = (samples[i0] || 0) * (1 - t) + (samples[i1] || 0) * t;
  }
  return out;
}

function writeWav16(file, samples, rate) {
  const dataBytes = samples.length * 2;
  const b = Buffer.alloc(44 + dataBytes);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(36 + dataBytes, 4);
  b.write("WAVE", 8, "ascii");
  b.write("fmt ", 12, "ascii");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); // PCM
  b.writeUInt16LE(1, 22); // mono
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36, "ascii");
  b.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    b.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  // Escreve num temporario e renomeia: nunca deixa um .wav pela metade.
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, b);
  fs.renameSync(tmp, file);
}

// Nivela o volume de uma voz: leva o "pico tipico" da fala (percentil 99,5,
// que ignora estalos isolados) para ~70% da escala, com no maximo 6x de ganho.
// O que passar de 90% e arredondado (nao estoura). Silencio nao e amplificado.
function level(samples) {
  if (!samples.length) return samples;
  const step = Math.max(1, Math.floor(samples.length / 200000));
  const abs = [];
  for (let i = 0; i < samples.length; i += step) abs.push(Math.abs(samples[i]));
  abs.sort((x, y) => x - y);
  const ref = abs[Math.floor(abs.length * 0.995)] || 0;
  if (ref < 0.004) return samples; // so ruido/silencio
  const g = Math.min(6, 0.7 / ref);
  if (g <= 1.05) return samples; // ja esta alto
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] * g;
    const a = Math.abs(v);
    out[i] = a <= 0.9 ? v : Math.sign(v) * (0.9 + 0.1 * Math.tanh((a - 0.9) / 0.1));
  }
  return out;
}

// Mistura as duas vozes, alinhadas pelo final.
function mixPair(encFile, decFile, outFile) {
  const a = readWav(encFile);
  const c = readWav(decFile);
  const rate = Math.max(a.rate, c.rate);
  const sa = level(resample(a.samples, a.rate, rate));
  const sc = level(resample(c.samples, c.rate, rate));
  const len = Math.max(sa.length, sc.length);
  const offA = len - sa.length;
  const offC = len - sc.length;
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const va = i >= offA ? sa[i - offA] : 0;
    const vc = i >= offC ? sc[i - offC] : 0;
    out[i] = va + vc; // as vozes raramente se sobrepoem; o writeWav limita o pico
  }
  writeWav16(outFile, out, rate);
  return { seconds: len / rate };
}

// ---------- nomes ----------
const BAD = /[<>:"/\\|?*\x00-\x1f]/g;
function safeName(s) {
  return String(s || "").replace(BAD, "").replace(/\s+/g, " ").trim().slice(0, 60);
}

// Do nome do motor tira data/hora e o numero do outro lado.
// ex.: dump-sip_104@dom__sip_11942137717@dom_transport_udp-2026-12-02-09-14-12
function describe(base) {
  const t = base.match(/(\d{4}-\d{2}-\d{2})-(\d{2})-(\d{2})-(\d{2})$/);
  const peer = base.match(/__sip_([^@_]+)@/);
  return {
    when: t ? `${t[1]} ${t[2]}h${t[3]}m${t[4]}s` : new Date().toISOString().slice(0, 19).replace("T", " "),
    number: peer ? peer[1] : "",
  };
}

// Junta todos os pares completos que estao na raiz da pasta de gravacoes.
// So mexe em arquivos parados ha pelo menos `minIdleMs` (o motor ja fechou).
function mergeAll(dir, { leadName = null, minIdleMs = 1500 } = {}) {
  if (!dir || !fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => /-(enc|dec)\.wav$/.test(f));
  const bases = new Set(files.map((f) => f.replace(/-(enc|dec)\.wav$/, "")));
  const now = Date.now();
  const done = [];
  const partsDir = path.join(dir, "partes");

  for (const base of bases) {
    const enc = path.join(dir, base + "-enc.wav");
    const dec = path.join(dir, base + "-dec.wav");
    if (!fs.existsSync(enc) || !fs.existsSync(dec)) continue; // metade ainda nao existe
    const idle = Math.min(now - fs.statSync(enc).mtimeMs, now - fs.statSync(dec).mtimeMs);
    if (idle < minIdleMs) continue; // ainda pode estar sendo escrito

    const d = describe(base);
    const label = [d.when, d.number, bases.size === 1 ? safeName(leadName) : ""].filter(Boolean).join(" ");
    let out = path.join(dir, label + ".wav");
    for (let n = 2; fs.existsSync(out); n++) out = path.join(dir, `${label} (${n}).wav`);

    try {
      const r = mixPair(enc, dec, out);
      const mtime = Math.max(fs.statSync(enc).mtimeMs, fs.statSync(dec).mtimeMs);
      fs.mkdirSync(partsDir, { recursive: true });
      const encPart = path.join(partsDir, path.basename(enc));
      const decPart = path.join(partsDir, path.basename(dec));
      fs.renameSync(enc, encPart);
      fs.renameSync(dec, decPart);
      // enc = voz do vendedor, dec = voz do cliente (a transcricao usa separadas).
      done.push({ file: out, seconds: r.seconds, enc: encPart, dec: decPart, mtime });
    } catch (e) {
      done.push({ error: e.message, base });
    }
  }
  return done;
}

module.exports = { mergeAll, mixPair, readWav, resample, writeWav16, level };
