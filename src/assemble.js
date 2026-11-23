import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { renderEndCard } from "./captions.js";
import { FFMPEG, FFPROBE } from "./config.js";

const run = promisify(execFile);
const IS_MAC = process.platform === "darwin";
const IS_WIN = process.platform === "win32";
const FFMPEG_HINT = IS_MAC ? "brew install ffmpeg" : IS_WIN ? "winget install Gyan.FFmpeg" : "sudo apt install ffmpeg or sudo dnf install ffmpeg";

function cropFilter(c) {
  if (!c) return { crop: "", cw: 1, ch: 1 };
  const cw = Math.min(1, Math.max(0.1, c.w));
  const ch = Math.min(1, Math.max(0.1, c.h ?? c.w));
  const x = Math.min(1 - cw, Math.max(0, c.x ?? (1 - cw) / 2));
  const y = Math.min(1 - ch, Math.max(0, c.y ?? (1 - ch) / 2));
  return { crop: `crop=iw*${cw.toFixed(4)}:ih*${ch.toFixed(4)}:iw*${x.toFixed(4)}:ih*${y.toFixed(4)},`, cw, ch };
}

async function sharpness(file, at, sigma = 0) {
  const { stdout } = await run(FFMPEG, [
    "-v", "error", "-ss", Math.max(0, at).toFixed(3), "-i", file, "-frames:v", "1",
    "-vf", `${sigma > 0 ? `gblur=sigma=${sigma.toFixed(2)},` : ""}scale=480:270,format=gray`, "-f", "rawvideo", "-",
  ], { encoding: "buffer", maxBuffer: 1 << 22 });
  const g = stdout;
  const w = 480, h = 270;
  let sum = 0, sq = 0, n = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    const l = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - w] - g[i + w];
    sum += l; sq += l * l; n++;
  }
  return n ? sq / n - (sum / n) ** 2 : 0;
}

async function matchSoftness(prev, prevEnd, clip, from) {
  const target = await sharpness(prev, prevEnd - 0.05);
  if ((await sharpness(clip, from)) < target * 1.15) return 0;
  let best = 0, gap = Infinity;
  for (const sigma of [0.3, 0.45, 0.6, 0.8, 1.0, 1.3, 1.7, 2.2]) {
    const d = Math.abs((await sharpness(clip, from, sigma)) - target);
    if (d < gap) { gap = d; best = sigma; }
  }
  return best;
}

