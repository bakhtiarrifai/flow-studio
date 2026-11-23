// The Flow driver: everything that clicks inside the Flow tab lives here.
//
// Flow has no public interface for this, so the driver finds controls by their accessible names and custom element
// tags. When Google changes the page, this is the file that needs updating: the names are collected in UI below.
import { execFileSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { getFlowPage } from "./browser.js";
import { CAST_FILE, DOWNLOAD_DIR, FLOW_URL, HOME, OUT, safeName } from "./config.js";

const UI = {
  tile: "flow-grid-tile-container",
  errorTile: "flow-error-tile",
  videoTile: "flow-video-tile",
  imageTile: "flow-image-tile",
  sceneTile: "flow-scene-tile",
  characterTile: "flow-character-tile",
  scroller: ".page-container",
  promptBox: ".ProseMirror",
  account: "Account details",
  closeAccount: "Close account panel",
  credits: /Google Flow credits/,
  settings: "Settings trigger",
  modelPicker: "Select model family",
  quote: /^\d[\d,]*\s+credits?$/,
  agentToggle: /^(Flow )?Agent$/,
  agentSettings: /^(Agent s|S)ettings$/,
  newSession: "Start new session",
  closeSession: "Close",
  onboarding: /dismiss onboarding message/,
  clearPrompt: "Clear prompt",
  start: "Start generation",
  addMedia: "Add media menu",
  upload: "Upload",
  assetList: "Asset list",
  addToPrompt: "Add to prompt",
  ingredients: "Add ingredients to the prompt box",
  ingredientChip: "Ingredient",
  startFrame: "Start",
  endFrame: "End",
  more: "More options",
  nav: "Project navigation",
  back: "Back button to go to previous page",
  portrait: "Generated character image",
  googleAccount: 'a[aria-label^="Google Account:"]',
  openProject: 'a[aria-label="Open project"]',
  editProjectTitle: "Edit project title",
  newProject: /New project/,
};

const IMAGE_TIMEOUT = 3 * 60_000;
const VIDEO_TIMEOUT = 12 * 60_000;
const EDIT_TIMEOUT = 10 * 60_000;
const ASSET = "asset:";
// Files this tool uploads into Flow carry this prefix, so they are never mistaken for a finished generation.
const OWN_UPLOAD = "fs-";

const sleep = (page, ms) => page.waitForTimeout(ms);
const visible = (locator, timeout = 0) => (timeout ? locator.waitFor({ state: "visible", timeout }).then(() => true, () => false) : locator.isVisible().catch(() => false));
const oneLine = (text) => text.replace(/\s*\n+\s*/g, " ").trim();
const quoted = (text) => text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const addNote = (job, note) => {
  if (job) job.note = [job.note, note].filter(Boolean).join(" · ");
};

// ---------------------------------------------------------------- session

export async function flowState(detailed = false) {
  const page = await getFlowPage();
  const url = page.url();
  // Signed-out visitors land on the marketing page or Google's sign-in; both show a link to Google's sign-in.
  const signInLink = await page.locator('a[href*="accounts.google.com/ServiceLogin"]').count().catch(() => 0);
  const signedIn = !/\/about|accounts\.google\.com/.test(url) && !signInLink;
  const inProject = /\/project\//.test(url);
  const state = { url, signedIn, inProject };
  if (signedIn) state.account = await accountEmail(page);
  if (!signedIn) state.hint = "Not signed in. Run `npm run login` in the flow-studio folder and sign in to Google in the window that opens.";
  else if (!inProject) state.hint = "Signed in, but no Flow project is open. Open or create a project in the Flow browser window.";
  else if (detailed) {
    state.plan = await page.getByRole("button", { name: UI.account }).innerText().then((t) => t.trim().split("\n")[0], () => undefined);
    state.credits_remaining = await readCredits(page).catch(() => undefined);
    state.composer = await page.getByRole("button", { name: UI.settings }).innerText().then(oneLine, () => undefined);
  }
  return state;
}

async function requireProject() {
  const state = await flowState();
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  return getFlowPage();
}

async function dismissOverlays(page) {
  // With focus left on a navigation item, Escape slides the whole navigation out of reach; drop the focus first.
  await page.evaluate(() => document.activeElement?.blur()).catch(() => {});
  await page.keyboard.press("Escape");
  const close = page.getByRole("button", { name: UI.closeAccount });
  if (await visible(close)) await close.click({ timeout: 5000 }).catch(() => {});
  // A fresh project opens with the agent's session panel over the composer, and a one-time notice above it.
  if (await visible(page.getByRole("button", { name: UI.newSession }))) {
    await page.getByRole("button", { name: UI.closeSession, exact: true }).first().click({ timeout: 5000 }).catch(() => {});
    await sleep(page, 800);
  }
  const notice = page.getByRole("button", { name: UI.onboarding });
  if (await visible(notice)) await notice.click({ timeout: 5000 }).catch(() => {});
}

// The grid is virtualised and new tiles arrive at the top, so most steps begin by going back there.
async function scrollToTop(page) {
  await page.evaluate((sel) => document.querySelectorAll(sel).forEach((e) => (e.scrollTop = 0)), UI.scroller);
  await sleep(page, 400);
}

async function scrollDown(page) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    const before = el.scrollTop;
    el.scrollTop = before + el.clientHeight * 0.8;
    return el.scrollTop > before;
  }, UI.scroller);
}

// The balance is only shown inside the account panel. Sign out lives there too, so nothing else in it is touched.
// The signed-in address, from the account link Flow shows on every page: "Google Account: Name (address)".
async function accountEmail(page) {
  const label = await page.locator(UI.googleAccount).first().getAttribute("aria-label", { timeout: 3000 }).catch(() => null);
  return label?.match(/\(([^()\s]+@[^()\s]+)\)/)?.[1];
}

// Google's own page for switching, adding or signing out of accounts; the person chooses there, by hand.
export async function switchAccount() {
  const page = await getFlowPage();
  await page.goto(`https://accounts.google.com/SignOutOptions?continue=${encodeURIComponent(FLOW_URL)}`);
  await page.bringToFront().catch(() => {});
  return { opened: page.url() };
}

async function projectCards(page) {
  await page.locator(`${UI.openProject}, button:has-text("New project")`).first().waitFor({ state: "visible", timeout: 30_000 });
  await sleep(page, 1000);
  return page.evaluate(({ open, edit }) => [...document.querySelectorAll(open)].map((a) => {
    let card = a;
    while (card && !card.querySelector(`button[aria-label="${edit}"]`)) card = card.parentElement;
    const title = (card?.innerText ?? "").replace(/\b(edit|delete)\b/g, "").replace(/\s+/g, " ").trim();
    return { href: a.getAttribute("href"), title };
  }), { open: UI.openProject, edit: UI.editProjectTitle });
}

