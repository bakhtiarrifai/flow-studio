import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, homedir, tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { findBrowser } from "./browser.js";
import { HOME, FFMPEG, FFPROBE } from "./config.js";

const run = promisify(execFile);
const WHISPER = process.env.FLOW_STUDIO_WHISPER ?? process.env.FLOW_MCP_WHISPER ?? "whisper-cli";
export const CACHE_DIR = join(HOME, "captions");
const MODEL_DIR = join(HOME, "models");

const IS_MAC = process.platform === "darwin";
const IS_WIN = process.platform === "win32";
const FFMPEG_HINT = IS_MAC ? "brew install ffmpeg" : IS_WIN ? "winget install Gyan.FFmpeg" : "sudo apt install ffmpeg or sudo dnf install ffmpeg";
const WHISPER_HINT = IS_MAC
  ? "brew install whisper-cpp"
  : IS_WIN
    ? "download whisper-cli from github.com/ggml-org/whisper.cpp/releases and put it on your PATH (or set FLOW_STUDIO_WHISPER)"
    : "install whisper.cpp so whisper-cli is on your PATH";

const SPEECH_MODELS = {
  english: { file: "ggml-base.en.bin", mb: 148, purpose: "for English" },
  other: { file: "ggml-large-v3-turbo-q5_0.bin", mb: 574, purpose: "for this language" },
  detect: { file: "ggml-base-q5_1.bin", mb: 60, purpose: "that recognises the language" },
  vad: { file: "ggml-silero-v5.1.2.bin", mb: 0.8, purpose: "that finds where the speech is", base: "https://huggingface.co/ggml-org/whisper-vad/resolve/main" },
};

const MODEL_BASE = (process.env.FLOW_STUDIO_MODEL_BASE ?? process.env.FLOW_MCP_MODEL_BASE ?? "https://huggingface.co/ggerganov/whisper.cpp/resolve/main").replace(/\/+$/, "");
const BIG = { maxBuffer: 64 * 1024 * 1024 };
const THREADS = String(Math.max(2, Math.min(8, cpus().length - 1)));

export const CAPTION_STYLES = {
  bold: { label: "Bold pop", blurb: "Big capitals, a few words at a time; the word being said lights up", maxWords: 3, highlight: true, pop: true, color: "#FFE135", letters: "capitals" },
  highlight: { label: "Highlight", blurb: "The word being said sits on a coloured block", maxWords: 4, highlight: true, pop: false, color: "#7C3AED", letters: "as_said" },
  reveal: { label: "Word by word", blurb: "Each word appears the moment it is said", maxWords: 5, highlight: true, pop: false, color: "#FFFFFF", letters: "as_said" },
  clean: { label: "Clean", blurb: "Classic subtitles: easy to read, nothing moves", maxWords: 8, highlight: false, pop: false, color: "#FFFFFF", letters: "as_said" },
  boxed: { label: "Boxed", blurb: "White words on a dark band, readable over anything", maxWords: 7, highlight: false, pop: false, color: "#FFFFFF", letters: "as_said" },
};

export const CAPTION_LANGUAGES = [
  ["en", "English"], ["es", "Español"], ["pt", "Português"], ["fr", "Français"], ["de", "Deutsch"], ["it", "Italiano"],
  ["nl", "Nederlands"], ["tr", "Türkçe"], ["pl", "Polski"], ["ru", "Русский"], ["uk", "Українська"], ["ar", "العربية"],
  ["he", "עברית"], ["fa", "فارسی"], ["hi", "हिन्दी"], ["ur", "اردو"], ["bn", "বাংলা"], ["ta", "தமிழ்"], ["id", "Bahasa Indonesia"],
  ["ms", "Bahasa Melayu"], ["tl", "Filipino"], ["vi", "Tiếng Việt"], ["th", "ไทย"], ["ja", "日本語"], ["zh", "中文"], ["yue", "粵語"],
  ["ko", "한국어"], ["sv", "Svenska"], ["da", "Dansk"], ["no", "Norsk"], ["fi", "Suomi"], ["el", "Ελληνικά"], ["cs", "Čeština"],
  ["ro", "Română"], ["hu", "Magyar"], ["ca", "Català"], ["sw", "Kiswahili"],
].map(([code, name]) => ({ code, name }));