export async function watermarkMask(samples, width, height, out, margin = 0) {
  const x0 = Math.floor(width * 0.7), y0 = Math.floor(height * 0.65);
  const w = width - x0, h = height - y0;
  const frames = [];
  for (const sm of samples) {
    const { stdout } = await run(FFMPEG, [
      "-v", "error", "-ss", Math.max(0, sm.at).toFixed(3), "-i", sm.file, "-frames:v", "1",
      "-vf", `${sm.vf},crop=${w}:${h}:${x0}:${y0},format=gray`, "-f", "rawvideo", "-",
    ], { encoding: "buffer", maxBuffer: 1 << 24 }).catch(() => ({ stdout: Buffer.alloc(0) }));
    const b = stdout;
    if (b.length === w * h) frames.push(b);
  }
  if (frames.length < 8) return null;
  const k = Math.floor(frames.length * 0.05);
  const low = new Float64Array(w * h);
  const col = new Array(frames.length);
  for (let i = 0; i < w * h; i++) {
    for (let f = 0; f < frames.length; f++) col[f] = frames[f][i];
    col.sort((p, q) => p - q);
    low[i] = col[k];
  }
  const sat = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) sat[(y + 1) * (w + 1) + x + 1] = low[y * w + x] + sat[y * (w + 1) + x + 1] + sat[(y + 1) * (w + 1) + x] - sat[y * (w + 1) + x];
  const box = (x, y, r) => {
    const a = Math.max(0, x - r), b = Math.max(0, y - r), c = Math.min(w, x + r + 1), d = Math.min(h, y + r + 1);
    return (sat[d * (w + 1) + c] - sat[b * (w + 1) + c] - sat[d * (w + 1) + a] + sat[b * (w + 1) + a]) / ((c - a) * (d - b));
  };
  const hit = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (low[y * w + x] - box(x, y, 15) > 45) hit[y * w + x] = 1;
  const scale = Math.min(width, height) / 1080;
  const win = Math.round(100 * scale);
  const hs = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) hs[(y + 1) * (w + 1) + x + 1] = hit[y * w + x] + hs[y * (w + 1) + x + 1] + hs[(y + 1) * (w + 1) + x] - hs[y * (w + 1) + x];
  let best = 0, bx = 0, by = 0;
  for (let y = 0; y + win <= h; y += 2) for (let x = 0; x + win <= w; x += 2) {
    const c = hs[(y + win) * (w + 1) + x + win] - hs[y * (w + 1) + x + win] - hs[(y + win) * (w + 1) + x] + hs[y * (w + 1) + x];
    if (c > best) { best = c; bx = x; by = y; }
  }
  let minX = w, maxX = -1, minY = h, maxY = -1;
  for (let y = by; y < by + win; y++) for (let x = bx; x < bx + win; x++) {
    if (hit[y * w + x]) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  }
  const bw = maxX - minX + 1, bh = maxY - minY + 1;
  if (process.env.FLOW_STUDIO_DEBUG || process.env.FLOW_MCP_DEBUG) console.error("watermark", { frames: frames.length, best, box: [x0 + minX, x0 + maxX, y0 + minY, y0 + maxY] });
  if (best < 30 * scale * scale || maxX < 0 || bw < 20 * scale || bw > 160 * scale || Math.abs(bw - bh) > 0.3 * Math.max(bw, bh)) return null;
  const cx = x0 + (minX + maxX) / 2, cy = y0 + (minY + maxY) / 2, r = Math.max(bw, bh) / 2 + 3 + 3 * scale + margin * scale;
  const mask = Buffer.alloc(width * height);
  for (let y = Math.floor(cy - r - 2); y <= Math.ceil(cy + r + 2); y++) for (let x = Math.floor(cx - r - 2); x <= Math.ceil(cx + r + 2); x++) {
    if (x < 0 || y < 0 || x >= width || y >= height) continue;
    const ax = Math.abs(x - cx) / r, ay = Math.abs(y - cy) / r;
    if (margin > 0 ? ax + ay <= 1 : Math.cbrt(ax * ax) + Math.cbrt(ay * ay) <= 1.15) mask[y * width + x] = 255;
  }
  writeFileSync(out, Buffer.concat([Buffer.from(`P5\n${width} ${height}\n255\n`), mask]));
  return { cx, cy, r };
}