// Opens the project for a film on whichever account is signed in: the one remembered for this account, else the one
// with the film's title, else a new project given that title. Projects belong to one account, so each account
// gets its own project for the same film, filled from the files on this computer.
export async function openProject({ title, projects = {} }) {
  const page = await getFlowPage();
  const state = await flowState();
  if (!state.signedIn) throw new Error(state.hint);
  const known = projects[state.account];
  if (known && page.url().endsWith(known)) return { project: known, title, account: state.account, created: false };
  await page.goto(FLOW_URL);
  const cards = await projectCards(page);
  const target = cards.find((c) => c.href === known) ?? cards.find((c) => c.title === title);
  if (target) {
    await page.goto(new URL(target.href, FLOW_URL).href);
    await page.waitForURL(/\/project\//, { timeout: 30_000 });
    await sleep(page, 2500);
    return { project: target.href, title, account: state.account, created: false };
  }
  await page.getByRole("button", { name: UI.newProject }).first().click();
  await page.waitForURL(/\/project\//, { timeout: 30_000 });
  const href = new URL(page.url()).pathname;
  // The new project carries a date as its title; it is renamed from the project list, where the title is a field.
  await page.goto(FLOW_URL);
  await projectCards(page);
  const card = page.locator(`${UI.openProject}[href="${href}"]`).locator(`xpath=ancestor::*[.//button[@aria-label="${UI.editProjectTitle}"]][1]`);
  await card.getByRole("button", { name: UI.editProjectTitle }).click();
  await sleep(page, 500);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type(title, { delay: 8 });
  await page.keyboard.press("Enter");
  await sleep(page, 1500);
  await page.goto(new URL(href, FLOW_URL).href);
  await page.waitForURL(/\/project\//, { timeout: 30_000 });
  await sleep(page, 2500);
  return { project: href, title, account: state.account, created: true };
}

async function readCredits(page) {
  await dismissOverlays(page);
  await scrollToTop(page);
  await page.getByRole("button", { name: UI.account }).click({ timeout: 5000 });
  const link = page.getByRole("link", { name: UI.credits });
  try {
    await link.waitFor({ state: "visible", timeout: 5000 });
    const n = Number((await link.innerText()).replace(/[^\d]/g, ""));
    return Number.isNaN(n) ? undefined : n;
  } finally {
    await dismissOverlays(page);
    await sleep(page, 300);
  }
}

async function openGrid(page) {
  await dismissOverlays(page);
  const root = page.url().match(/^https:\/\/[^/]+(?:\/[^/]+)*?\/project\/[0-9a-f-]{36}/)?.[0];
  if (root && page.url() !== root) {
    await page.goto(root, { waitUntil: "domcontentloaded" });
    await sleep(page, 2500);
  }
  await page.getByRole("navigation", { name: UI.nav }).getByText("All media", { exact: true }).click().catch(() => {});
  await sleep(page, 800);
  await scrollToTop(page);
}

async function clearBackdrops(page) {
  const backdrops = page.locator(".cdk-overlay-backdrop");
  if (await backdrops.count().catch(() => 0)) {
    await page.keyboard.press("Escape").catch(() => {});
    await sleep(page, 300);
  }
}

export const LATEST_IMAGE_MODEL = "latest";
const LEGACY_IMAGE_MODEL = /^\s*(nano banana( 2)?|latest)?\s*$/i;

export function newestNanoBanana(names) {
  const version = (n) => /nano banana\s+(\d+(?:\.\d+)*)/i.exec(n)?.[1]?.split(".").map(Number);
  let best = -1;
  names.forEach((n, i) => {
    const v = version(n);
    if (!v || /\blite\b/i.test(n)) return;
    const b = best < 0 ? undefined : version(names[best]);
    const newer = !b || v.some((x, k) => x !== (b[k] ?? 0) && v.slice(0, k).every((y, j) => y === (b[j] ?? 0)) && x > (b[k] ?? 0));
    if (newer) best = i;
  });
  return best;
}

async function pickAgentImageModel(page) {
  const panel = page.locator("flow-agent-panel");
  const radios = panel.getByRole("radiogroup", { name: "Model" }).getByRole("radio");
  if (await radios.first().isVisible().catch(() => false)) {
    const names = (await radios.evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? e.textContent ?? ""))).map((t) => t.replace(/\s+/g, " ").trim());
    const index = newestNanoBanana(names);
    if (index >= 0 && !(await radios.nth(index).isChecked().catch(() => true))) {
      await radios.nth(index).click({ timeout: 4000 }).catch(() => {});
    }
    await sleep(page, 400);
    return;
  }
  const button = panel.getByRole("button", { name: "Image generation default model" });
  if (!(await button.isVisible().catch(() => false))) return;
  await button.click({ timeout: 5000 }).catch(() => {});
  const items = page.getByRole("menuitem");
  if (!(await items.first().isVisible().catch(() => false))) await items.first().waitFor({ state: "visible", timeout: 4000 }).catch(() => {});
  const names = (await items.allInnerTexts().catch(() => [])).map((t) => t.replace(/\s+/g, " ").trim());
  const index = newestNanoBanana(names);
  const shown = (await button.innerText().catch(() => "")).replace(/\s+/g, " ");
  if (index >= 0 && !shown.includes(names[index])) await items.nth(index).click({ timeout: 4000 }).catch(() => {});
  else await page.keyboard.press("Escape");
  await sleep(page, 400);
}

async function closeAgentSettings(page) {
  const back = page.locator("flow-agent-panel").getByRole("button", { name: "Back", exact: true });
  for (let i = 0; i < 3 && (await back.isVisible().catch(() => false)); i++) {
    await clearBackdrops(page);
    await back.click({ timeout: 5000 }).catch(() => {});
    await sleep(page, 800);
  }
}

async function setAgentMode(page, on) {
  const agent = page.getByRole("button", { name: UI.agentToggle });
  let why = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    await clearBackdrops(page);
    await closeAgentSettings(page);
    if (((await agent.getAttribute("aria-pressed").catch(() => null)) === "true") === on) return;
    await agent.click({ timeout: 8000 }).catch((err) => {
      const lines = err.message.split("\n").map((l) => l.trim());
      why = (lines.find((l) => /intercepts pointer events|not visible|not enabled|detached|not stable/.test(l)) ?? lines[0]).slice(0, 200);
    });
    await sleep(page, 1500);
  }
  if (((await agent.getAttribute("aria-pressed").catch(() => null)) === "true") !== on) {
    throw new Error(`Could not switch Agent mode ${on ? "on" : "off"}${why ? ` (${why})` : "; the click landed but the toggle did not change"}.`);
  }
}

async function setAgentSettings(page, confirm, imageAspect) {
  await clearBackdrops(page);
  await page.locator("flow-base-prompt-box").getByRole("button", { name: UI.agentSettings }).click();
  try {
    const panel = page.locator("flow-agent-panel");
    await page.getByRole("heading", { name: "Agent settings" }).waitFor({ state: "visible", timeout: 8000 });
    await panel.getByRole("radio", { name: new RegExp(`^${confirm}`) }).click();
    if (imageAspect) {
      const defaults = panel.getByRole("button", { name: /^Image defaults/ });
      if (await defaults.isVisible().catch(() => false)) {
        await defaults.click();
        await page.getByRole("heading", { name: "Image defaults" }).waitFor({ state: "visible", timeout: 8000 });
      }
      await panel.getByRole("radio", { name: imageAspect, exact: true }).first().click();
      await panel.getByRole("radio", { name: "x1", exact: true }).first().click();
      await pickAgentImageModel(page);
    }
    await sleep(page, 300);
    const save = page.getByRole("button", { name: "Save", exact: true });
    if (await save.isVisible().catch(() => false)) await save.click();
    await closeAgentSettings(page);
  } catch (err) {
    await closeAgentSettings(page).catch(() => {});
    throw err;
  }
}

async function closeAgentSession(page) {
  const panel = page.getByRole("button", { name: "Start new session" });
  if (await panel.isVisible().catch(() => false)) {
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await sleep(page, 1000);
  }
  const clear = page.getByRole("button", { name: "Clear prompt" });
  if (await clear.isVisible().catch(() => false)) await clear.click();
  else {
    await page.locator(".ProseMirror").first().click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Delete");
  }
  await sleep(page, 400);
}

async function emptyComposer(page) {
  const agent = page.getByRole("button", { name: UI.agentToggle });
  if ((await agent.getAttribute("aria-pressed").catch(() => null)) === "true") await agent.click().catch(() => {});
  const clear = page.getByRole("button", { name: UI.clearPrompt });
  if (await visible(clear)) await clear.click().catch(() => {});
}

// ---------------------------------------------------------------- the grid

// One record per tile currently mounted. A tile's handle is its media id; tiles without one (videos at rest) fall
// back to their title, which is stable, unlike their signed thumbnail URL.
async function readTiles(page) {
  return page.evaluate((ui) => {
    return [...document.querySelectorAll(ui.tile)].map((tile) => {
      const media = tile.querySelector("img[data-media-id], video[data-media-id], img[src], video[src]");
      const label = tile.getAttribute("aria-label") ?? "";
      const id = (media && (media.getAttribute("data-media-id") || media.getAttribute("src")?.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0])) || (label ? `title:${label}` : null);
      return {
        id,
        label,
        kind: tile.querySelector(ui.sceneTile) ? "scene" : tile.querySelector(ui.videoTile) ? "video" : tile.querySelector(ui.imageTile) ? "image" : "other",
        progress: tile.innerText.match(/\d+%/)?.[0] ?? null,
        failed: Boolean(tile.querySelector(ui.errorTile)),
      };
    });
  }, UI);
}

const tileByLabel = (page, label, extra = "") => page.locator(`${UI.tile}[aria-label="${quoted(label)}"]${extra}`).first();
const tileById = (page, id) =>
  id.startsWith("title:") ? tileByLabel(page, id.slice(6)) : page.locator(`${UI.tile}:has([data-media-id="${id}"]), ${UI.tile}:has([src*="${id}"])`).first();

// Flow only reveals a tile's toolbar after a genuine pointer move over it.
async function hover(page, target) {
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  else await target.hover();
  await sleep(page, 900);
}

async function openTileMenu(page, tile) {
  await hover(page, tile);
  const more = tile.getByRole("button", { name: UI.more });
  if (await visible(more, 3000)) await more.click();
  else await tile.click({ button: "right" });
}

// Walks the whole grid from the top, collecting every titled tile. `until` stops the walk early and leaves the grid
// scrolled where the wanted tile is still mounted.
async function scanGrid(page, until) {
  await dismissOverlays(page);
  await page.getByRole("navigation", { name: UI.nav }).getByText("All media", { exact: true }).click().catch(() => {});
  await sleep(page, 600);
  await scrollToTop(page);
  const seen = new Map();
  for (let step = 0; step < 200; step++) {
    for (const t of await readTiles(page)) {
      if (!t.label) continue;
      const id = t.id?.startsWith("title:") ? undefined : t.id;
      const known = seen.get(t.label);
      if (!known) seen.set(t.label, { name: t.label, kind: t.kind === "other" ? "image" : t.kind, id, duplicates: 1 });
      else if (id && known.id && known.id !== id) known.duplicates++;
      else if (id && !known.id) known.id = id;
    }
    if (until?.([...seen.values()])) break;
    if (!(await scrollDown(page))) break;
    await sleep(page, 700);
  }
  return [...seen.values()];
}

const assetTile = (page, asset) => tileByLabel(page, asset.name);

// ---------------------------------------------------------------- settings and inputs

async function openSettings(page) {
  const probe = page.getByRole("radio", { name: "Image", exact: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await visible(probe)) return;
    await page.getByRole("button", { name: UI.settings }).click();
    await visible(probe, 3000);
  }
  if (!(await visible(probe))) throw new Error("Could not open Flow's generation settings. Is the project's main view showing in the Flow window?");
}

async function pick(page, name) {
  const radio = page.getByRole("radio", { name, exact: typeof name === "string" }).first();
  if (!(await visible(radio))) throw new Error(`Flow offers no "${name}" option for the current mode or model.`);
  if (!(await radio.isChecked())) {
    await radio.click();
    await sleep(page, 500);
  }
}

// "Omni Flash" names "Omni 1.2 Flash": every word must appear. Flow lists the newest version first and marks models it
// is retiring with "Leaving <date>", so the first match that is not leaving wins.
function modelMatches(name, model) {
  const have = name.toLowerCase();
  return model.toLowerCase().split(/\s+/).filter(Boolean).every((word) => have.includes(word));
}

