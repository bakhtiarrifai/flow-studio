import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

// Isolate fixtures from real films and replace enqueue: these tests never drive Flow or spend credits.
const root = mkdtempSync(join(tmpdir(), "flow-storyboard-merge-"));
process.env.FLOW_STUDIO_OUTPUT = root;
const { Studio } = await import("../src/core.js");
const { boardShape, boardStyle, scenePrompt } = await import("../src/storyboard.js");
after(() => rmSync(root, { recursive: true, force: true }));

async function plannedJobs(project, board) {
  const dir = join(root, project);
  mkdirSync(dir);
  writeFileSync(join(dir, "storyboard.json"), JSON.stringify(board));
  const studio = new Studio();
  const jobs = [];
  studio.enqueue = (kind, params, label) => {
    const job = { id: String(jobs.length + 1), kind, params, label };
    jobs.push(job);
    return job;
  };
  await studio.resume({ project, max_credits: 0 });
  return { dir, jobs };
}

test("legacy storyboards retain film-relative cast image resolution", async () => {
  const { dir, jobs } = await plannedJobs("legacy", {
    aspect_ratio: "9:16",
    style: "Soft warm light",
    cast: [{ name: "Child", image: "cast/child.jpg" }],
    scenes: [{ number: 1, prompt: "The child waves", frame_prompt: "A child in the courtyard", references: ["Child"] }],
  });
  const frame = jobs.find((j) => j.params.type === "image");
  assert.deepEqual(frame.params.reference_images, [join(dir, "cast/child.jpg")]);
  assert.match(frame.params.prompt, /Soft warm light/);
});

test("linked cast, location and prop images resolve locally with style presets", async () => {
  const board = boardShape.parse({
    aspect_ratio: "9:16",
    style_preset: "3d-animation",
    style: "Warm afternoon light",
    cast: [{ name: "Child", image: "child.jpg", physical: "short", clothing: "beige tunic" }],
    locations: [{ name: "Courtyard", image: "yard.jpg", description: "mud-brick walls", time_of_day: "afternoon" }],
    props: [{ name: "Scroll", image: join(root, "scroll.jpg") }],
    scenes: [{ number: 1, visual: "The child holds a scroll", motion: "Slow push-in", audio: "Birdsong", assets: ["Child", "Courtyard", "Scroll"], frame_prompt: "A child holding a scroll" }],
  });
  const { dir, jobs } = await plannedJobs("linked", board);
  const frame = jobs.find((j) => j.params.type === "image");
  const video = jobs.find((j) => j.params.type === "video");
  assert.deepEqual(frame.params.reference_images, [join(dir, "child.jpg"), join(dir, "yard.jpg"), join(root, "scroll.jpg")]);
  assert.ok(video.params.prompt.includes(boardStyle(board)));
  assert.match(video.params.prompt, /Child: short, beige tunic/);
  assert.match(video.params.prompt, /Courtyard: mud-brick walls, afternoon/);
  assert.match(video.params.prompt, /Slow push-in\. Sound: Birdsong\./);
  assert.equal(video.params.frame_job, frame.id);
  assert.equal(video.params.reference_images, undefined);
});

test("unresolved references retain asset names and explicit prompts win", async () => {
  const { jobs } = await plannedJobs("asset", {
    aspect_ratio: "9:16",
    scenes: [{ number: 1, prompt: "A wave", visual: "Unused visual", references: ["asset:Visitor"] }],
  });
  const video = jobs.find((j) => j.params.type === "video");
  assert.deepEqual(video.params.reference_images, ["asset:Visitor"]);
  assert.equal(scenePrompt({ prompt: "A wave", visual: "Unused visual" }), "A wave");
  assert.equal(video.params.prompt, "A wave");
});