async function ghostMarks(file, width, height, mark) {
  const scale = Math.min(width, height) / 1080;
  const pad = Math.round(90 * scale);
  const x0 = Math.max(0, Math.round(mark.cx - mark.r - pad)), x1 = Math.min(width, Math.round(mark.cx + mark.r + pad));
  const y0 = Math.max(0, Math.round(mark.cy - mark.r)), y1 = Math.min(height, Math.round(mark.cy + mark.r));
  const w = x1 - x0, h = y1 - y0, fps = 24;
  const { stdout } = await run(FFMPEG, ["-v", "error", "-i", file, "-vf", `fps=${fps},crop=${w}:${h}:${x0}:${y0},format=gray`, "-f", "rawvideo", "-"], { encoding: "buffer", maxBuffer: 1 << 30 })
    .catch(() => ({ stdout: Buffer.alloc(0) }));
  const all = stdout;
  const n = Math.floor(all.length / (w * h));
  const r = Math.round(15 * scale);
  const hits = [];
  for (let f = 0; f < n; f++) {
    const fr = all.subarray(f * w * h, (f + 1) * w * h);
    const sat = new Float64Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) sat[(y + 1) * (w + 1) + x + 1] = fr[y * w + x] + sat[y * (w + 1) + x + 1] + sat[(y + 1) * (w + 1) + x] - sat[y * (w + 1) + x];
    let count = 0, sx = 0, sy = 0, minX = w, maxX = -1, minY = h, maxY = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const a = Math.max(0, x - r), b = Math.max(0, y - r), c = Math.min(w, x + r + 1), d = Math.min(h, y + r + 1);
      const mean = (sat[d * (w + 1) + c] - sat[b * (w + 1) + c] - sat[d * (w + 1) + a] + sat[b * (w + 1) + a]) / ((c - a) * (d - b));
      if (fr[y * w + x] - mean > 38) { count++; sx += x; sy += y; minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
    }
    const bw = maxX - minX + 1, bh = maxY - minY + 1;
    const markLike = bw >= mark.r * 0.8 && bh >= mark.r * 0.8 && bw <= mark.r * 3.2 && Math.abs(bw - bh) <= 0.5 * Math.max(bw, bh);
    const level = Math.abs(y0 + sy / Math.max(1, count) - mark.cy) < mark.r * 0.5;
    if (count > 150 * scale * scale && markLike && level) hits.push({ t: f / fps, x: x0 + sx / count, y: y0 + sy / count });
  }
  const near = 8 * scale;
  const spans = [];
  for (const h2 of hits) {
    const last = spans.at(-1);
    if (last && h2.t - last.to <= 0.3 && Math.hypot(h2.x - last.x / last.n, h2.y - last.y / last.n) < near) {
      last.to = h2.t; last.x += h2.x; last.y += h2.y; last.n++;
      continue;
    }
    spans.push({ at: h2.t, to: h2.t, x: h2.x, y: h2.y, n: 1 });
  }
  return spans.map((sp) => ({ at: Math.max(0, sp.at - 0.07), to: sp.to + 1 / fps + 0.07, x: sp.x / sp.n, y: sp.y / sp.n }));
}

async function probe(file) {
  const { stdout } = await run(FFPROBE, ["-v", "error", "-show_entries", "stream=codec_type,width,height,duration:format=duration", "-of", "json", file]).catch(() => {
    throw new Error(`"${basename(file)}" isn't a playable video - it may be an unfinished download or a ZIP of several clips. Remove it, or pick other clips.`);
  });
  const data = JSON.parse(stdout);
  const video = data.streams.find((s) => s.codec_type === "video");
  if (!video?.width || !video.height) throw new Error(`${file} has no video stream.`);
  const picture = Number(video.duration);
  return {
    width: video.width,
    height: video.height,
    duration: picture > 0 ? picture : Number(data.format.duration),
    hasAudio: data.streams.some((s) => s.codec_type === "audio"),
  };
}

function defaultClips(dir) {
  if (!existsSync(dir)) {
    throw new Error(`There's no "${basename(dir)}" folder in your films yet. Add clips with "Upload a video" or "From my films", or type the name of a folder that already has clips in it.`);
  }
  const files = readdirSync(dir).filter((f) => /\.mp4$/i.test(f) && !/^narration-/i.test(f));
  const numbered = new Map();
  for (const f of files.sort()) {
    const key = f.match(/^((?:scene|clip|edit)-\d+)(-v\d+)?\.mp4$/i)?.[1];
    if (key && !numbered.has(key)) numbered.set(key, join(dir, f));
  }
  if (numbered.size) return [...numbered.values()];
  return files
    .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => a.t - b.t)
    .map((x) => join(dir, x.f));
}