async function pickModel(page, model) {
  const button = page.getByRole("button", { name: UI.modelPicker });
  const latest = model === LATEST_IMAGE_MODEL;
  if (!latest && modelMatches(oneLine(await button.innerText()), model)) return;
  await button.click();
  const items = page.getByRole("menuitem");
  await items.first().waitFor({ state: "visible", timeout: 5000 });
  const names = (await items.allInnerTexts()).map((n) => oneLine(n).replace(/^volume_up\s*/, ""));
  const index = latest
    ? newestNanoBanana(names)
    : names.findIndex((n) => modelMatches(n, model) && !/leaving/i.test(n));
  const finalIndex = index >= 0 ? index : names.findIndex((n) => modelMatches(n, model));
  const shown = oneLine(await button.innerText());
  if (finalIndex < 0 || (latest && shown.includes(names[finalIndex]))) {
    await page.keyboard.press("Escape");
    await clearBackdrops(page);
    if (finalIndex < 0 && !latest) throw new Error(`Model "${model}" not found. Available here: ${names.join(", ")}`);
    return;
  }
  await items.nth(finalIndex).click();
  await sleep(page, 700);
}

// Omni 1.1 Flash offers 4s/6s/8s/10s radios. Omni 1.2 Flash has a "Length" slider instead: an
// <input type=range> that reads "Length 3 Sec" .. "Length 15 Sec" in the popover.
async function pickDuration(page, seconds) {
  const slider = page.getByRole("slider", { name: "Length" });
  if (!(await visible(slider, 1500))) return pick(page, `${seconds}s`);
  const pane = page.locator(".cdk-overlay-pane:has(.credit-cost-label)").last();
  const read = async () => Number((await pane.innerText().catch(() => "")).match(/Length\s+(\d+)\s*Sec/i)?.[1] ?? 0);
  let current = await read();
  if (current === seconds) return;
  await slider.focus().catch(() => {});
  await page.keyboard.press("Home");
  await sleep(page, 150);
  current = await read();
  if (current !== seconds) {
    const target = Math.max(3, Math.min(15, seconds));
    for (let i = 0; i < 20 && current !== target; i++) {
      await page.keyboard.press(current < target ? "ArrowRight" : "ArrowLeft");
      await sleep(page, 120);
      current = await read();
    }
  }
}

// One Escape does not always shut the settings popover. Check it is gone, and try again.
async function closeSettings(page) {
  const popover = page.locator(".cdk-overlay-pane:has(.credit-cost-label)");
  for (let i = 0; i < 3; i++) {
    if (!(await popover.count())) return;
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press("Escape");
    await sleep(page, 400);
  }
  if (await popover.count()) await page.getByRole("button", { name: UI.settings }).click({ timeout: 5000 }).catch(() => undefined);
}

// Applies the scene's settings and returns the price Flow itself quotes for them.
async function applySettings(page, s, job) {
  const frames = Boolean(s.first_frame || s.last_frame);
  await openSettings(page);
  await pick(page, s.type === "image" ? "Image" : "Video");
  if (s.type === "video") await pick(page, frames ? "Frames" : "Ingredients");
  if (s.aspect_ratio) await pick(page, s.aspect_ratio);
  const model = s.type === "image" && LEGACY_IMAGE_MODEL.test(s.model ?? "") ? LATEST_IMAGE_MODEL : s.model;
  if (model) await pickModel(page, model);
  if (s.type === "video" && s.resolution) await pick(page, new RegExp(`^${s.resolution}`));
  // Some models offer no length choice (Omni Flash at 360p is fixed at 8 s), so a duration is a wish, not a demand.
  if (s.type === "video" && s.duration) {
    try {
      await pickDuration(page, s.duration);
    } catch {
      addNote(job, `${s.duration}s is not offered for this model/resolution; Flow's default length was used`);
    }
  }
  await pick(page, `x${s.variants ?? 1}`);
  await sleep(page, 600);
  const text = await page.getByRole("link", { name: UI.quote }).first().innerText();
  const cost = Number(text.match(/\d+/)?.[0] ?? NaN);
  await closeSettings(page);
  if (Number.isNaN(cost)) throw new Error(`Could not read Flow's credit quote ("${oneLine(text)}"). Nothing was generated.`);
  return cost;
}

// Puts a local file into the project under a unique name and waits until Flow has finished processing it.
// "asset:<title>" names something already in the project (image, clip, character) and skips the upload.
async function provide(page, job, file, role) {
  if (file.startsWith(ASSET)) return file.slice(ASSET.length).trim();
  if (!existsSync(file)) throw new Error(`File not found: ${file}`);
  const name = `${OWN_UPLOAD}${job.id}-${role}${extname(file).toLowerCase()}`;
  const staged = join(mkdtempSync(join(tmpdir(), "flow-studio-")), name);
  copyFileSync(file, staged);
  await scrollToTop(page);
  await page.getByRole("button", { name: UI.addMedia }).click();
  const chooser = page.waitForEvent("filechooser", { timeout: 10_000 });
  await page.getByRole("menuitem", { name: UI.upload, exact: true }).click();
  await (await chooser).setFiles(staged);
  await tileByLabel(page, name, ":has([data-media-id])")
    .waitFor({ state: "attached", timeout: 90_000 })
    .catch(() => {
      throw new Error(`Flow did not finish processing the upload of ${basename(file)} within 90 s.`);
    });
  await sleep(page, 1000);
  return name;
}

const optionNamed = (list, name) => list.getByRole("option", { name: new RegExp(`^${escapeRe(name)}`, "i") }).first();

// Chooses an asset in Flow's media picker. Frame pickers attach on click; the ingredients picker previews first
// and needs "Add to prompt". Characters, voices and uploads sit behind their own tabs.
async function attach(page, opener, assetName) {
  const list = page.getByRole("listbox", { name: UI.assetList });
  const all = page.getByRole("tab", { name: "All", exact: true });
  let opened = false;
  for (let attempt = 0; attempt < 3 && !opened; attempt++) {
    if (attempt) {
      await page.keyboard.press("Escape");
      await sleep(page, 800);
    }
    await opener.click();
    opened = await Promise.race([visible(list, 5000), visible(all, 5000)]);
  }
  if (!opened) throw new Error(`Flow's media picker did not open while attaching "${assetName}". Nothing was generated.`);
  if ((await visible(all)) && (await all.getAttribute("aria-selected")) !== "true") {
    await all.click();
    await sleep(page, 1000);
  }
  await list.waitFor({ state: "visible", timeout: 10_000 });
  let option = optionNamed(list, assetName);
  if (!(await visible(option))) {
    for (const name of ["Characters", "Uploads", "Avatars", "Voices"]) {
      const tab = page.getByRole("tab", { name, exact: true });
      if (!(await visible(tab))) continue;
      await tab.click();
      await sleep(page, 1200);
      option = optionNamed(list, assetName);
      if (await visible(option)) break;
    }
  }
  if (!(await visible(option, 10_000))) {
    await page.keyboard.press("Escape");
    throw new Error(`Nothing called "${assetName}" in the Flow project. Nothing was generated.`);
  }
  await option.click();
  const add = page.getByRole("button", { name: UI.addToPrompt, exact: true });
  if (await visible(add, 1500)) await add.click().catch(() => {});
  await list.waitFor({ state: "hidden", timeout: 10_000 });
  await sleep(page, 500);
}

// Enter submits in Flow, so a prompt always goes in as one line.
async function typePrompt(page, prompt, { box = page.locator(UI.promptBox).first(), clearKey = "Delete" } = {}) {
  await box.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press(clearKey);
  await page.keyboard.type(oneLine(prompt), { delay: 8 });
  await sleep(page, 500);
}

async function pressStart(page, refusal) {
  const start = page.getByRole("button", { name: UI.start });
  if (!(await start.isEnabled())) throw new Error(refusal);
  return start;
}

// ---------------------------------------------------------------- waiting for results

const isResult = (tile, before, kind) => tile.id && !before.has(tile.id) && !tile.label.startsWith(OWN_UPLOAD) && !tile.progress && !tile.failed && (!kind || tile.kind === kind);

// A failed generation leaves an error tile with Flow's own free Retry. Only error tiles above the first tile that
// existed before this job count; older failures further down are not ours.
function newFailures(tiles, before) {
  let count = 0;
  for (const tile of tiles) {
    if (tile.id && before.has(tile.id)) break;
    if (tile.failed) count++;
  }
  return count;
}

async function retryFailedTile(page) {
  const tile = page.locator(`${UI.tile}:has(${UI.errorTile})`).first();
  await hover(page, tile);
  const retry = tile.getByRole("button", { name: "Retry" });
  if (!(await visible(retry, 2000))) return false;
  await retry.click({ timeout: 10_000 });
  await sleep(page, 1500);
  await scrollToTop(page);
  return true;
}

async function waitForResults(page, before, count, timeout, job, kind) {
  const deadline = Date.now() + timeout;
  let retries = job?.params?.retries ?? 1;
  while (Date.now() < deadline) {
    await sleep(page, 2000);
    const tiles = await readTiles(page);
    const done = [...new Set(tiles.filter((t) => isResult(t, before, kind)).map((t) => t.id))];
    if (done.length >= count) return done.slice(0, count);
    const rendering = tiles.slice(0, 8).map((t) => t.progress).filter(Boolean);
    if (job) job.progress = rendering.join(", ") || "waiting for Flow";
    if (rendering.length || !newFailures(tiles, before)) continue;
    if (retries > 0) {
      retries--;
      if (job) job.progress = "Flow failed the render, retrying inside Flow";
      if (await retryFailedTile(page)) continue;
    }
    if (done.length) return done;
    throw new Error("Flow failed this generation and says nothing was charged. Try again later or reword the prompt.");
  }
  throw new Error(`Timed out after ${Math.round(timeout / 1000)} s waiting for Flow. If Flow finished later, the result is in the project: download it from the Library instead of generating again.`);
}

// ---------------------------------------------------------------- downloads

const SYSTEM_DOWNLOADS = join(homedir(), "Downloads");
const DOWNLOAD_DIRS = [DOWNLOAD_DIR, SYSTEM_DOWNLOADS];