const UNSPACED = new Set(["ja", "zh", "yue", "th", "lo", "km", "my", "bo"]);
const FULL_WIDTH = new Set(["ja", "zh", "yue", "ko"]);
const RTL = new Set(["ar", "he", "fa", "ur", "yi", "ps", "sd", "ug"]);
const joiner = (lang) => (UNSPACED.has(lang) ? "" : " ");
const OPENER = /^[¿¡«“„‘‚(\[{「『（《〈]+$/;
const CLOSER = /^[.,!?;:%)\]}"'»…\-。、，！？；：）」』》〉”’،؛؟।]/;
const SENTENCE_END = /[.!?…。！？؟।]["')\]」』）”’]*$/;
const CLAUSE_END = /[,;:，、；：،؛]$/;

const lettersOf = (o) => o.letters ?? CAPTION_STYLES[o.style]?.letters ?? "as_said";
const FONT = { bold: 7.2, highlight: 6.2, reveal: 6.4, clean: 4.6, boxed: 4.6 };
const CHAR_EM = { bold: 0.74, highlight: 0.56, reveal: 0.56, clean: 0.52, boxed: 0.52 };
const SIZE = { small: 0.82, medium: 1, large: 1.2 };
const scaleOf = (size) => (typeof size === "number" ? Math.min(2.5, Math.max(0.4, size / 100)) : SIZE[size] ?? 1);
const LEAD = 0.12;

/* ---------- hearing the words ---------- */

const MODEL_DIRS = [MODEL_DIR, join(homedir(), ".cache", "whisper-models"), join(homedir(), ".cache", "whisper.cpp")];
const PREFERENCE = {
  english: ["ggml-small.en.bin", "ggml-base.en.bin", "ggml-medium.en.bin"],
  other: ["ggml-large-v3-turbo.bin", "ggml-large-v3-turbo-q5_0.bin", "ggml-large-v3.bin", "ggml-medium.bin", "ggml-small.bin"],
  detect: ["ggml-base-q5_1.bin", "ggml-base.bin", "ggml-small-q5_1.bin", "ggml-small.bin", "ggml-large-v3-turbo-q5_0.bin", "ggml-large-v3-turbo.bin", "ggml-medium.bin", "ggml-large-v3.bin"],
  vad: ["ggml-silero-v5.1.2.bin"],
};

const installed = (kind) => PREFERENCE[kind]?.flatMap((name) => MODEL_DIRS.map((d) => join(d, name))).find((p) => existsSync(p));

async function modelFor(lang) {
  if (process.env.FLOW_STUDIO_WHISPER_MODEL || process.env.FLOW_MCP_WHISPER_MODEL) return process.env.FLOW_STUDIO_WHISPER_MODEL || process.env.FLOW_MCP_WHISPER_MODEL;
  if (lang !== "en") return installed("other") ?? fetchModel("other");
  const english = installed("english");
  if (english) return english;
  const other = installed("other");
  return fetchModel("english").catch((err) => {
    if (other) return other;
    throw err;
  });
}

export async function captionSetup() {
  const whisper = await run(WHISPER, ["--help"]).then(
    () => true,
    (err) => err.code !== "ENOENT",
  );
  const forced = Boolean(process.env.FLOW_STUDIO_WHISPER_MODEL || process.env.FLOW_MCP_WHISPER_MODEL);
  const models = { english: forced || Boolean(installed("english")), other: forced || Boolean(installed("other")), detect: forced || Boolean(installed("detect")), vad: Boolean(installed("vad")) };
  const download_mb = { english: SPEECH_MODELS.english.mb, other: SPEECH_MODELS.other.mb, detect: SPEECH_MODELS.detect.mb, vad: SPEECH_MODELS.vad.mb };
  return { ready: whisper, whisper, whisper_hint: whisper ? undefined : WHISPER_HINT, models, download_mb, languages: CAPTION_LANGUAGES, models_dir: MODEL_DIR };
}

const fetching = new Map();
function fetchModel(kind) {
  const { file, mb, purpose } = SPEECH_MODELS[kind];
  const pending = fetching.get(kind);
  if (pending) return pending;
  const job = (async () => {
    const dest = join(MODEL_DIR, file);
    if (existsSync(dest)) return dest;
    mkdirSync(MODEL_DIR, { recursive: true });
    const part = `${dest}.part`;
    const base = process.env.FLOW_STUDIO_MODEL_BASE || process.env.FLOW_MCP_MODEL_BASE || (SPEECH_MODELS[kind].base ? SPEECH_MODELS[kind].base : MODEL_BASE);
    await run("curl", ["-L", "--fail", "--silent", "--show-error", "--connect-timeout", "20", "--retry", "2", "-o", part, `${base}/${file}`], BIG).catch((err) => {
      rmSync(part, { force: true });
      throw new Error(err.code === "ENOENT" ? "curl is not installed" : String(err.stderr || err.message).trim().split("\n").at(-1));
    });
    if (statSync(part).size < mb * 0.9e6) {
      rmSync(part, { force: true });
      throw new Error("it arrived incomplete");
    }
    renameSync(part, dest);
    return dest;
  })()
    .catch((e) => {
      throw new Error(
        `Captions need a speech model ${purpose}, downloaded once (${mb} MB), and the download failed: ${e.message}. Check the internet connection and try again, or put ${file} in ${MODEL_DIR} yourself.`,
      );
    })
    .finally(() => fetching.delete(kind));
  fetching.set(kind, job);
  return job;
}

async function probe(file, needPicture = true) {
  if (!existsSync(file)) throw new Error(`No video at ${file}.`);
  const { stdout } = await run(
    FFPROBE,
    ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height:stream_side_data=rotation:stream_tags=rotate:format=duration", "-of", "json", file],
    BIG,
  ).catch((err) => {
    if (err.code === "ENOENT") throw new Error(`ffmpeg is not installed. Install it with: ${FFMPEG_HINT}`);
    throw new Error(`"${basename(file)}" isn't a playable video.`);
  });
  const data = JSON.parse(stdout);
  const v = data.streams.find((s) => s.codec_type === "video");
  if (!needPicture && !v) return { width: 0, height: 0, duration: Number(data.format?.duration ?? 0), audio: data.streams.find((s) => s.codec_type === "audio")?.codec_name };
  if (!v?.width || !v.height) throw new Error(`"${basename(file)}" has no picture to put captions on.`);
  const rotation = Math.abs(Number(v.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? v.tags?.rotate ?? 0)) % 180;
  const [width, height] = rotation === 90 ? [v.height, v.width] : [v.width, v.height];
  return { width, height, duration: Number(data.format?.duration ?? 0), audio: data.streams.find((s) => s.codec_type === "audio")?.codec_name };
}

function wordsFromTokens(json, lang) {
  const words = [];
  if (UNSPACED.has(lang)) {
    let text = "";
    const at = [];
    for (const seg of json.transcription ?? []) {
      for (const t of seg.tokens ?? []) {
        if (/^\s*\[_/.test(t.text)) continue;
        const [from, to] = [t.offsets.from / 1000, t.offsets.to / 1000];
        const chars = [...t.text];
        chars.forEach((c, i) => {
          text += c;
          for (let k = 0; k < c.length; k++) at.push({ start: from + ((to - from) * i) / chars.length, end: from + ((to - from) * (i + 1)) / chars.length });
        });
      }
      text += " ";
      at.push(at.at(-1) ?? { start: 0, end: 0 });
    }
    for (const w of segmentWords(text, lang)) words.push({ text: w.text, start: at[w.from].start, end: at[w.to - 1].end });
  } else {
    let opener = "";
    for (const seg of json.transcription ?? []) {
      for (const t of seg.tokens ?? []) {
        if (/^\s*\[_/.test(t.text)) continue;
        const clean = t.text.trim();
        if (!clean) continue;
        const last = words.at(-1);
        if (OPENER.test(clean)) opener += clean;
        else if (last && !opener && (!/^\s/.test(t.text) || CLOSER.test(clean))) {
          last.text += clean;
          last.end = t.offsets.to / 1000;
        } else {
          words.push({ text: opener + clean, start: t.offsets.from / 1000, end: t.offsets.to / 1000 });
          opener = "";
        }
      }
    }
  }
  return words.filter((w) => !/^[[(♪*（].*[\])♪*）]$|^♪+$/.test(w.text));
}

function segmentWords(text, lang) {
  const out = [];
  let open;
  for (const s of new Intl.Segmenter(lang, { granularity: "word" }).segment(text)) {
    const piece = s.segment.trim();
    if (!piece) continue;
    const to = s.index + s.segment.length;
    const last = out.at(-1);
    if (!s.isWordLike && OPENER.test(piece)) open = { text: (open?.text ?? "") + piece, from: open?.from ?? s.index };
    else if (!s.isWordLike && last && !open) {
      last.text += piece;
      last.to = to;
    } else {
      out.push({ text: (open?.text ?? "") + piece, from: open?.from ?? s.index, to });
      open = undefined;
    }
  }
  return out;
}

async function detectLanguage(wav) {
  const model = installed("detect") ?? (await fetchModel("detect"));
  const { stdout, stderr } = await run(WHISPER, ["-m", model, "-f", wav, "-l", "auto", "-dl", "-t", THREADS], BIG).catch(whisperFailed);
  const lang = /auto-detected language: ([a-z]+)/.exec(`${stderr}${stdout}`)?.[1];
  if (!lang) throw new Error("Couldn't tell which language is spoken. Pick the language and try again.");
  return lang;
}

function whisperFailed(err) {
  if (err.code === "ENOENT") throw new Error(`Captions need whisper.cpp to hear the words. Install it: ${WHISPER_HINT}.`);
  throw new Error(`whisper.cpp could not read the sound: ${String(err.stderr ?? err.message).trim().split("\n").at(-1)}`);
}

const VAD_SEGMENTS = process.env.FLOW_STUDIO_WHISPER_VAD ?? process.env.FLOW_MCP_WHISPER_VAD ?? WHISPER.replace(/whisper-cli(\.exe)?$/, "whisper-vad-speech-segments$1");
async function voiceSpans(wav) {
  const vad = installed("vad") ?? (await fetchModel("vad"));
  const { stdout, stderr } = await run(VAD_SEGMENTS, ["-vm", vad, "-f", wav], BIG);
  const pick = (t) => [...t.matchAll(/start = ([\d.]+), end = ([\d.]+)/g)].map((m) => [Number(m[1]) / 100, Number(m[2]) / 100]);
  const found = (pick(stdout).length ? pick(stdout) : pick(stderr)).filter(([a, b], i, all) => b > a && (i === 0 || a >= all[i - 1][0]));
  const spans = [];
  for (const [from, to] of found) {
    const last = spans[spans.length - 1];
    if (last && from - last[1] < 0.4) last[1] = to + 0.3;
    else spans.push([Math.max(last ? last[1] : 0, from - 0.3), to + 0.3, from]);
  }
  if (spans.length && spans[0][0] < 2) {
    const level = loudness(wav);
    const quiet = [...level].sort((x, y) => x - y)[Math.floor(level.length / 5)] ?? -60;
    const onset = spans[0][2];
    let spike = level.findIndex((v) => v > quiet + 18) * FRAME;
    if (spike < 0 || spike > onset) spike = onset;
    spans[0] = [Math.max(0, spike - 0.2), spans[0][1], Math.max(0, spike - 0.05)];
  }
  return spans;
}

const FRAME = 0.05;
function loudness(wav) {
  const buf = readFileSync(wav);
  const data = buf.indexOf("data") + 8;
  const step = Math.round(16000 * FRAME);
  const out = [];
  for (let at = data; at + step * 2 <= buf.length; at += step * 2) {
    let sum = 0;
    for (let i = 0; i < step; i++) sum += buf.readInt16LE(at + i * 2) ** 2;
    out.push(10 * Math.log10(sum / step / 32768 ** 2 + 1e-12));
  }
  return out;
}

async function speechSpans(wav) {
  const { stderr } = await run(FFMPEG, ["-v", "info", "-i", wav, "-af", "silencedetect=noise=-40dB:d=0.6", "-f", "null", "-"], BIG);
  const total = Number(stderr.match(/Duration: (\d+):(\d+):([\d.]+)/)?.slice(1).reduce((t, v) => t * 60 + Number(v), 0) ?? 0);
  const quiet = [...stderr.matchAll(/silence_start: ([\d.]+)[\s\S]*?silence_end: ([\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
  const spans = [];
  let at = 0;
  for (const [a, b] of quiet) {
    if (a - at > 0.2) spans.push([Math.max(0, at - 0.15), a + 0.15]);
    at = b;
  }
  if (total - at > 0.2) spans.push([Math.max(0, at - 0.15), total]);
  return spans.length ? spans : [[0, total]];
}

export async function transcribe(video, language = "auto") {
  const info = await probe(video, false);
  if (!info.audio) throw new Error(`"${basename(video)}" has no sound, so there are no words to caption.`);
  const asked = language.trim().toLowerCase() || "auto";
  if (!/^(auto|[a-z]{2,3})$/.test(asked)) throw new Error(`"${language}" isn't a language code. Use a code such as en, es or ja, or auto.`);
  const st = statSync(video);
  const voice = video.replace(/\.\w+$/, "") + "-voice.wav";
  const voiceLength = existsSync(voice) ? (await probe(voice, false).catch(() => ({ duration: 0 }))).duration : 0;
  const clean = voiceLength > 0 && voiceLength <= info.duration + 1 ? voice : undefined;
  const vst = clean ? statSync(clean) : undefined;
  const cacheFile = (...parts) =>
    join(CACHE_DIR, `${createHash("sha1").update([video, st.size, st.mtimeMs, ...(vst ? [clean, vst.size, vst.mtimeMs] : []), "spans-v7", ...parts].join("|")).digest("hex").slice(0, 16)}.json`);
  const keep = (t, ...files) => {
    mkdirSync(CACHE_DIR, { recursive: true });
    for (const f of files) if (f) writeFileSync(f, JSON.stringify(t));
    return t;
  };
  const autoFile = asked === "auto" ? cacheFile("auto") : undefined;
  if (autoFile && existsSync(autoFile)) return JSON.parse(readFileSync(autoFile, "utf8"));

  const work = mkdtempSync(join(tmpdir(), "flow-captions-"));
  const wav = join(work, "audio.wav");
  const extract = () => run(FFMPEG, ["-v", "error", "-y", "-i", clean ?? video, "-vn", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav], BIG);
  try {
    let lang = asked;
    if (lang === "auto" && !process.env.FLOW_STUDIO_WHISPER_MODEL && !process.env.FLOW_MCP_WHISPER_MODEL) {
      await extract();
      lang = await detectLanguage(wav);
    }
    const model = await modelFor(lang);
    if (basename(model).includes(".en.")) lang = "en";
    const cached = cacheFile(basename(model), lang);
    if (existsSync(cached)) return keep(JSON.parse(readFileSync(cached, "utf8")), autoFile);
    if (!existsSync(wav)) await extract();
    const listen = async (file, out) => {
      await run(WHISPER, ["-m", model, "-f", file, "-l", lang, "-t", THREADS, "-ojf", "-of", out, "-np"], BIG).catch(whisperFailed);
      if (!existsSync(out + ".json")) throw new Error(`whisper.cpp could not read the sound in "${basename(video)}".`);
      return JSON.parse(readFileSync(out + ".json", "utf8"));
    };
    let heard = lang;
    let words = [];
    const spans = clean ? await speechSpans(wav) : await voiceSpans(wav).catch(() => undefined);
    if (spans?.length) {
      for (const [i, [from, to, onset]] of spans.entries()) {
        const part = join(work, `part-${i}.wav`);
        await run(FFMPEG, ["-v", "error", "-y", "-ss", from.toFixed(3), "-t", (to - from).toFixed(3), "-i", wav, "-c:a", "pcm_s16le", part], BIG);
        const json = await listen(part, join(work, `part-${i}`));
        heard = json.result?.language ?? heard;
        const floor = onset ?? 0;
        words.push(...wordsFromTokens(json, heard).map((w) => ({ ...w, start: Math.max(w.start + from, floor), end: Math.max(w.end + from, floor + 0.05) })));
      }
    } else {
      const json = await listen(wav, join(work, "words"));
      heard = json.result?.language ?? lang;
      words = wordsFromTokens(json, heard);
    }
    if (!words.length) throw new Error(`No speech was heard in "${basename(video)}".`);
    return keep({ words, text: words.map((w) => w.text).join(joiner(heard)), language: heard, model: basename(model) }, cached, autoFile);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/* ---------- fixing the words ---------- */

const norm = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, "");

export function alignText(timed, text, lang = "en") {
  const toks = [];
  text.split("\n").forEach((line, li) =>
    (UNSPACED.has(lang) ? segmentWords(line, lang).map((w) => w.text) : line.split(/\s+/).filter(Boolean)).forEach((t, i) => toks.push({ text: t, br: li > 0 && i === 0 })),
  );
  if (!toks.length) return [];
  const a = timed.map((w) => norm(w.text));
  const b = toks.map((t) => norm(t.text));
  const n = a.length;
  const m = b.length;
  const match = new Array(m).fill(-1);
  if (n * m <= 25_000_000) {
    const W = m + 1;
    const L = new Uint16Array((n + 1) * W);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--) L[i * W + j] = a[i] && a[i] === b[j] ? L[(i + 1) * W + j + 1] + 1 : Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
    for (let i = 0, j = 0; i < n && j < m; ) {
      if (a[i] && a[i] === b[j]) match[j++] = i++;
      else if (L[(i + 1) * W + j] >= L[i * W + j + 1]) i++;
      else j++;
    }
  } else {
    for (let i = 0, j = 0; j < m; j++) {
      const k = a.slice(i, i + 40).indexOf(b[j]);
      if (b[j] && k >= 0) {
        match[j] = i + k;
        i += k + 1;
      }
    }
  }
  const out = toks.map((t, k) => (match[k] >= 0 ? { ...t, start: timed[match[k]].start, end: timed[match[k]].end } : { ...t, start: NaN, end: NaN }));
  for (let k = 0; k < m; ) {
    if (!Number.isNaN(out[k].start)) {
      k++;
      continue;
    }
    let e = k;
    while (e < m && Number.isNaN(out[e].start)) e++;
    const heard = [];
    for (let i = k > 0 ? match[k - 1] + 1 : 0; i < (e < m ? match[e] : n); i++) if (a[i]) heard.push(i);
    if (heard.length === e - k) {
      for (let q = k; q < e; q++) {
        out[q].start = timed[heard[q - k]].start;
        out[q].end = timed[heard[q - k]].end;
      }
      k = e;
      continue;
    }
    let from = heard.length ? timed[heard[0]].start : k > 0 ? out[k - 1].end : (timed[0]?.start ?? 0);
    const to = heard.length ? timed[heard[heard.length - 1]].end : e < m ? out[e].start : Math.max(from + 0.35 * (e - k), timed.at(-1)?.end ?? 0);
    if (!heard.length && e < m) from = Math.max(from, to - 0.3 * (e - k));
    const step = Math.max(0.05, (to - from) / (e - k));
    for (let q = k; q < e; q++) {
      out[q].start = from + step * (q - k);
      out[q].end = from + step * (q - k + 1);
    }
    k = e;
  }
  return out;
}

/* ---------- laying out captions ---------- */

function paginate(words, maxWords, maxChars, sep) {
  const pages = [];
  let cur = [];
  let chars = 0;
  for (const w of words) {
    const prev = cur.at(-1);
    const brk =
      prev !== undefined &&
      (w.br ||
        cur.length >= maxWords ||
        chars + w.text.length > maxChars ||
        SENTENCE_END.test(prev.text) ||
        CLAUSE_END.test(prev.text) ||
        w.start - prev.end > 0.6);
    if (brk) {
      pages.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(w);
    chars += w.text.length + sep.length;
  }
  if (cur.length) pages.push(cur);
  return pages;
}

function layout(heard, style, width, height, size, letters, lead, lang) {
  const longest = (t) => Math.min(1.4, 0.35 + 0.075 * t.replace(/[^\p{L}\p{N}]/gu, "").length);
  const words = heard.map((w) => {
    const start = Math.max(0, w.start - lead);
    return { ...w, start, end: Math.max(start, Math.min(w.end - lead, start + longest(w.text))) };
  });
  const s = CAPTION_STYLES[style] ?? CAPTION_STYLES.bold;
  const u = (Math.min(width, height) / 100) * scaleOf(size);
  const wide = FULL_WIDTH.has(lang) ? 1 : (CHAR_EM[style] ?? 0.6) * (letters === "capitals" && style !== "bold" ? 1.2 : letters !== "capitals" && style === "bold" ? 0.85 : 1);
  const perLine = Math.max(8, Math.floor(boxWidth(style, width, height) / ((FONT[style] ?? 6) * u * wide)));
  const pages = paginate(words, s.maxWords * (UNSPACED.has(lang) ? 3 : 1), perLine * 2, joiner(lang));
  const shown = (t) => (letters === "as_said" ? t : t.replace(/[.,;:。、，；：،؛]+$/, ""));
  const states = [];
  let clock = 0;
  const push = (st) => {
    st.from = Math.max(st.from, clock);
    if (st.to - st.from < 0.02) return;
    states.push(st);
    clock = st.to;
  };
  pages.forEach((p, pi) => {
    const start = p[0].start;
    const next = pages[pi + 1]?.[0].start;
    let end = p[p.length - 1].end + 0.25;
    if (next !== undefined) end = next - end < 0.5 ? next : Math.min(end, next);
    const texts = p.map((w) => shown(w.text));
    const first = states.length;
    if (!s.highlight) push({ words: texts, active: -1, scale: 1, from: start, to: end });
    else p.forEach((w, i) => push({ words: texts, active: i, scale: 1, from: i === 0 ? start : w.start, to: i < p.length - 1 ? p[i + 1].start : end }));
    const leadState = states[first];
    if (s.pop && leadState && leadState.to - leadState.from > 0.2) {
      const t = leadState.from;
      states.splice(
        first,
        1,
        { ...leadState, scale: 0.78, from: t, to: t + 0.05 },
        { ...leadState, scale: 0.94, from: t + 0.05, to: t + 0.1 },
        { ...leadState, scale: 1.05, from: t + 0.1, to: t + 0.15 },
        { ...leadState, from: t + 0.15 },
      );
    }
  });
  return { pages, states };
}

const boxWidth = (style, width, height) =>
  width * (height > width ? 0.86 : style === "clean" || style === "boxed" ? 0.8 : 0.72);

function textOn(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.6 ? "#111111" : "#FFFFFF";
}

function namesIn(words, extra = []) {
  const names = new Set(extra.map(norm).filter(Boolean));
  words.forEach((w, i) => {
    const bare = w.text.replace(/^[^\p{L}\p{N}]+/u, "");
    const startsSentence = i === 0 || w.br || SENTENCE_END.test(words[i - 1].text);
    if (!startsSentence && /^\p{Lu}/u.test(bare) && !/^I(['’]|$)/u.test(bare)) names.add(norm(w.text));
  });
  return [...names];
}

function pageHtml(style, o) {
  const { width: W, height: H } = o;
  const vertical = H > W;
  const font = (FONT[style] ?? 6) * (Math.min(W, H) / 100) * scaleOf(o.size);
  const place =
    typeof o.position === "number"
      ? `top:${Math.min(96, Math.max(4, o.position))}%;transform:translate(-50%,-50%)`
      : o.position === "middle"
      ? "top:50%;transform:translate(-50%,-50%)"
      : o.position === "top"
        ? `top:${vertical ? 13 : 7}%;transform:translateX(-50%)`
        : `bottom:${vertical ? 21 : 8}%;transform:translateX(-50%)`;
  const sans = `system-ui,-apple-system,"Segoe UI","Helvetica Neue",Arial,sans-serif`;
  const outline = (w) => `.w{position:relative;display:inline-block}.w::before{content:attr(data-t);position:absolute;left:0;top:0;z-index:-1;-webkit-text-stroke:${w} #000;color:#000}`;
  const css = {
    bold: `.cap{font:900 ${font}px/1.12 "Arial Black","Arial Bold",Impact,${sans};text-transform:uppercase;letter-spacing:.01em;color:#fff}
      ${outline(".17em")}.w::before{text-shadow:0 .07em 0 rgba(0,0,0,.55)}.w{margin:0 .07em}.w.on{color:var(--hl);transform:scale(1.06)}`,
    highlight: `.cap{font:800 ${font}px/1.32 ${sans};color:#fff}
      .w{display:inline-block;padding:.02em .13em .07em;margin:0 -.04em;border-radius:.2em;text-shadow:0 .05em .2em rgba(0,0,0,.75)}.w.on{background:var(--hl);color:var(--on);text-shadow:none}`,
    reveal: `.cap{font:800 ${font}px/1.2 ${sans};color:#fff}${outline(".13em")}.later{visibility:hidden}.w.on{color:var(--hl)}`,
    clean: `.cap{font:700 ${font}px/1.25 ${sans};color:#fff;text-shadow:0 .04em .12em rgba(0,0,0,.9),0 0 .35em rgba(0,0,0,.55)}`,
    boxed: `.cap{font:700 ${font}px/1.55 ${sans};color:#fff}.inner{display:inline;background:rgba(0,0,0,.74);padding:.12em .45em;border-radius:.28em;-webkit-box-decoration-break:clone;box-decoration-break:clone}`,
  }[style] ?? "";
  const lang = /^[a-z]{2,3}$/.test(o.lang) ? o.lang : "en";
  return `<!doctype html><html lang="${lang}"${RTL.has(lang) ? ' dir="rtl"' : ""}><head><meta charset="utf-8"><style>
html,body{margin:0;width:${W}px;height:${H}px;overflow:hidden;background:${o.background ? `#000 url(${o.background}) center/100% 100% no-repeat` : "transparent"}}
.cap{position:absolute;left:50%;width:${boxWidth(style, W, H)}px;text-align:center;text-wrap:balance;--hl:${o.color};--on:${textOn(o.color)};${place};-webkit-font-smoothing:antialiased}
.inner{display:block;transform-origin:50% 60%}
${css}
.cap{text-transform:${{ as_said: "none", capitals: "uppercase", lowercase: "lowercase" }[o.letters] ?? "none"}}
.w.name{text-transform:none}
${UNSPACED.has(lang) ? ".w{margin-left:.03em;margin-right:.03em}" + (style === "highlight" ? ".w{margin-left:-.07em;margin-right:-.07em}" : "") : ""}
</style></head><body><div class="cap"><div class="inner" id="inner"></div></div><script>
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const NAMES = new Set(${JSON.stringify(o.letters === "lowercase" ? (o.names ?? []) : [])});
const isName = (w) => NAMES.has(w.toLowerCase().replace(/[^\\p{L}\\p{N}']+/gu, ""));
window.paint = (s) => {
  const el = document.getElementById("inner");
  el.style.transform = s.scale === 1 ? "" : "scale(" + s.scale + ")";
  el.innerHTML = s.words.map((w, i) => '<span class="w' + (i === s.active ? " on" : "") + (isName(w) ? " name" : "") + (${style === "reveal"} && i > s.active ? " later" : "") + '" data-t="' + esc(w) + '">' + esc(w) + "</span>").join(${JSON.stringify(joiner(lang))});
};
</script></body></html>`;
}

/* ---------- drawing ---------- */

let browser = null;
let idle;

async function drawingBrowser() {
  clearTimeout(idle);
  if (!browser) {
    browser = chromium.launch({ executablePath: findBrowser(), headless: true, args: ["--hide-scrollbars", "--force-color-profile=srgb"] }).catch((err) => {
      browser = null;
      throw err;
    });
  }
  return browser;
}

function releaseBrowser() {
  clearTimeout(idle);
  idle = setTimeout(async () => {
    const b = await (browser?.catch(() => null));
    browser = null;
    await b?.close().catch(() => {});
  }, 90_000);
  idle.unref?.();
}

async function withPage(width, height, html, use) {
  const b = await drawingBrowser();
  const ctx = await b.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  try {
    const page = await ctx.newPage();
    await page.setContent(html, { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready.then(() => true));
    return await use(page);
  } finally {
    await ctx.close().catch(() => {});
    releaseBrowser();
  }
}

/* ---------- putting it together ---------- */

const pickColor = (o) => (o.color && /^#[0-9a-f]{6}$/i.test(o.color) ? o.color : (CAPTION_STYLES[o.style]?.color ?? "#FFFFFF"));

async function timedWords(video, o) {
  const given = o.words?.filter((w) => w.text?.trim() && Number.isFinite(w.start) && Number.isFinite(w.end)).sort((p, q) => p.start - q.start);
  const transcript = given?.length
    ? { words: given, text: given.map((w) => w.text).join(" "), language: o.language && o.language !== "auto" ? o.language : "en", model: "given timings" }
    : await transcribe(video, o.language ?? "auto");
  const edited = o.text?.trim();
  const flat = (s) =>
    UNSPACED.has(transcript.language) ? norm(s.replace(/\s+/g, "")) : s.split(/\s+/).map(norm).filter(Boolean).join(" ");
  const same = edited !== undefined && flat(edited) === flat(transcript.text) && !edited.includes("\n");
  return { transcript, words: edited && !same ? alignText(transcript.words, edited, transcript.language) : transcript.words };
}

export async function previewCaptions(video, opts) {
  const o = withDefaults(opts);
  const info = await probe(video);
  const { transcript, words } = await timedWords(video, o);
  const lang = transcript.language;
  const { pages, states } = layout(words, o.style, info.width, info.height, o.size, lettersOf(o), o.lead ?? LEAD, lang);
  const want = (pages[0]?.[0].start ?? 0) + ((pages.at(-1)?.at(-1)?.end ?? 0) - (pages[0]?.[0].start ?? 0)) * 0.33;
  const page = pages.filter((p) => p.length >= Math.min(2, CAPTION_STYLES[o.style]?.maxWords ?? 3)).sort((p, q) => Math.abs(p[0].start - want) - Math.abs(q[0].start - want))[0] ?? pages[0];
  const mid = page ? page[Math.floor((page.length - 1) / 2)] : undefined;
  const state = states.find((s) => mid && s.from <= mid.start + 0.01 && s.to > mid.start && s.scale === 1) ?? states.find((s) => s.scale === 1);
  const at = state ? (state.from + state.to) / 2 : Math.min(1, info.duration / 2);

  mkdirSync(CACHE_DIR, { recursive: true });
  const key = createHash("sha1").update(video).digest("hex").slice(0, 12);
  const frame = join(CACHE_DIR, `frame-${key}.jpg`);
  await run(FFMPEG, ["-v", "error", "-y", "-ss", at.toFixed(3), "-i", video, "-frames:v", "1", "-q:v", "3", frame], BIG);
  const background = `data:image/jpeg;base64,${readFileSync(frame).toString("base64")}`;
  const image = join(CACHE_DIR, `preview-${key}.jpg`);
  await withPage(info.width, info.height, pageHtml(o.style, { ...info, position: o.position, size: o.size, color: pickColor(o), letters: lettersOf(o), lang, names: namesIn(words, o.names), background }), async (p) => {
    if (state) await p.evaluate((s) => window.paint(s), state);
    await p.screenshot({ path: image, type: "jpeg", quality: 85 });
  });
  rmSync(frame, { force: true });
  return { image, at };
}

const stamp = (t) => {
  const ms = Math.max(0, Math.round(t * 1000));
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3_600_000))}:${p(Math.floor(ms / 60_000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};

const withDefaults = (o) => ({ ...o, size: o.size ?? "medium", position: o.position ?? "bottom", style: o.style ?? "bold" });

export async function burnCaptions(video, opts, output) {
  const o = withDefaults(opts);
  const info = await probe(video);
  const { transcript, words } = await timedWords(video, o);
  const lang = transcript.language;
  const sep = joiner(lang);
  const { pages, states } = layout(words, o.style, info.width, info.height, o.size, lettersOf(o), o.lead ?? LEAD, lang);
  if (!states.length) throw new Error("There are no words to put on screen.");

  const work = mkdtempSync(join(tmpdir(), "flow-captions-"));
  try {
    const files = new Map();
    await withPage(info.width, info.height, pageHtml(o.style, { ...info, position: o.position, size: o.size, color: pickColor(o), letters: lettersOf(o), lang, names: namesIn(words, o.names) }), async (p) => {
      await p.screenshot({ path: join(work, "blank.png"), omitBackground: true });
      for (const s of states) {
        const id = JSON.stringify([s.words, s.active, s.scale]);
        if (files.has(id)) continue;
        const name = `c${String(files.size + 1).padStart(5, "0")}.png`;
        await p.evaluate((st) => window.paint(st), s);
        await p.screenshot({ path: join(work, name), omitBackground: true });
        files.set(id, name);
      }
    });

    const lines = ["ffconcat version 1.0"];
    let t = 0;
    const add = (file, dur) => lines.push(`file '${file}'`, `duration ${dur.toFixed(3)}`);
    for (const s of states) {
      if (s.from - t > 0.0005) add("blank.png", s.from - t);
      add(files.get(JSON.stringify([s.words, s.active, s.scale])), s.to - s.from);
      t = s.to;
    }
    add("blank.png", Math.max(0.05, info.duration - t + 1));
    lines.push("file 'blank.png'");
    writeFileSync(join(work, "captions.ffconcat"), lines.join("\n") + "\n");

    await run(
      FFMPEG,
      [
        "-y",
        "-i", video,
        "-safe", "0",
        "-f", "concat",
        "-i", join(work, "captions.ffconcat"),
        "-filter_complex", "[0:v][1:v]overlay=shortest=1:format=yuv420[v]",
        "-map", "[v]",
        "-map", "0:a?",
        "-c:v", "libx264",
        "-crf", "18",
        "-preset", "medium",
        "-pix_fmt", "yuv420p",
        "-c:a", "copy",
        "-movflags", "+faststart",
        output,
      ],
      BIG,
    );

    const srt = output.replace(/\.mp4$/i, ".srt");
    const srtLines = [];
    pages.forEach((p, i) => {
      const from = Math.max(0, p[0].start - (o.lead ?? LEAD));
      const to = Math.max(from + 0.1, p[p.length - 1].end - (o.lead ?? LEAD) + 0.2);
      srtLines.push(String(i + 1), `${stamp(from)} --> ${stamp(to)}`, p.map((w) => w.text).join(sep), "");
    });
    writeFileSync(srt, srtLines.join("\n"), "utf8");

    return {
      output,
      srt,
      captions: pages.length,
      words: words.length,
      duration: info.duration,
      transcript: transcript.text,
      language: transcript.language,
      model: transcript.model,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function captionedName(dir, video) {
  const base = basename(video).replace(/\.[^.]+$/, "");
  return join(dir, `${base}-captions.mp4`);
}

export async function renderEndCard(text, width, height, background, out) {
  const bg = background && existsSync(background) ? `data:image/jpeg;base64,${readFileSync(background).toString("base64")}` : "";
  const size = Math.round(Math.min(width, height) * (text.length > 40 ? 0.085 : 0.12));
  const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;width:${width}px;height:${height}px;overflow:hidden;background:#111}
    .bg{position:absolute;inset:-40px;background:${bg ? `url(${bg}) center/cover` : "#111"};filter:blur(28px) brightness(.42)}
    .t{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;padding:0 8%;
       font:900 ${size}px/1.12 "Arial Black","Helvetica Neue",Arial,sans-serif;color:#fff;text-wrap:balance;
       text-shadow:0 ${Math.round(size / 12)}px ${Math.round(size / 3)}px rgba(0,0,0,.55);white-space:pre-line}
  </style></head><body><div class="bg"></div><div class="t">${esc(text.trim())}</div></body></html>`;
  try {
    await withPage(width, height, html, (page) => page.screenshot({ path: out, type: "png" }));
  } finally {
    releaseBrowser();
  }
  return out;
}