export async function extractAudio(video, target) {
  await run(FFMPEG, ["-y", "-i", video, "-vn", "-af", "highpass=f=80,acompressor=threshold=-18dB:ratio=3:attack=5:release=120,loudnorm=I=-16:TP=-1.5:LRA=11", "-ar", "48000", "-ac", "2", target]);
  const { stdout } = await run(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", target]);
  return { output: target, duration: Number(stdout.trim()) };
}

export async function voiceTrack(lines, out) {
  if (!lines?.length) throw new Error("No voice lines given.");
  const work = mkdtempSync(join(tmpdir(), "flow-voice-"));
  try {
    const quiet = (keep) => `silenceremove=start_periods=1:start_threshold=-42dB:start_silence=${keep}`;
    const cuts = [];
    for (const [i, l] of lines.entries()) {
      if (!existsSync(l.file)) throw new Error(`File not found: ${l.file}`);
      const from = Math.max(0, l.from ?? 0);
      const trim = `atrim=start=${from.toFixed(3)}${l.to !== undefined ? `:end=${l.to.toFixed(3)}` : ""}`;
      const cut = join(work, `line-${i + 1}.wav`);
      await run(FFMPEG, ["-v", "error", "-y", "-i", l.file, "-vn", "-af", `${trim},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,${quiet(0.04)},areverse,${quiet(0.08)},areverse`, "-c:a", "pcm_s16le", cut]).catch(
        (err) => {
          throw new Error(err.code === "ENOENT" ? `ffmpeg is not installed (${FFMPEG_HINT}).` : `Could not cut voice line ${i + 1}: ${(err.stderr ?? String(err)).slice(-300)}`);
        },
      );
      const { stdout } = await run(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", cut]);
      const seconds = Number(stdout.trim());
      if (!(seconds > 0.05)) throw new Error(`Voice line ${i + 1} has no speech in it (from ${from}${l.to !== undefined ? ` to ${l.to}` : ""}).`);
      cuts.push({ file: cut, seconds });
    }
    const args = ["-y"];
    const filters = [];
    const placed = [];
    for (const [i, l] of lines.entries()) {
      const speed = l.max_seconds && cuts[i].seconds > l.max_seconds ? Math.min(1.25, cuts[i].seconds / l.max_seconds) : 1;
      const seconds = cuts[i].seconds / speed;
      const delay = Math.round(Math.max(0, l.at) * 1000);
      args.push("-i", cuts[i].file);
      filters.push(
        `[${i}:a]${speed > 1.001 ? `atempo=${speed.toFixed(3)},` : ""}loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000` +
          `,afade=t=in:d=0.02,afade=t=out:st=${Math.max(0, seconds - 0.04).toFixed(3)}:d=0.04,adelay=${delay}|${delay}[l${i}]`,
      );
      placed.push({ at: l.at, seconds: Number(seconds.toFixed(2)), speed: Number(speed.toFixed(3)) });
    }
    const warnings = [];
    placed.forEach((p, i) => {
      const next = placed[i + 1];
      if (next && p.at + p.seconds > next.at + 0.02) warnings.push(`Line ${i + 1} runs ${(p.at + p.seconds - next.at).toFixed(2)} s into line ${i + 2}.`);
      if (lines[i].max_seconds && p.seconds > lines[i].max_seconds + 0.02) warnings.push(`Line ${i + 1} still needs ${p.seconds} s after speeding up as far as sounds natural (1.25x).`);
    });
    filters.push(lines.length > 1 ? `${lines.map((_, i) => `[l${i}]`).join("")}amix=inputs=${lines.length}:duration=longest:dropout_transition=0:normalize=0[a]` : "[l0]anull[a]");
    args.push("-filter_complex", filters.join(";"), "-map", "[a]", "-c:a", "pcm_s16le", out);
    try {
      await run(FFMPEG, args, { maxBuffer: 32 * 1024 * 1024 });
    } catch (err) {
      throw new Error(err.code === "ENOENT" ? `ffmpeg is not installed (${FFMPEG_HINT}).` : `ffmpeg could not build the voice track: ${(err.stderr ?? String(err)).slice(-400)}`);
    }
    return { file: out, lines: placed, warnings };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function musicCurve(points) {
  if (!points?.length) return "";
  const p = [...points].sort((a, b) => a.at - b.at);
  let expr = p[p.length - 1].volume.toFixed(3);
  for (let i = p.length - 2; i >= 0; i--) {
    const [a, b] = [p[i], p[i + 1]];
    const line = `${a.volume.toFixed(3)}+(${(b.volume - a.volume).toFixed(3)})*(t-${a.at.toFixed(3)})/${Math.max(0.001, b.at - a.at).toFixed(3)}`;
    expr = `if(lt(t,${b.at.toFixed(3)}),${line},${expr})`;
  }
  return `,volume='if(lt(t,${p[0].at.toFixed(3)}),${p[0].volume.toFixed(3)},${expr})':eval=frame`;
}

export async function assemble(o) {
  if (o.clips?.length) mkdirSync(o.dir, { recursive: true });
  const out = join(o.dir, o.output_name.replace(/[^\w.-]+/g, "_").replace(/(\.mp4)?$/, ".mp4"));
  const clips = (o.clips?.length ? o.clips : defaultClips(o.dir)).filter((c) => c !== out);
  if (!clips.length) throw new Error(`No clips found in ${o.dir}. Generate or download a clip first, or pass clips explicitly.`);
  for (const f of [...clips, o.music, o.voiceover, ...(o.inserts ?? []).map((x) => x.clip)]) if (f && !existsSync(f)) throw new Error(`File not found: ${f}`);

  let infos = await Promise.all(clips.map(probe));
  const windows = clips.map((_, i) => {
    const t = o.trims?.[i];
    const from = Math.min(Math.max(0, t?.from ?? 0), Math.max(0, infos[i].duration - 0.2));
    const to = Math.min(infos[i].duration, Math.max(from + 0.2, t?.to ?? infos[i].duration));
    const trimmed = from > 0.01 || to < infos[i].duration - 0.01;
    const fade = (s, cut) => Math.min(2, Math.max(cut ? 0.015 : 0, s ?? 0));
    const { crop, cw, ch } = cropFilter(t?.crop);
    return {
      from, to, trimmed, crop, cw, ch,
      volume: Math.min(2, Math.max(0, t?.volume ?? 1)),
      fadeIn: fade(t?.fade_in, from > 0.01), fadeOut: fade(t?.fade_out, to < infos[i].duration - 0.01),
      soften: Math.min(3, Math.max(0, t?.soften_in ?? 0)),
      saturation: Math.min(2, Math.max(0.5, t?.saturation ?? 1)),
    };
  });
  infos = infos.map((info, i) => ({
    ...info,
    duration: windows[i].to - windows[i].from,
    width: Math.round(info.width * windows[i].cw),
    height: Math.round(info.height * windows[i].ch),
  }));
  const userClips = clips.length;
  const inserts = await Promise.all(
    (o.inserts ?? []).map(async (x) => {
      if (x.over < 1 || x.over > userClips) throw new Error(`Insert "${basename(x.clip)}" covers clip ${x.over}, but the film has ${userClips} clip(s).`);
      const k = x.over - 1;
      const info = await probe(x.clip);
      const from = Math.min(Math.max(0, x.from ?? 0), Math.max(0, info.duration - 0.2));
      const at = Math.min(Math.max(0, x.at), Math.max(0, infos[k].duration - 0.2));
      const seconds = Math.min(x.seconds ?? Infinity, info.duration - from, infos[k].duration - at);
      return { k, file: x.clip, from, at, seconds, volume: x.volume ?? 0.3, hasAudio: info.hasAudio, crop: cropFilter(x.crop).crop };
    }),
  );
  if (o.end_card?.text?.trim()) {
    const work = mkdtempSync(join(tmpdir(), "flow-card-"));
    const last = clips.length - 1;
    const { width: w, height: h } = infos.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
    const still = join(work, "last.jpg");
    await run(FFMPEG, ["-y", "-ss", Math.max(0, windows[last].to - 0.1).toFixed(3), "-i", clips[last], "-frames:v", "1", "-q:v", "2", still]).catch(() => undefined);
    const png = await renderEndCard(o.end_card.text, w, h, still, join(work, "card.png"));
    const seconds = Math.min(10, Math.max(1, o.end_card.seconds ?? 2.5));
    const card = join(o.dir, `${o.output_name.replace(/[^\w.-]+/g, "_").replace(/\.mp4$/, "")}-endcard.mp4`);
    await run(FFMPEG, [
      "-y", "-loop", "1", "-t", seconds.toFixed(2), "-i", png, "-f", "lavfi", "-t", seconds.toFixed(2), "-i", "anullsrc=r=48000:cl=stereo",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "24", "-c:a", "aac", "-shortest", card,
    ]);
    rmSync(work, { recursive: true, force: true });
    clips.push(card);
    windows.push({ from: 0, to: seconds, trimmed: false, crop: "", cw: 1, ch: 1, volume: 1, fadeIn: 0, fadeOut: 0, soften: 0, saturation: 1 });
    infos.push({ width: w, height: h, duration: seconds, hasAudio: true });
  }
  let hold = 0;
  if (o.hold_last_frame !== false && o.voiceover) {
    const { stdout } = await run(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", o.voiceover]);
    hold = Math.max(0, Number(stdout.trim()) + 0.6 - infos.reduce((sum, i) => sum + i.duration, 0));
  }
  if (o.end_hold) hold = Math.max(hold, o.end_hold.seconds);
  const biggest = infos.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
  const asked = o.size?.match(/^(\d{2,4})x(\d{2,4})$/);
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const width = even(asked ? Number(asked[1]) : biggest.width);
  const height = even(asked ? Number(asked[2]) : biggest.height);
  const args = ["-y"];
  clips.forEach((clip, i) => {
    const win = windows[i];
    if (win.trimmed) args.push("-ss", win.from.toFixed(3), "-t", (win.to - win.from).toFixed(3));
    args.push("-i", clip);
  });
  const filters = [];
  const clipVolume = Math.min(1, Math.max(0, o.clip_volume ?? 1));
  const edges = (i) => {
    const { fadeIn, fadeOut } = windows[i];
    return (fadeIn > 0 ? `,afade=t=in:d=${fadeIn.toFixed(3)}` : "") +
      (fadeOut > 0 ? `,afade=t=out:st=${Math.max(0, infos[i].duration - fadeOut).toFixed(3)}:d=${fadeOut.toFixed(3)}` : "");
  };
  const blurs = await Promise.all(
    clips.map((clip, i) => (i > 0 && windows[i].soften > 0 ? matchSoftness(clips[i - 1], windows[i - 1].to, clip, windows[i].from) : Promise.resolve(0))),
  );
  infos.forEach((info, i) => {
    const freeze = hold > 0.05 && i === infos.length - 1 ? `,tpad=stop_mode=clone:stop_duration=${hold.toFixed(2)}` : "";
    const base = `[${i}:v]${windows[i].crop}scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24,setpts=PTS-STARTPTS${Math.abs(windows[i].saturation - 1) > 0.005 ? `,hue=s=${windows[i].saturation.toFixed(3)}` : ""}`;
    const end = `${freeze}[v${i}]`;
    if (blurs[i] > 0) {
      const d = windows[i].soften.toFixed(2);
      filters.push(
        `${base},split[sh${i}][so${i}]`,
        `[so${i}]gblur=sigma=${blurs[i].toFixed(2)}[bl${i}]`,
        `[bl${i}][sh${i}]blend=all_expr='A*(1-min(1,T/${d}))+B*min(1,T/${d})'${end}`,
      );
    } else {
      filters.push(`${base}${end}`);
    }
    filters.push(
      info.hasAudio
        ? `[${i}:a]atrim=end=${info.duration.toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,volume=${(clipVolume * windows[i].volume).toFixed(3)}${edges(i)}${hold > 0.05 && i === infos.length - 1 ? `,apad=pad_dur=${hold.toFixed(2)}` : ""}[a${i}]`
        : `anullsrc=r=48000:cl=stereo,atrim=duration=${(info.duration + (i === infos.length - 1 ? hold : 0)).toFixed(2)}[a${i}]`,
    );
  });
  let input = clips.length;
  const vOut = infos.map((_, i) => `[v${i}]`);
  const aOut = infos.map((_, i) => `[a${i}]`);
  inserts.forEach((x, j) => {
    args.push("-i", x.file);
    const end = (x.at + x.seconds).toFixed(3);
    filters.push(
      `[${input}:v]trim=start=${x.from.toFixed(3)}:duration=${x.seconds.toFixed(3)},setpts=PTS-STARTPTS+${x.at.toFixed(3)}/TB,${x.crop}` +
        `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24[iv${j}]`,
      `${vOut[x.k]}[iv${j}]overlay=enable='between(t,${x.at.toFixed(3)},${end})':eof_action=pass[ov${j}]`,
    );
    vOut[x.k] = `[ov${j}]`;
    if (x.hasAudio && x.volume > 0) {
      const ms = Math.round(x.at * 1000);
      filters.push(
        `[${input}:a]atrim=start=${x.from.toFixed(3)}:duration=${x.seconds.toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,volume=${x.volume},adelay=${ms}|${ms}[ia${j}]`,
        `${aOut[x.k]}[ia${j}]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[oa${j}]`,
      );
      aOut[x.k] = `[oa${j}]`;
    }
    input++;
  });
  let watermarkNote;
  let markDir = "";
  let markBox = null;
  if (o.remove_watermark) {
    markDir = mkdtempSync(join(tmpdir(), "flow-mark-"));
    const mask = join(markDir, "mark.pgm");
    const samples = clips.slice(0, userClips).flatMap((file, i) => {
      const vf = `${windows[i].crop}scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`;
      const span = windows[i].to - windows[i].from;
      const n = Math.max(6, Math.min(24, Math.round(span * 1.5)));
      return Array.from({ length: n }, (_, j) => ({ file, at: windows[i].from + (span * (j + 0.5)) / n, vf }));
    });
    markBox = await watermarkMask(samples, width, height, mask, o.watermark_margin ?? 0);
    if (markBox) {
      filters.push(`${infos.map((_, i) => `${vOut[i]}${aOut[i]}`).join("")}concat=n=${clips.length}:v=1:a=1[vraw][clipaudio]`);
      filters.push(`[vraw]removelogo=filename=${mask.replace(/[\\:']/g, "\\$&")}[v]`);
      watermarkNote = "watermark painted out";
    } else {
      filters.push(`${infos.map((_, i) => `${vOut[i]}${aOut[i]}`).join("")}concat=n=${clips.length}:v=1:a=1[v][clipaudio]`);
      watermarkNote = "no corner watermark found; nothing painted out";
    }
  } else {
    filters.push(`${infos.map((_, i) => `${vOut[i]}${aOut[i]}`).join("")}concat=n=${clips.length}:v=1:a=1[v][clipaudio]`);
  }

  let picture = "[v]";
  if (o.end_hold?.fade) {
    const total = infos.reduce((sum, i) => sum + i.duration, 0) + hold;
    filters.push(`[v]fade=t=out:st=${(total - o.end_hold.fade).toFixed(3)}:d=${o.end_hold.fade.toFixed(3)}[vfade]`);
    picture = "[vfade]";
  }
  const mix = ["[clipaudio]"];
  if (o.music) {
    args.push("-stream_loop", "-1", "-i", o.music);
    filters.push(`[${input}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${Math.min(2, Math.max(0, o.music_volume)).toFixed(3)}${musicCurve(o.music_curve)}[music]`);
    mix.push("[music]");
    input++;
  }
  if (o.voiceover) {
    args.push("-i", o.voiceover);
    if (o.music && o.duck_music) {
      filters.push(
        `[${input}:a]aresample=48000,aformat=channel_layouts=stereo,asplit=2[vo][side]`,
        `[music][side]sidechaincompress=threshold=0.02:ratio=6:attack=60:release=500[ducked]`,
      );
      mix[mix.indexOf("[music]")] = "[ducked]";
    } else {
      filters.push(`[${input}:a]aresample=48000,aformat=channel_layouts=stereo[vo]`);
    }
    mix.push("[vo]");
  }
  const level = o.loudness !== undefined ? `loudnorm=I=${Math.min(-9, Math.max(-30, o.loudness))}:TP=-1.5:LRA=11,aresample=48000` : "anull";
  filters.push(mix.length > 1 ? `${mix.join("")}amix=inputs=${mix.length}:duration=first:dropout_transition=0:normalize=0,${level}[a]` : `[clipaudio]${level}[a]`);

  const output = out;
  args.push(
    "-filter_complex", filters.join(";"),
    "-map", picture, "-map", "[a]",
    "-c:v", "libx264", "-crf", "18", "-preset", "medium", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart",
    output,
  );
  try {
    await run(FFMPEG, args, { maxBuffer: 32 * 1024 * 1024 });
  } catch (err) {
    throw new Error(err.code === "ENOENT" ? `ffmpeg is not installed (${FFMPEG_HINT}).` : `ffmpeg failed: ${(err.stderr ?? String(err)).slice(-600)}`);
  } finally {
    if (markDir) rmSync(markDir, { recursive: true, force: true });
  }
  if (markBox) {
    const ghosts = await ghostMarks(output, width, height, markBox);
    if (ghosts.length) {
      const dir = mkdtempSync(join(tmpdir(), "flow-ghost-"));
      const R = markBox.r + 6 * (Math.min(width, height) / 1080);
      const steps = ghosts.map((g, n) => {
        const mask = Buffer.alloc(width * height);
        for (let y = Math.floor(g.y - R - 2); y <= Math.ceil(g.y + R + 2); y++) for (let x = Math.floor(g.x - R - 2); x <= Math.ceil(g.x + R + 2); x++) {
          if (x < 0 || y < 0 || x >= width || y >= height) continue;
          const ax = Math.abs(x - g.x) / R, ay = Math.abs(y - g.y) / R;
          if (Math.cbrt(ax * ax) + Math.cbrt(ay * ay) <= 1.15) mask[y * width + x] = 255;
        }
        const file = join(dir, `ghost-${n}.pgm`);
        writeFileSync(file, Buffer.concat([Buffer.from(`P5\n${width} ${height}\n255\n`), mask]));
        return `removelogo=filename=${file.replace(/[\\:']/g, "\\$&")}:enable='between(t,${g.at.toFixed(2)},${g.to.toFixed(2)})'`;
      });
      const fixed = output.replace(/\.mp4$/, "") + "-ghosts.mp4";
      try {
        await run(FFMPEG, ["-y", "-v", "error", "-i", output, "-vf", steps.join(","), "-c:v", "libx264", "-crf", "18", "-preset", "medium", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", fixed], { maxBuffer: 32 * 1024 * 1024 });
        renameSync(fixed, output);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      watermarkNote = `watermark painted out, plus ${ghosts.length} brief second cop${ghosts.length === 1 ? "y" : "ies"} at ${ghosts.map((g) => `${g.at.toFixed(1)}-${g.to.toFixed(1)} s`).join(", ")}`;
    }
  }
  let lufs;
  if (o.loudness !== undefined) {
    const target = Math.min(-9, Math.max(-30, o.loudness));
    lufs = await integratedLoudness(output);
    if (lufs !== undefined && Math.abs(lufs - target) > 0.3) {
      const fixed = output.replace(/\.mp4$/, "") + "-level.mp4";
      await run(FFMPEG, [
        "-y", "-i", output, "-c:v", "copy",
        "-af", `volume=${(target - lufs).toFixed(2)}dB,alimiter=limit=0.84:level=false:attack=2:release=50`,
        "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", fixed,
      ], { maxBuffer: 32 * 1024 * 1024 });
      renameSync(fixed, output);
      lufs = await integratedLoudness(output);
    }
  }
  return {
    output, clips, duration: infos.reduce((sum, i) => sum + i.duration, 0) + hold, held_last_frame: Number(hold.toFixed(2)),
    ...(lufs !== undefined ? { loudness: Number(lufs.toFixed(1)) } : {}),
    ...(watermarkNote ? { watermark: watermarkNote } : {}),
  };
}

async function integratedLoudness(file) {
  const { stderr } = await run(FFMPEG, ["-hide_banner", "-i", file, "-vn", "-af", "loudnorm=print_format=json", "-f", "null", "-"], { maxBuffer: 32 * 1024 * 1024 });
  const m = String(stderr).match(/"input_i"\s*:\s*"(-?[\d.]+)"/);
  return m ? Number(m[1]) : undefined;
}