// The browser is told to save into a folder this tool owns. Another DevTools client can reset that browser-wide, so it
// is set again before every download, and the system Downloads folder is watched as well. The session stays open for
// the whole download so its events name the exact file this click produced (saved under the download's guid).
async function claimDownloads(page) {
  mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  const started = [];
  const finished = new Map();
  cdp.on("Browser.downloadWillBegin", (e) => started.push(e.guid));
  cdp.on("Browser.downloadProgress", (e) => {
    if (e.state === "completed" || e.state === "canceled") finished.set(e.guid, e.state);
  });
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: DOWNLOAD_DIR, eventsEnabled: true }).catch(() => {});
  return { started, finished, close: () => cdp.detach().catch(() => {}) };
}

// Waits for the first download that began after `mark`, by guid, so a late file from an earlier attempt can never be
// taken for this one. Returns undefined if the browser sent no download events, and the caller falls back to scanning.
async function awaitTrackedDownload(page, track, mark, timeout) {
  const deadline = Date.now() + timeout;
  const eventGrace = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const guid = track.started[mark];
    if (!guid && Date.now() > eventGrace) return undefined;
    const state = guid && track.finished.get(guid);
    if (state === "canceled") throw new Error("The browser cancelled Flow's download.");
    if (state === "completed") {
      const file = join(DOWNLOAD_DIR, guid);
      if (existsSync(file) && statSync(file).size > 0) return file;
    }
    await sleep(page, 500);
  }
  throw new Error("Flow started a download but it did not finish in time.");
}

function downloadsNow() {
  const seen = new Set();
  for (const dir of DOWNLOAD_DIRS) if (existsSync(dir)) for (const f of readdirSync(dir)) seen.add(join(dir, f));
  return seen;
}

async function awaitDownload(page, before, timeout) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    await sleep(page, 1000);
    for (const path of downloadsNow()) {
      const name = basename(path);
      if (before.has(path) || name.startsWith(".") || /\.(crdownload|part|tmp)$/i.test(name)) continue;
      const size = statSync(path).size;
      if (last?.path === path && last.size === size && size > 0) return path;
      last = { path, size };
    }
  }
  throw new Error("Flow started a download but no file arrived, either in this tool's folder or in ~/Downloads.");
}

// Downloads arrive under a bare id with no extension, so the type is read from the first bytes.
function sniff(file) {
  const head = Buffer.alloc(12);
  const fd = openSync(file, "r");
  try {
    readSync(fd, head, 0, 12, 0);
  } finally {
    closeSync(fd);
  }
  const ascii = (from, to) => head.subarray(from, to).toString("latin1");
  if (head[0] === 0xff && head[1] === 0xd8) return ".jpg";
  if (ascii(1, 4) === "PNG") return ".png";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return ".webp";
  if (ascii(4, 8) === "ftyp") return ".mp4";
  if (ascii(0, 4) === "GIF8") return ".gif";
  if (ascii(0, 2) === "PK") return ".zip";
  return ".bin";
}

// unzip on macOS and most Linux; the tar that ships with Windows 10+ and macOS reads zip; Python is the last resort.
const UNZIPPERS = [
  ["unzip", (zip, dest) => ["-o", "-q", zip, "-d", dest]],
  ["tar", (zip, dest) => ["-xf", zip, "-C", dest]],
  ["python3", (zip, dest) => ["-m", "zipfile", "-e", zip, dest]],
  ["python", (zip, dest) => ["-m", "zipfile", "-e", zip, dest]],
];

