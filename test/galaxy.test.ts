import { expect, test } from "bun:test";
import { GalaxyCanvas } from "../src/ui/galaxy";
import type { VizModel } from "../src/ui/viz";

const model: VizModel = {
  view: "galaxy", epoch: "demo", used: 70, total: 100,
  focus: null, highlight: null, scanning: false,
  categories: [{
    id: "apps", color: [40, 90, 180], size: 70,
    items: [{ key: "/apps", size: 70, verdict: "yours" }],
  }],
};

test("Galaxy stops submitting settled frames and wakes for interaction and resize", () => {
  let frames = 0;
  const galaxy = new GalaxyCanvas({ present() { frames++; } });
  galaxy.resize(400, 200, 12);
  const tick = (next = model) => {
    galaxy.setModel(next);
    galaxy.step(0.1);
  };
  for (let i = 0; i < 50; i++) tick();
  const settled = frames;
  expect(settled).toBeGreaterThan(1);
  tick();
  expect(frames).toBe(settled);
  const focused = { ...model, highlight: "/apps" };
  tick(focused);
  expect(frames).toBe(settled + 1);
  galaxy.resize(1600, 800, 16);
  tick(focused);
  expect(frames).toBe(settled + 2);
  expect(galaxy.hit(800, 480)?.key).toBe("/apps");
  tick({ ...model, scanning: true });
  expect(frames).toBe(settled + 3);
});

test("finishing a scan replaces estimates without animating a deletion", () => {
  let frames = 0;
  const galaxy = new GalaxyCanvas({ present() { frames++; } });
  galaxy.resize(400, 200, 12);
  galaxy.setModel({ ...model, scanning: true, categories: [{
    ...model.categories[0], size: 80, items: [{ key: "apps:rest", size: 80, verdict: "yours" }],
  }] });
  galaxy.step(2.5);
  galaxy.setModel(model);
  galaxy.step(0.1);
  expect(galaxy.hit(200, 120)?.key).toBe("/apps");
  galaxy.step(0.1);
  expect(frames).toBe(2);

  galaxy.setModel({ ...model, categories: [] });
  galaxy.step(0.1);
  galaxy.step(0.1);
  expect(frames).toBe(4);
  for (let i = 0; i < 60; i++) galaxy.step(0.1);
  const settled = frames;
  galaxy.step(0.1);
  expect(frames).toBe(settled);
});
