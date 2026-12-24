import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configure } from "../src/config.mjs";
import { capturePath, commitCapture, manageSessions, resolveCapturePath } from "../src/sessions.mjs";

const exec = promisify(execFile);
const device = {
  adb_endpoint: "192.0.2.10:5555", adb_hardware_serial: "TABLET001", adb_mdns_service: "adb-TABLET001",
};
const discovered = "192.0.2.20:5555";
let dir;

beforeEach(async () => {
  dir = await mkdtemp(resolve("tests", "state-"));
  await mkdir(join(dir, "captures"));
});
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

async function stagedPage() {
  const image_path = capturePath(dir);
  const temp = image_path + ".tmp";
  await writeFile(temp, "staged PNG");
  return {
    temp,
    page: {
      ok: true, source_used: "adb", image_path, page_session: "sidebar",
      capture_id: basename(image_path, ".png"),
      diagnostics: { discovered_endpoint: discovered, discovered_mdns_service: device.adb_mdns_service },
    },
  };
}

describe("shared panel state", () => {
  it("merges independent patches and keeps all appends from simultaneous Node processes", async () => {
    const worker = [
      'import { configure } from "./src/config.mjs";',
      'import { appendPage, capturePath } from "./src/sessions.mjs";',
      "const [dir, patch] = process.argv.slice(1);",
      "await configure(dir, JSON.parse(patch));",
      "for (let i = 0; i < 5; i++) {",
      '  await appendPage(dir, { image_path: capturePath(dir), page_session: "sidebar" });',
      "}",
    ].join("\n");
    const patches = [{ enhance_contrast: true }, { retention_count: 9 }, device];
    await Promise.all(patches.map(patch => exec(process.execPath,
      ["--input-type=module", "-e", worker, dir, JSON.stringify(patch)], { windowsHide: true })));
    expect(await configure(dir)).toMatchObject(Object.assign({}, ...patches));
    const { pages } = await manageSessions(dir, { action: "get", session_name: "sidebar" });
    expect(pages.map(page => page.page_index)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    expect(new Set(pages.map(page => page.capture_id)).size).toBe(15);
    expect((await readdir(dir)).sort()).toEqual(["captures", "config.json", "sessions.json"]);
  }, 30_000);

  it("recovers an abandoned stale state lock", async () => {
    const file = join(dir, ".state.lock");
    await writeFile(file, "abandoned");
    const old = new Date(Date.now() - 60_000);
    await utimes(file, old, old);
    expect((await configure(dir, { retention_count: 18 })).retention_count).toBe(18);
    expect(existsSync(file)).toBe(false);
  });

  it("resolves only capture basenames, including pages originally saved in v1.0", async () => {
    const id = "cap_20261224_000001_0abc";
    const image_path = resolveCapturePath(dir, id);
    expect(image_path).toEqual(join(dir, "captures", id + ".png"));
    for (const value of ["", "..", "../" + id, id + ".png", id + "/other", id + "\\..", id + "\n", image_path]) {
      expect(() => resolveCapturePath(dir, value)).toThrow();
    }
    await writeFile(join(dir, "sessions.json"), JSON.stringify([
      { session_name: "sidebar", pages: [{ image_path, page_index: 1 }] },
    ]));
    const session = await manageSessions(dir, { action: "get", session_name: "sidebar" });
    expect(session.pages[0].capture_id).toBe(id);
    const removed = await manageSessions(dir, { action: "remove_page", session_name: "sidebar", capture_id: id });
    expect(removed.pages).toEqual([]);
  });
});

describe("commit of a verified wireless endpoint", () => {
  it("learns the discovered address only after committing the page, preserving concurrent edits", async () => {
    const original = await configure(dir, device);
    const { page, temp } = await stagedPage();
    await configure(dir, { enhance_contrast: true });
    expect((await configure(dir)).adb_endpoint).toBe(device.adb_endpoint);
    const committed = await commitCapture(dir, original, page, temp);
    expect(committed.pages[0].capture_id).toBe(page.capture_id);
    expect(await readFile(page.image_path, "utf8")).toBe("staged PNG");
    expect(await configure(dir)).toMatchObject({ ...device, adb_endpoint: discovered, enhance_contrast: true });
  });

  it("does not learn an endpoint if the session commit fails", async () => {
    const original = await configure(dir, device);
    const { page, temp } = await stagedPage();
    await writeFile(join(dir, "sessions.json"), "broken");
    await expect(commitCapture(dir, original, page, temp)).rejects.toThrow();
    expect(existsSync(page.image_path)).toBe(false);
    expect(await configure(dir)).toMatchObject(device);
    expect(existsSync(join(dir, ".state.lock"))).toBe(false);
  });

  it("respects a device selection made while an earlier capture was running", async () => {
    const original = await configure(dir, device);
    const { page, temp } = await stagedPage();
    const selected = { adb_endpoint: "new:5555", adb_mdns_service: "adb-NEW", adb_hardware_serial: "NEW" };
    await configure(dir, selected);
    await commitCapture(dir, original, page, temp);
    expect(await configure(dir)).toMatchObject(selected);
  });
});