function unzip(zip, dest) {
  const unpacked = UNZIPPERS.some(([bin, args]) => {
    try {
      execFileSync(bin, args(zip, dest), { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
  if (!unpacked) throw new Error("Flow sent several takes as a zip and nothing on this computer could unpack it. Install unzip.");
  const files = [];
  const walk = (dir) => {
    for (const f of readdirSync(dir)) {
      if (f.startsWith(".") || f === "__MACOSX") continue;
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(dest);
  return files.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

// A rename cannot cross disks (an output folder on a NAS, /tmp, a second drive), so that case copies and deletes.
function move(from, to) {
  try {
    renameSync(from, to);
  } catch (err) {
    if (err.code !== "EXDEV") throw err;
    copyFileSync(from, to);
    unlinkSync(from);
  }
}

// Moves a finished download to <stem>.<ext>. A tile holding several takes downloads as a ZIP; its takes become
// <stem>, <stem>-v2, ...
function keep(file, stem) {
  const ext = sniff(file);
  if (ext !== ".zip") {
    const target = `${stem}${ext}`;
    move(file, target);
    return [target];
  }
  const takes = unzip(file, mkdtempSync(join(tmpdir(), "flow-studio-takes-")));
  if (!takes.length) throw new Error("Flow sent a ZIP with nothing usable inside.");
  return takes.map((take, i) => {
    const target = `${stem}${i ? `-v${i + 1}` : ""}${sniff(take)}`;
    copyFileSync(take, target);
    return target;
  });
}

// `find` is called again on every attempt: the virtual grid can unmount and remount a tile between steps.
async function downloadTile(page, find, stem, quality = "original") {
  const track = await claimDownloads(page);
  mkdirSync(join(stem, ".."), { recursive: true });
  let lastError;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const tile = await find();
        const before = downloadsNow();
        const mark = track.started.length;
        await openTileMenu(page, tile);
        const download = page.getByRole("menuitem", { name: "Download", exact: true });
        if (!(await visible(download, 8000))) {
          const offered = await page.locator('[role="menuitem"]').evaluateAll((items) => items.map((m) => (m.textContent ?? "").replace(/\s+/g, " ").trim()));
          if (offered.length && offered.every((o) => /delete/i.test(o)))
            throw new Error("Flow marked this generation as Failed (often its safety filter, e.g. a false positive on children's content), so there is nothing to download. Flow refunds failed generations. Reword the prompt (for example \"the animated character\" instead of \"the boy\") and generate again.");
          throw new Error(offered.length ? `Flow's tile menu has no Download item. It offered: ${offered.join(" | ")}` : "Flow's tile menu did not open.");
        }
        await download.click({ timeout: 10_000 });
        // A size submenu follows: the original, or the best upscale the plan allows.
        const original = page.getByRole("menuitem", { name: /original/i }).first();
        if (await visible(original, 3000)) {
          const upscaled = page.locator('[role="menuitem"]:not([aria-disabled="true"]):not([disabled])').filter({ hasText: /upscaled/i }).first();
          await (quality === "upscaled" && (await visible(upscaled)) ? upscaled : original).click();
        }
        const limit = quality === "upscaled" ? 600_000 : 180_000;
        const file = (await awaitTrackedDownload(page, track, mark, limit)) ?? (await awaitDownload(page, before, limit));
        const saved = keep(file, stem);
        await page.keyboard.press("Escape");
        await scrollToTop(page);
        return saved;
      } catch (err) {
        lastError = err;
        await page.keyboard.press("Escape").catch(() => {});
        if (/marked this generation as Failed/.test(err.message)) break; // retrying cannot help
        await sleep(page, 2000);
      }
    }
    throw lastError;
  } finally {
    await track.close();
  }
}

async function downloadResult(page, id, stem, quality) {
  await scrollToTop(page);
  await sleep(page, 2500);
  const first = tileById(page, id);
  await first.waitFor({ state: "visible", timeout: 30_000 });
  const title = await first.getAttribute("aria-label").catch(() => null);
  const find = async () => {
    const byId = tileById(page, id);
    if (await byId.count()) return byId;
    const byTitle = title ? tileByLabel(page, title, ":has([src])") : null;
    if (byTitle && (await byTitle.count())) return byTitle;
    throw new Error(`The finished tile${title ? ` ("${title}")` : ""} is no longer in view. It is still in the Flow project: download it from the Library, free.`);
  };
  return downloadTile(page, find, stem, quality);
}

// A finished video at rest has no media id, so it is known by its title. Flow first titles it with the prompt and,
// some seconds later, retitles it with a short caption ("Man speaking at desk"), so an id keyed on the prompt then
// points at nothing. While a result still carries the prompt as its title, wait for that retitle and follow it to the
// newest fresh tile of the same kind (the uploaded start/end frames also appear as fresh tiles, so kinds must match).
async function settleIds(page, ids, before, prompt, kind) {
  const head = prompt.slice(0, 40);
  const pending = (id) => id.startsWith("title:") && id.slice(6).startsWith(head);
  let out = [...ids];
  for (let waited = 0; waited < 90_000 && out.some(pending); waited += 3000) {
    await scrollToTop(page);
    await sleep(page, 3000);
    const tiles = await readTiles(page);
    const present = new Set(tiles.map((t) => t.id));
    const fresh = tiles
      .filter((t) => t.id && !before.has(t.id) && !out.includes(t.id) && !t.failed && t.kind === kind && !pending(t.id))
      .map((t) => t.id);
    out = out.map((id) => (pending(id) && !present.has(id) && fresh.length ? fresh.shift() : id));
  }
  return out;
}

// Flow titles results itself and reuses titles; giving each result this tool's own name makes it findable later.
async function renameTile(page, tile, title) {
  try {
    await openTileMenu(page, tile);
    const rename = page.getByRole("menuitem", { name: "Rename", exact: true });
    if (!(await visible(rename, 4000))) {
      await page.keyboard.press("Escape");
      return false;
    }
    await rename.click();
    await sleep(page, 1200);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(title, { delay: 8 });
    await page.keyboard.press("Enter");
    await sleep(page, 1500);
    return true;
  } catch {
    await page.keyboard.press("Escape").catch(() => {});
    return false;
  }
}

// ---------------------------------------------------------------- generate

// Runs one scene: settings, price check, inputs, prompt, generate, wait, download. Returns the saved files.
export async function generate(job) {
  const page = await requireProject();
  const s = job.params;
  await openGrid(page);
  await emptyComposer(page);

  job.progress = "reading Flow's price";
  job.credits = await applySettings(page, s, job);
  if (job.credits > s.max_credits) {
    throw new Error(`Flow quotes ${job.credits} credits for this scene, above the limit of ${s.max_credits}. Nothing was generated. Raise max_credits, or choose a cheaper model, length or take count.`);
  }

  // Flow's composer takes frames or ingredients, never both. Frames already pin the look, so they win.
  const frames = s.type === "video" && Boolean(s.first_frame || s.last_frame);
  let references = s.reference_images ?? [];
  if (frames && references.length) {
    addNote(job, `${references.length} reference(s) skipped: Flow accepts start/end frames or references, not both`);
    references = [];
  }
  job.progress = "attaching inputs";
  if (s.first_frame) await attach(page, page.getByRole("button", { name: UI.startFrame, exact: true }), await provide(page, job, s.first_frame, "start"));
  if (s.last_frame) await attach(page, page.getByRole("button", { name: UI.endFrame, exact: true }), await provide(page, job, s.last_frame, "end"));
  for (const [i, ref] of references.entries()) {
    await attach(page, page.getByRole("button", { name: UI.ingredients }), await provide(page, job, ref, `ref${i + 1}`));
  }
  if (references.length) {
    const attached = await page.getByRole("button", { name: UI.ingredientChip }).count();
    if (attached < references.length) throw new Error(`Only ${attached} of ${references.length} references attached in Flow. Nothing was generated.`);
  }

  await typePrompt(page, s.prompt);
  const start = await pressStart(page, "Flow's generate button is disabled: it did not accept the prompt or its inputs. Nothing was generated.");
  await scrollToTop(page);
  const before = new Set((await readTiles(page)).map((t) => t.id).filter(Boolean));
  await start.click();
  job.progress = "generating";

  const raw = await waitForResults(page, before, s.variants ?? 1, s.type === "image" ? IMAGE_TIMEOUT : VIDEO_TIMEOUT, job, s.type);
  const ids = await settleIds(page, raw, before, s.prompt, s.type === "image" ? "image" : "video");
  mkdirSync(s.output_dir, { recursive: true });
  const files = [];
  for (const [i, id] of ids.entries()) {
    const label = ids.length > 1 ? `${s.file_stem}-v${i + 1}` : s.file_stem;
    const flowTitle = `${basename(s.output_dir)}-${label}`;
    job.progress = "downloading";
    if (await renameTile(page, tileById(page, id), flowTitle)) (job.flow_titles ??= []).push(flowTitle);
    await sleep(page, 800);
    try {
      files.push(...(await downloadResult(page, id, join(s.output_dir, label), s.download_quality)));
    } catch (err) {
      // A just-retitled video can offer only Delete in its menu for a while. The clip is paid for and safe in
      // Flow, so wait, then fetch it by its current title the way flow_download does.
      if (!id.startsWith("title:")) throw err;
      addNote(job, `first download attempt failed (${String(err.message ?? err).slice(0, 80)}); retrying by title`);
      await sleep(page, 20_000);
      files.push(...(await downloadAsset(id.slice(6), join(s.output_dir, label), s.download_quality)));
    }
    await sleep(page, 1500);
  }
  job.progress = undefined;
  return files;
}

// ---------------------------------------------------------------- library

export async function listAssets() {
  const page = await requireProject();
  const assets = await scanGrid(page);
  await scrollToTop(page);
  return assets.filter((a) => !a.name.startsWith(OWN_UPLOAD));
}

// A scene's tile menu would download a ZIP of loose clips; from inside the scene view it exports as one film.
// Nothing may be pressed while Flow exports.
async function downloadScene(page, scene, stem) {
  await (await claimDownloads(page)).close(); // sets the download folder; this path still scans for the file
  const tile = assetTile(page, scene);
  await hover(page, tile);
  await tile.click();
  await page.waitForURL(/\/scene\//, { timeout: 30_000 });
  await sleep(page, 3000);
  const before = downloadsNow();
  await page.getByRole("button", { name: "Download scene", exact: true }).click();
  const saved = keep(await awaitDownload(page, before, 600_000), stem);
  await page.getByRole("button", { name: UI.back }).click().catch(() => {});
  await sleep(page, 2000);
  await openGrid(page).catch(() => {});
  return saved;
}

// Downloads something already in the project, matched by the start of its title. Free, including the upscale.
export async function downloadAsset(name, stem, quality = "original") {
  const page = await requireProject();
  const wanted = (a) => a.name.toLowerCase().startsWith(name.toLowerCase());
  const found = (await scanGrid(page, (assets) => assets.some(wanted))).find(wanted);
  if (!found) throw new Error(`Nothing in the Flow project has a title starting with "${name}".`);
  mkdirSync(join(stem, ".."), { recursive: true });
  if (found.kind === "scene") return downloadScene(page, found, stem);
  return downloadTile(page, async () => assetTile(page, found), stem, quality);
}

// Moves one item to Flow's Trash, where Flow keeps it restorable. Flow asks for no confirmation, so callers must.
// The title has to match exactly and be unique: trashing the wrong item is the worst outcome here.
export async function trashAsset(name) {
  const page = await requireProject();
  await openGrid(page);
  const same = (await scanGrid(page)).filter((a) => a.name === name);
  if (!same.length) throw new Error(`Nothing in the open Flow project is titled exactly "${name}".`);
  if (same.length > 1 || same[0].duplicates > 1) throw new Error(`More than one item is titled "${name}", so it is not clear which to trash. Rename one in Flow first.`);
  await scanGrid(page, (seen) => seen.some((a) => a.name === name));
  const tile = assetTile(page, same[0]);
  await openTileMenu(page, tile);
  await page.getByRole("menuitem", { name: "Move to trash", exact: true }).click();
  await sleep(page, 2000);
  if (await tile.count()) throw new Error(`"${name}" is still in the project: Flow did not move it to Trash.`);
  await scrollToTop(page);
  return { trashed: name, restore: "Open Trash in Flow to restore it." };
}

// ---------------------------------------------------------------- cast

const readCast = () => {
  try {
    return JSON.parse(readFileSync(CAST_FILE, "utf8"));
  } catch {
    return {};
  }
};
// A character's written description, kept so scenes can restate it: Flow has no memory between scenes.
export const characterLook = (name) => readCast()[name.toLowerCase()];
export function rememberLook(name, look) {
  mkdirSync(HOME, { recursive: true });
  writeFileSync(CAST_FILE, JSON.stringify({ ...readCast(), [name.toLowerCase()]: look.trim() }, null, 2));
}

const CAST_DIR = join(OUT, "_cast");
const openCharacters = async (page) => {
  await dismissOverlays(page);
  await page.getByRole("navigation", { name: UI.nav }).getByText("Characters", { exact: true }).click();
  await sleep(page, 2500);
};
const doneEditing = (page) => page.getByRole("button", { name: /^Done( editing)?$/ }).first();

// A run that stopped half-way can leave Flow inside a character's editor, where the project navigation is hidden.
async function leaveCharacterEditor(page) {
  if (/\/character(\/|$)/.test(new URL(page.url()).pathname)) {
    await doneEditing(page).click({ timeout: 5000 }).catch(() => {});
    await page.waitForURL((u) => !/\/character/.test(u.pathname), { timeout: 10_000 }).catch(() => {});
  }
  await openGrid(page).catch(() => {});
}

export async function listCharacters() {
  const page = await requireProject();
  await leaveCharacterEditor(page);
  await openCharacters(page);
  const names = await page.evaluate((sel) => [...document.querySelectorAll(sel)].map((t) => t.innerText.replace(/\s+/g, " ").trim()), UI.characterTile);
  await openGrid(page).catch(() => {});
  // Icon ligatures render as words inside the tile text.
  const clean = names.map((n) => n.replace(/\b(accessibility_new|person|movie|image|videocam|mic)\b/g, "").replace(/\s+/g, " ").trim());
  return [...new Set(clean)].filter((n) => n && n !== "Me").map((name) => ({ name, look: characterLook(name) }));
}

async function savePortrait(page, name) {
  await (await claimDownloads(page)).close(); // sets the download folder; this path still scans for the file
  mkdirSync(CAST_DIR, { recursive: true });
  const picture = page.getByRole("img", { name: UI.portrait }).first();
  const button = page.getByRole("button", { name: "Download image", exact: true });
  const before = downloadsNow();
  let pressed = false;
  for (let attempt = 0; attempt < 3 && !pressed; attempt++) {
    await hover(page, picture);
    pressed = await button.click({ timeout: 4000 }).then(() => true, () => false);
  }
  if (!pressed) throw new Error("Flow never showed the portrait's download button");
  return keep(await awaitDownload(page, before, 90_000), join(CAST_DIR, safeName(name)))[0];
}

// Creates a reusable character. From a description, Flow first draws the portrait as a free still; the character is
// then built from that picture. Afterwards any scene can reference it as "asset:<name>".
export async function createCharacter(job) {
  const c = job.params;
  let page = await requireProject();
  let image = c.image;
  let portrait;
  if (!image) {
    job.progress = "drawing the portrait";
    const drawn = await generate({
      id: job.id,
      params: { prompt: c.describe, type: "image", max_credits: 0, aspect_ratio: c.aspect_ratio ?? "3:4", output_dir: CAST_DIR, file_stem: safeName(c.name) },
    });
    image = portrait = drawn[0];
    page = await getFlowPage();
  }
  const projectUrl = page.url();
  job.progress = "building the character";
  await scrollToTop(page);
  await openCharacters(page);
  // With no characters yet, Flow goes straight to the creation page.
  const create = page.getByRole("button", { name: "New character" });
  if (await visible(create)) await create.click();
  await page.waitForURL(/\/character$/, { timeout: 15_000 });

  if (image.startsWith(ASSET)) {
    const title = image.slice(ASSET.length).trim();
    await page.getByRole("button", { name: "Add from project", exact: true }).click();
    const list = page.getByRole("listbox", { name: UI.assetList });
    await list.waitFor({ state: "visible", timeout: 10_000 });
    let option = optionNamed(list, title);
    if (!(await visible(option))) {
      await page.getByRole("tab", { name: "Uploads" }).click();
      await sleep(page, 1000);
      option = optionNamed(list, title);
    }
    if (!(await visible(option))) {
      await page.keyboard.press("Escape");
      throw new Error(`No image titled "${title}" in the Flow project.`);
    }
    await option.click();
    // Flow now builds the character as soon as the picture is chosen; the confirm button only appears on older pages.
    await page.getByRole("button", { name: "Add media", exact: true }).click({ timeout: 4000 }).catch(() => {});
  } else {
    if (!existsSync(image)) throw new Error(`File not found: ${image}`);
    const chooser = page.waitForEvent("filechooser", { timeout: 10_000 });
    await page.getByRole("button", { name: UI.upload, exact: true }).click();
    await (await chooser).setFiles(image);
  }
  await page.waitForURL(/\/character\/[0-9a-f-]{36}/, { timeout: 90_000 });

  const nameBox = page.getByRole("textbox", { name: "Character name" });
  await nameBox.waitFor({ state: "visible", timeout: 15_000 });
  await nameBox.fill(c.name);
  await nameBox.press("Enter");
  if (c.personality) await page.getByRole("textbox", { name: "Character personality" }).fill(c.personality);

  if (c.voice) {
    await page.getByRole("button", { name: "Select a voice" }).click();
    const voices = page.getByRole("listbox", { name: UI.assetList });
    await voices.waitFor({ state: "visible", timeout: 10_000 });
    const option = optionNamed(voices, c.voice);
    if (await visible(option)) {
      await option.click();
      await page.getByRole("button", { name: "Add to character", exact: true }).click();
      await sleep(page, 1000);
    } else {
      await page.getByRole("dialog").getByRole("button", { name: "Close" }).click().catch(() => page.keyboard.press("Escape"));
      addNote(job, `Flow has no stock voice called "${c.voice}", so the character was made without a voice`);
    }
  }

  await doneEditing(page).click();
  await page.waitForURL((u) => !/\/character/.test(u.pathname), { timeout: 15_000 }).catch(() => page.goto(projectUrl));
  await sleep(page, 1000);
  await emptyComposer(page);
  await openGrid(page).catch(() => {});
  if (c.describe) rememberLook(c.name, c.describe);
  job.progress = undefined;
  return portrait ? [portrait] : [];
}

// Redraws an existing character in place (free). Name, personality and voice are kept, so later scenes use the new
// look. Without `look` it only saves the current portrait to disk.
export async function editCharacter(job) {
  const { name, look } = job.params;
  const page = await requireProject();
  await leaveCharacterEditor(page);
  await openCharacters(page);
  const card = page.locator(UI.characterTile).filter({ hasText: name }).first();
  if (!(await visible(card))) throw new Error(`There is no character called "${name}" in this Flow project.`);
  await card.scrollIntoViewIfNeeded();
  await card.click();
  await page.waitForURL(/\/character\/[0-9a-f-]{36}/, { timeout: 20_000 });
  await sleep(page, 2000);

  if (look) {
    const picture = page.getByRole("img", { name: UI.portrait }).first();
    const before = await picture.getAttribute("src").catch(() => null);
    // The editor draws a wide picture and, unprompted, fills it with copies of the character.
    const change = `${oneLine(look).replace(/[.\s]*$/, ".")} Exactly one ${name} in the picture: no copies of ${name} and no extra poses side by side.`;
    await typePrompt(page, change, { box: page.locator(UI.promptBox).last(), clearKey: "Backspace" });
    await (await pressStart(page, "Flow did not accept the change: its generate button stayed disabled.")).click();
    const deadline = Date.now() + 4 * 60_000;
    for (;;) {
      await sleep(page, 3000);
      const now = await picture.getAttribute("src").catch(() => null);
      job.progress = (await page.locator("main").first().innerText()).match(/\d+%/)?.[0] ?? "redrawing";
      if (now && now !== before && !/%/.test(job.progress)) break;
      if (Date.now() > deadline) throw new Error("Timed out waiting for Flow to redraw the character.");
    }
  }

  // From here the edit already exists in Flow; a failed download must not report the whole edit as failed.
  const files = [];
  try {
    files.push(await savePortrait(page, name));
  } catch (err) {
    addNote(job, `${look ? "The character was changed in Flow, but the" : "The"} portrait could not be saved to disk (${err.message})`);
  }
  await leaveCharacterEditor(page);
  await emptyComposer(page);
  job.progress = undefined;
  return files;
}

// ---------------------------------------------------------------- restyle

// Video-to-video edit of a clip already in the project. Flow quotes no price beforehand, so the cost is measured as
// the difference in the balance.
export async function restyle(job) {
  const page = await requireProject();
  const s = job.params;
  await openGrid(page);
  const balance = await readCredits(page).catch(() => undefined);
  const before = new Set((await readTiles(page)).map((t) => t.id).filter(Boolean));
  const wanted = (a) => a.kind === "video" && a.name.toLowerCase().startsWith(s.asset.toLowerCase());
  const found = (await scanGrid(page, (assets) => assets.some(wanted))).find(wanted);
  if (!found) throw new Error(`No clip in the Flow project has a title starting with "${s.asset}".`);

  const tile = assetTile(page, found);
  await tile.scrollIntoViewIfNeeded();
  await tile.click();
  await page.waitForURL(/\/edit\//, { timeout: 20_000 });
  await sleep(page, 2500);
  await typePrompt(page, s.prompt, { box: page.locator(UI.promptBox).last() });
  await (await pressStart(page, "Flow did not accept the edit: its generate button stayed disabled. Nothing was spent.")).click();

  // Progress shows as "NN%" in the edit view and disappears when the edit is ready.
  const deadline = Date.now() + EDIT_TIMEOUT;
  let started = false;
  for (;;) {
    await sleep(page, 3000);
    const pct = (await page.locator("main").first().innerText()).match(/\d+%/)?.[0];
    job.progress = pct ?? "waiting for Flow";
    if (pct) started = true;
    else if (started) break;
    if (Date.now() > deadline) throw new Error("Timed out waiting for Flow to finish the edit. If it finished later, the result is in the project: download it from the Library.");
  }

  await page.getByRole("button", { name: UI.back }).click();
  await sleep(page, 2500);
  await openGrid(page);
  const [id] = await waitForResults(page, before, 1, 90_000, undefined, "video");
  const files = await downloadResult(page, id, join(s.output_dir, s.file_stem), s.download_quality);
  const after = await readCredits(page).catch(() => undefined);
  if (balance !== undefined && after !== undefined) job.credits = balance - after;
  job.progress = undefined;
  return files;
}

export const runEdit = restyle;

// ---------------------------------------------------------------- collections & agent batch

export class CollectionError extends Error {}

const SELECT_KEY = process.platform === "darwin" ? "Meta" : "Control";
const MANIFESTS = join(HOME, "collections");
const manifestFile = (name) => join(MANIFESTS, `${name.replace(/[^\w.-]+/g, "_")}.json`);

function writeManifest(name, wanted) {
  mkdirSync(MANIFESTS, { recursive: true });
  const old = existsSync(manifestFile(name)) ? JSON.parse(readFileSync(manifestFile(name), "utf8")) : [];
  const merged = [...old.filter((o) => !wanted.some((w) => w.id === o.id)), ...wanted];
  writeFileSync(manifestFile(name), JSON.stringify(merged, null, 1));
}

const collectionEntry = (page, name) =>
  page.getByRole("list", { name: "Collections" }).getByRole("button", { name, exact: true });

async function ensureCollection(page, name) {
  const entry = collectionEntry(page, name);
  if (await visible(entry)) return entry;
  if ((await entry.count().catch(() => 0))) {
    await page.getByRole("button", { name: "Toggle library" }).click({ timeout: 4000 }).catch(() => {});
    await sleep(page, 600);
    if (await visible(entry)) return entry;
  }
  const create = page.getByRole("button", { name: "Create collection" });
  if (!(await visible(create))) {
    throw new CollectionError("Flow's left-hand menu shows no 'Create collection' button.");
  }
  await create.click({ timeout: 5000 });
  const box = page.getByRole("textbox", { name: "Rename item" }).first();
  await box.waitFor({ state: "visible", timeout: 8000 }).catch(() => {
    throw new CollectionError("Flow made a collection but offered no name box for it.");
  });
  await box.fill(name);
  await box.press("Enter");
  await sleep(page, 1000);
  if (!(await visible(entry))) throw new CollectionError(`The new collection "${name}" does not show in Flow's left-hand menu.`);
  return entry;
}

async function selectClick(page, tile) {
  await tile.scrollIntoViewIfNeeded().catch(() => {});
  const box = await tile.boundingBox();
  if (!box) return;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.4);
  await sleep(page, 120);
  await page.keyboard.down(SELECT_KEY);
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.up(SELECT_KEY);
  await sleep(page, 220);
}

const isSelected = (tile) => tile.locator(".selected").count().then((n) => n > 0, () => false);

async function selectTiles(page, ids) {
  for (const tile of await page.locator("flow-grid-tile-container:has(.selected)").all()) {
    const id = await tile.evaluate((t) => {
      const media = t.querySelector("img[data-media-id], video[data-media-id], img[src], video[src]");
      return (media && (media.getAttribute("data-media-id") || media.getAttribute("src")?.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0])) || null;
    }).catch(() => null);
    if (!id || !ids.includes(id)) await selectClick(page, tile);
  }
  await scrollToTop(page);
  const left = new Set(ids);
  let last;
  for (let step = 0; step < 200 && left.size; step++) {
    for (const id of [...left]) {
      const tile = tileById(page, id);
      if (!(await tile.count())) continue;
      if (!(await isSelected(tile))) await selectClick(page, tile);
      if (await isSelected(tile)) {
        left.delete(id);
        last = id;
      }
    }
    if (!left.size) break;
    if (!(await scrollDown(page))) break;
    await sleep(page, 700);
  }
  if (last) await tileById(page, last).scrollIntoViewIfNeeded().catch(() => {});
  return last;
}

async function dragSelectionTo(page, handle, entry) {
  const tile = await tileById(page, handle).boundingBox();
  const target = await entry.boundingBox();
  if (!tile || !target) throw new CollectionError("The images or the collection were not on screen for the drag.");
  const x = tile.x + tile.width / 2;
  const y = tile.y + tile.height * 0.4;
  await page.mouse.move(x, y);
  await page.keyboard.down(SELECT_KEY);
  await page.mouse.down();
  await page.mouse.move(x + 8, y + 8, { steps: 4 });
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 20 });
  await sleep(page, 500);
  await page.mouse.up();
  await page.keyboard.up(SELECT_KEY);
  await sleep(page, 1500);
}

async function idsInView(page) {
  const ids = new Set();
  await scrollToTop(page);
  for (let step = 0; step < 100; step++) {
    for (const t of await readTiles(page)) if (t.id && !t.id.startsWith("title:")) ids.add(t.id);
    if (!(await scrollDown(page))) break;
    await sleep(page, 600);
  }
  return ids;
}

async function openCollection(page, name) {
  await openGrid(page);
  const entry = await ensureCollection(page, name);
  await entry.click({ timeout: 5000 });
  await page.waitForURL(/\/collection\//, { timeout: 15_000 }).catch(() => {
    throw new CollectionError(`Flow did not open the collection "${name}".`);
  });
  await sleep(page, 2500);
}

async function downloadOpenCollection(page, timeoutMs) {
  await claimDownloads(page);
  await page.mouse.move(2, 2);
  await scrollToTop(page);
  await sleep(page, 600);
  const before = downloadsNow();
  await page.locator("flow-more-options-menu").getByRole("button", { name: "More options", exact: true }).first().click({ timeout: 8000 });
  const item = page.getByRole("menuitem", { name: "Download collection" });
  if (!(await visible(item, 6000))) {
    await page.keyboard.press("Escape").catch(() => {});
    throw new CollectionError("The collection's menu has no 'Download collection'.");
  }
  await item.click();
  const zip = await awaitDownload(page, before, timeoutMs).catch(() => {
    throw new CollectionError("Flow was asked for the collection's ZIP but no file arrived.");
  });
  return zip;
}

function unpackCollection(zip, dir, wanted) {
  const work = mkdtempSync(join(tmpdir(), "flow-collection-"));
  try {
    const entries = unzip(zip, work);
    const files = [];
    const saved = new Map();
    if (!wanted) {
      mkdirSync(dir, { recursive: true });
      for (const p of entries) {
        const dest = join(dir, basename(p, extname(p)).replace(/[^\w.-]+/g, "_") + extname(p));
        copyFileSync(p, dest);
        files.push(dest);
      }
      return { files, saved };
    }
    const byId = new Map();
    for (const p of entries) {
      const tag = basename(p, extname(p)).match(/_([0-9a-f]{8})$/)?.[1];
      if (tag) byId.set(tag, p);
    }
    for (const w of wanted) {
      const p = byId.get(w.id.slice(0, 8));
      if (!p) continue;
      const dest = `${w.stem}${extname(p)}`;
      copyFileSync(p, dest);
      files.push(dest);
      saved.set(w.id, dest);
    }
    return { files, saved };
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(zip, { force: true });
  }
}

export async function collectAndDownload(page, job, name, wanted) {
  const ids = wanted.map((w) => w.id);
  let inside = new Set();
  await openGrid(page);
  if ((await collectionEntry(page, name).count().catch(() => 0))) {
    await openCollection(page, name);
    inside = await idsInView(page);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const todo = ids.filter((id) => !inside.has(id));
    if (!todo.length) break;
    await openGrid(page);
    const entry = await ensureCollection(page, name);
    if (job) job.progress = `selecting ${todo.length} image(s) for the collection`;
    const handle = await selectTiles(page, todo);
    if (!handle) throw new CollectionError(`None of the ${todo.length} image(s) could be selected in Flow's grid.`);
    if (job) job.progress = `moving ${todo.length} image(s) into the collection "${name}"`;
    await dragSelectionTo(page, handle, entry);
    await openCollection(page, name);
    await page.goto(page.url(), { waitUntil: "domcontentloaded" });
    await page.locator("flow-grid-tile-container").first().waitFor({ state: "visible", timeout: 20_000 }).catch(() => {});
    await sleep(page, 2000);
    inside = await idsInView(page);
  }
  const notMoved = ids.filter((id) => !inside.has(id));
  if (notMoved.length) {
    await openGrid(page).catch(() => {});
    throw new CollectionError(`${notMoved.length} of ${ids.length} image(s) would not go into the collection "${name}".`);
  }

  writeManifest(name, wanted);
  const saved = new Map();
  let pending = wanted;
  const here = page.url();
  for (let attempt = 0; attempt < 4 && pending.length; attempt++) {
    if (attempt) await sleep(page, attempt * 5000);
    await page.goto(here, { waitUntil: "domcontentloaded" });
    await page.locator("flow-grid-tile-container").first().waitFor({ state: "visible", timeout: 20_000 }).catch(() => {});
    await sleep(page, 2500);
    if (job) job.progress = `downloading the collection "${name}" as one ZIP${attempt ? ` (retry for ${pending.length} missing)` : ""}`;
    const zip = await downloadOpenCollection(page, 60_000 + ids.length * 3000);
    for (const [id, file] of unpackCollection(zip, "", pending).saved) saved.set(id, file);
    pending = pending.filter((w) => !saved.has(w.id));
  }
  await openGrid(page).catch(() => {});
  if (pending.length) {
    throw new CollectionError(`The collection "${name}" was downloaded, but ${pending.length} of ${ids.length} image(s) were missing from the ZIP.`);
  }
  return saved;
}

export async function downloadCollection(name, dir) {
  const page = await requireProject();
  await openCollection(page, name);
  await page.goto(page.url(), { waitUntil: "domcontentloaded" });
  await sleep(page, 3000);
  const zip = await downloadOpenCollection(page, 300_000);
  const manifest = existsSync(manifestFile(name)) ? JSON.parse(readFileSync(manifestFile(name), "utf8")) : undefined;
  const out = unpackCollection(zip, dir, manifest);
  await openGrid(page).catch(() => {});
  return out.files;
}

const STOP_WORDS = new Set("the and with from into over under that this then than are was for her his its their onto next near across wide shot close scene image".split(" "));
const words = (text) => new Set(text.toLowerCase().match(/[a-z0-9']{3,}/g)?.filter((w) => !STOP_WORDS.has(w)) ?? []);

export function matchScenes(scenes, prompts) {
  const all = scenes.map(words);
  const count = new Map();
  for (const ws of all) for (const w of ws) count.set(w, (count.get(w) ?? 0) + 1);
  const common = (w) => scenes.length > 2 && (count.get(w) ?? 0) >= Math.max(2, Math.ceil(scenes.length * 0.6));
  const sceneWords = all.map((ws) => {
    const own = new Set([...ws].filter((w) => !common(w)));
    return own.size >= 3 ? own : ws;
  });
  const pairs = [];
  prompts.forEach((prompt, tile) => {
    const have = words(prompt);
    sceneWords.forEach((want, scene) => {
      const hit = [...want].filter((w) => have.has(w)).length;
      pairs.push({ scene, tile, score: want.size ? hit / want.size : 0 });
    });
  });
  pairs.sort((x, y) => y.score - x.score);
  const out = scenes.map(() => []);
  const usedTiles = new Set();
  for (const firstPass of [true, false]) {
    for (const { scene, tile, score } of pairs) {
      if (score < 0.3 || usedTiles.has(tile) || (firstPass && out[scene].length)) continue;
      out[scene].push(tile);
      usedTiles.add(tile);
    }
  }
  return out;
}

const AGENT_CHUNK = 20;

export async function runAgentBatch(job) {
  const page = await requireProject();
  const s = job.params;
  const scenes = s.agent_scenes;

  await openGrid(page);
  const files = [];
  const done = new Set();
  const firstNumber = Number(s.file_stem.match(/\d+/)?.[0] ?? 1);
  const numberOf = (i) => s.agent_numbers?.[i] ?? firstNumber + i;
  let agentProblem = "";
  let collectionProblem = "";
  const collectionName = `${safeName(basename(s.output_dir))}-${job.id}`;

  try {
    if (s.agent_refs?.length && !s.agent_ref_assets?.length) {
      await setAgentMode(page, false);
      const assets = [];
      for (const [k, r] of s.agent_refs.entries()) {
        job.progress = `uploading reference ${k + 1} of ${s.agent_refs.length} (${r.name})`;
        const label = r.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || `ref${k + 1}`;
        assets.push(await provide(page, job, r.image, label));
      }
      s.agent_ref_assets = assets;
    }
    job.progress = "switching Agent mode on";
    await setAgentMode(page, true);
    job.progress = "setting agent to generate without asking";
    await setAgentSettings(page, "Never", s.aspect_ratio ?? "16:9");

    for (let round = 0; round < 3; round++) {
      const todo = scenes.map((_, i) => i).filter((i) => !done.has(i));
      if (!todo.length) break;
      for (let c = 0; c < todo.length; c += AGENT_CHUNK) {
        const chunk = todo.slice(c, c + AGENT_CHUNK);
        job.progress = `asking agent for scenes ${numberOf(chunk[0])}-${numberOf(chunk[chunk.length - 1])}`;
        const seenBefore = await scanGrid(page);
        const before = new Set(seenBefore.map((a) => a.id).filter(Boolean));
        const beforeNames = new Set(seenBefore.filter((a) => !a.id).map((a) => a.name));
        await scrollToTop(page);

        const clear = page.getByRole("button", { name: UI.clearPrompt });
        if (await visible(clear)) await clear.click();

        const refs = s.agent_refs ?? [];
        const assets = s.agent_ref_assets ?? [];
        if (refs.length) {
          for (const [k, name] of assets.entries()) {
            await attachAsset(page, name);
            await sleep(page, 700);
          }
        }

        const script = chunk
          .map((i) => {
            const uses = s.agent_scene_refs?.[i];
            const tag = !refs.length || !uses ? "" : uses.length ? ` (use references: ${uses.join(", ")})` : " (no reference)";
            return `Scene ${numberOf(i)}${tag}: ${scenes[i].replace(/\s*\n+\s*/g, " ").trim()}`;
          })
          .join(" ");
        const legend = refs.length
          ? ` The ${refs.length} attached image(s) are references: ${refs.map((r, k) => `${assets[k] ?? `image ${k + 1}`} is ${r.name}`).join("; ")}. ` +
            `Whenever a scene shows one of them, keep it exactly as it looks in its reference, but stage each scene as described.`
          : "";
        const ask = `Generate exactly ${chunk.length} separate images, one image per scene, in scene order. Images only, never video. ${s.aspect_ratio ?? "16:9"} aspect ratio. Do not ask questions, generate them now.${legend} ${script}`;

        await page.locator(UI.promptBox).first().click();
        await page.keyboard.insertText(ask);
        await sleep(page, 800);
        const start = page.getByRole("button", { name: UI.start });
        if (!(await start.isEnabled())) throw new Error("Flow's agent did not accept the script.");
        await start.click();

        const deadline = Date.now() + (3 * 60_000 + chunk.length * 30_000);
        const stop = page.getByRole("button", { name: "Stop", exact: true });
        let idleSince = 0;
        for (;;) {
          await sleep(page, 3000);
          const main = await page.locator("main").first().innerText();
          const pending = main.match(/\d+%/g) ?? [];
          const working = pending.length > 0 || (await visible(stop));
          job.progress = working ? (pending.length ? `${pending.length} rendering` : "the agent is working") : "the agent has finished";
          if (working) idleSince = 0;
          else if (!idleSince) idleSince = Date.now();
          else if (Date.now() - idleSince > 8000) break;
          if (Date.now() > deadline) {
            if (await visible(stop)) await stop.click().catch(() => {});
            await sleep(page, 2000);
            break;
          }
        }

        const fresh = (await scanGrid(page)).filter((t) => t.id && !before.has(t.id) && !beforeNames.has(t.name) && t.kind === "image");
        if (!fresh.length) {
          if (!done.size) agentProblem = "agent drew nothing for this request.";
          break;
        }

        const prompts = [];
        for (const [k, tile] of fresh.entries()) {
          job.progress = `matching image ${k + 1} of ${fresh.length} to its scene`;
          const el = tileById(page, tile.id);
          await el.scrollIntoViewIfNeeded();
          await el.hover();
          await el.getByRole("button", { name: "Reuse prompt" }).click();
          await sleep(page, 900);
          prompts.push(await page.locator(UI.promptBox).first().innerText());
        }
        await closeAgentSession(page);

        const assigned = matchScenes(chunk.map((i) => scenes[i]), prompts);
        mkdirSync(s.output_dir, { recursive: true });
        const wanted = [];
        for (const [n, tileIndexes] of assigned.entries()) {
          const sceneIndex = chunk[n];
          if (!tileIndexes.length) continue;
          for (const [v, tileIndex] of tileIndexes.entries()) {
            wanted.push({ scene: sceneIndex, id: fresh[tileIndex].id, stem: join(s.output_dir, `scene-${String(numberOf(sceneIndex)).padStart(2, "0")}${v ? `-v${v + 1}` : ""}`) });
          }
        }

        if ((s.download_quality ?? "original") === "original" && wanted.length) {
          const saved = await collectAndDownload(page, job, collectionName, wanted);
          files.push(...saved.values());
        } else {
          for (const w of wanted) {
            job.progress = `downloading scene ${numberOf(w.scene)}`;
            files.push(...(await downloadResult(page, w.id, w.stem, s.download_quality ?? "original")));
          }
        }
        for (const scene of new Set(wanted.map((w) => w.scene))) done.add(scene);
      }
    }
  } catch (err) {
    if (err instanceof CollectionError) collectionProblem = err.message;
    else agentProblem = err.message;
  } finally {
    job.progress = "restoring agent settings";
    await openGrid(page).catch(() => {});
    await closeAgentSession(page).catch(() => {});
    await setAgentMode(page, true).catch(() => {});
    await setAgentSettings(page, "Always").catch(() => {});
    await setAgentMode(page, false).catch(() => {});
  }

  if (agentProblem && !done.size) {
    throw new Error(`Flow's agent could not run this batch: ${agentProblem}`);
  }
  if (collectionProblem) {
    throw new Error(`${collectionProblem} Collection name: "${collectionName}". Files saved so far: ${files.length}.`);
  }

  job.progress = undefined;
  return files;
}

// ---------------------------------------------------------------- continue shot

export async function runContinue(job) {
  const page = await requireProject();
  const s = job.params;
  const balance = await readCredits(page).catch(() => undefined);

  await openGrid(page);
  const wanted = s.continue_from.toLowerCase();
  const matches = (a) => a.kind === "video" && a.name.toLowerCase().startsWith(wanted);
  const source = (await scanGrid(page, (assets) => assets.some(matches))).find(matches);
  if (!source) throw new Error(`No video whose title starts with "${s.continue_from}".`);

  try {
    job.progress = "saving the last frame";
    const tile = assetTile(page, source);
    await hover(page, tile);
    await tile.click();
    await page.waitForURL(/\/edit\//, { timeout: 30_000 });
    await sleep(page, 4000);
    await page.getByRole("button", { name: "Skip to next clip" }).click();
    await sleep(page, 2500);
    await page.getByRole("button", { name: "Save frame" }).click();
    await sleep(page, 4500);
    await page.getByRole("button", { name: UI.back }).click();
    await sleep(page, 3500);
    await openGrid(page);

    job.progress = "loading frame into composer";
    const frame = page.locator(`flow-grid-tile-container[aria-label="${`Saved frame from ${source.name}`.replace(/"/g, '\\"')}"]`).first();
    await frame.waitFor({ state: "visible", timeout: 30_000 });
    await hover(page, frame);
    await frame.getByRole("button", { name: UI.more }).click();
    await sleep(page, 1500);
    await page.getByRole("menuitem", { name: "Animate", exact: true }).click();
    await sleep(page, 3500);
    await setAgentMode(page, true);

    for (const name of s.continue_mode === "likeness" ? (s.attach ?? []) : []) {
      await attachAsset(page, name);
      await sleep(page, 1200);
    }

    await setAgentSettings(page, "Never", s.aspect_ratio ?? "16:9");
    const cast = (s.attach ?? []).join(" and ");
    const exact = s.continue_mode !== "likeness";
    await typePrompt(
      page,
      (exact
        ? `Use I2V, Flow's first frame animation tool. The attached frame is the FIRST FRAME of this clip: begin exactly on it, with the same framing, lighting, colours, wardrobe and set, and continue from there with no cut. Do not use any other reference.`
        : `Use R2V, reference-to-video, with the attached frame and ${cast || "the attached reference"} both as references, so the look and person stay consistent through the clip. Open as close to the attached frame as you can.`) +
        ` ${s.prompt}`,
    );

    const before = new Set((await readTiles(page)).map((t) => t.id).filter(Boolean));
    job.progress = "generating";
    await page.getByRole("button", { name: UI.start }).click();

    for (let i = 0; i < 12; i++) {
      await sleep(page, 5000);
      const asking = await page.evaluate(() => /Would you like to|which you prefer|I2V|R2V/i.test(document.body.innerText));
      const working = await page.evaluate(() => /\d{1,3}%/.test(document.body.innerText));
      if (working) break;
      if (!asking) continue;
      job.progress = "answering agent question";
      await typePrompt(
        page,
        exact
          ? "Use I2V, first frame animation. Start exactly on that frame and continue from it with no cut."
          : "Use R2V, reference-to-video, using both attached references so the person stays consistent.",
      );
      await page.keyboard.press("Enter");
      await sleep(page, 6000);
      break;
    }

    const [id] = await waitForResults(page, before, 1, VIDEO_TIMEOUT, job, "video");
    mkdirSync(s.output_dir, { recursive: true });
    const files = await downloadResult(page, id, join(s.output_dir, s.file_stem), s.download_quality);
    const after = await readCredits(page).catch(() => undefined);
    if (balance !== undefined && after !== undefined) job.credits = balance - after;
    job.progress = undefined;
    return files;
  } finally {
    await closeAgentSession(page).catch(() => {});
    await sleep(page, 1500);
    await openGrid(page).catch(() => {});
    await setAgentSettings(page, "Always").catch(() => {});
    await setAgentMode(page, false).catch(() => {});
    const clear = page.getByRole("button", { name: UI.clearPrompt });
    if (await visible(clear)) await clear.click().catch(() => {});
  }
}

// ---------------------------------------------------------------- project creation

export async function createProject(title) {
  const page = await getFlowPage();
  const inEng = (u) => (/hl=en/.test(u) ? u : u.includes("?") ? `${u}&hl=en` : `${u}?hl=en`);
  await page.goto(inEng("https://flow.google.com/"), { waitUntil: "domcontentloaded" });
  const button = page.getByRole("button", { name: /new project/i }).first();
  await button.waitFor({ state: "visible", timeout: 30_000 }).catch(() => {
    throw new Error("Flow's home page shows no 'New project' button. Check the Flow window is signed in.");
  });
  await button.click();
  await page.waitForURL(/\/project\/[0-9a-f-]{36}/, { timeout: 30_000 }).catch(() => {
    throw new Error("Pressed 'New project' but Flow did not open a project within 30 s.");
  });
  const id = page.url().match(/\/project\/([0-9a-f-]{36})/)[1];
  const name = page.getByRole("textbox", { name: "Editable text" }).first();
  await name.waitFor({ state: "visible", timeout: 15_000 }).catch(() => undefined);
  if (title?.trim()) {
    await name.fill(title.trim()).catch(() => undefined);
    await name.press("Enter").catch(() => undefined);
    await sleep(page, 1200);
  }
  const shown = (await name.inputValue().catch(() => "")) || title || "";
  return { id, url: `https://flow.google.com/project/${id}`, title: shown };
}
