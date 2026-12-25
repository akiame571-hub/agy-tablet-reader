import { randomUUID } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parseArgs } from "node:util";
import { z } from "zod";

export function dataDirectory(args = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({ args, options: { "data-dir": { type: "string" } } });
  return resolve(values["data-dir"] || env.PLUGIN_DATA ||
    join(homedir(), ".gemini", "antigravity", "plugin_data", "tablet-reader"));
}

const fraction = z.number().min(0).max(1);
export const cropRect = z.strictObject({
  left: fraction, top: fraction, right: fraction, bottom: fraction,
}).refine(r => r.left < r.right && r.top < r.bottom, "Crop must have positive width and height");

export function validEndpoint(endpoint) {
  const match = /^([a-zA-Z0-9.-]{1,253}):([1-9][0-9]{0,4})$/.exec(endpoint);
  if (!match || Number(match[2]) > 65535) return false;
  const host = match[1];
  if (/^[0-9.]+$/.test(host)) return isIPv4(host);
  return host.split(".").every(label => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label));
}

const source = z.enum(["auto", "rustdesk", "adb", "inbox"]);
const hwnd = z.int().positive();
const name = z.string().trim().min(1).max(128);
const serial = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:\[\]-]{0,254}$/);
const identity = z.string().max(128).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/);
export const captureId = z.string().regex(/^cap_\d{8}_\d{6}_[a-f0-9]+$/);
const pathValue = z.string().trim().min(1).refine(value => !value.includes("\0"));
const processing = {
  auto_restore_minimized: z.boolean().optional(),
  auto_trim_black_bars: z.boolean().optional(),
  enhance_contrast: z.boolean().optional(),
};

export const captureSchema = z.strictObject({
  source: source.optional(),
  hwnd: hwnd.optional(),
  device_serial: serial.optional(),
  crop: cropRect.optional(),
  ...processing,
  page_session: name.optional(),
  label: name.optional(),
});

export const sessionSchema = z.strictObject({
  action: z.enum(["list", "get", "clear", "remove_page"]),
  session_name: name.optional(),
  capture_id: captureId.optional(),
});

export const mutableConfigSchema = z.strictObject({
  default_source: source.optional(),
  rustdesk_title_filter: name.nullish(),
  rustdesk_pinned_hwnd: hwnd.nullish(),
  adb_endpoint: z.string().refine(validEndpoint, "Expected a DNS name or IPv4 address and port 1–65535").nullish(),
  adb_serial: serial.nullish(),
  adb_mdns_service: identity.nullish(),
  adb_hardware_serial: identity.nullish(),
  ...processing,
  retention_count: z.int().positive().optional(),
  crops: z.strictObject({ rustdesk: cropRect.nullish(), adb: cropRect.nullish() }).optional(),
});

// Only the host's config.json may supply these additional fields.
export const configSchema = mutableConfigSchema.extend({
  python_path: pathValue.nullish(),
  adb_path: pathValue.nullish(),
  inbox_dir: pathValue.nullish(),
});

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

export async function writeJson(file, value) {
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

// Each Antigravity pane may have its own server process. Never hold this lock
// while waiting for the Python helper or for the host to respond.
export async function withStateLock(dir, operation) {
  const lock = join(dir, ".state.lock");
  const deadline = Date.now() + 5000;
  let delay = 10;
  for (;;) {
    try {
      await writeFile(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        const info = await stat(lock);
        if (Date.now() - info.mtimeMs > 30_000) {
          const pid = Number(await readFile(lock, "utf8"));
          let alive = false;
          if (Number.isSafeInteger(pid) && pid > 0) {
            try {
              process.kill(pid, 0);
              alive = true;
            } catch (probe) {
              alive = probe.code !== "ESRCH";
            }
          }
          if (!alive && (await stat(lock)).ino === info.ino) await rm(lock);
        }
      } catch (retry) {
        if (retry.code !== "ENOENT") throw retry;
      }
      if (Date.now() >= deadline) throw new Error("平板设置或队列正忙，请稍后重试。");
      await pause(delay);
      delay = Math.min(80, delay * 2);
    }
  }
  try {
    return await operation();
  } finally {
    await rm(lock, { force: true });
  }
}

async function readStoredConfig(dir) {
  const raw = await readJson(join(dir, "config.json"), {});
  return { raw, parsed: configSchema.parse(raw) };
}

export function environmentPath(value) {
  return pathValue.safeParse(value).data ?? null;
}

function effectiveConfig(dir, stored, env) {
  return {
    default_source: "auto",
    rustdesk_title_filter: null,
    rustdesk_pinned_hwnd: null,
    adb_endpoint: null,
    adb_serial: null,
    adb_mdns_service: null,
    adb_hardware_serial: null,
    auto_restore_minimized: false,
    auto_trim_black_bars: true,
    enhance_contrast: false,
    retention_count: 50,
    ...stored,
    crops: stored.crops ?? {},
    python_path: stored.python_path ?? environmentPath(env.TABLET_READER_PYTHON),
    adb_path: stored.adb_path ?? environmentPath(env.TABLET_READER_ADB),
    inbox_dir: stored.inbox_dir ?? environmentPath(env.TABLET_READER_INBOX_DIR) ?? join(dir, "inbox"),
  };
}

export async function readConfig(dir, env = process.env) {
  const { parsed } = await readStoredConfig(dir);
  return effectiveConfig(dir, parsed, env);
}

// Preserve host fields exactly as written, including nulls and untrimmed strings.
// Defaults and environment overrides belong only in the returned view.
async function savePatchLocked(dir, patch) {
  const { raw, parsed } = await readStoredConfig(dir);
  if (patch.crops) patch.crops = { ...parsed.crops, ...patch.crops };
  await writeJson(join(dir, "config.json"), { ...raw, ...patch });
  return effectiveConfig(dir, { ...parsed, ...patch }, process.env);
}

export async function configure(dir, patch = {}) {
  const changes = mutableConfigSchema.parse(patch);
  if (!Object.keys(changes).length) return readConfig(dir);
  return withStateLock(dir, () => savePatchLocked(dir, changes));
}

// Called under the capture commit lock. Avoid undoing a device change made in
// another window while this capture was in flight.
export async function rememberEndpoint(dir, original, current, endpoint) {
  const selection = ["adb_endpoint", "adb_serial", "adb_mdns_service", "adb_hardware_serial", "adb_path"];
  if (!endpoint || endpoint === current.adb_endpoint || !validEndpoint(endpoint)) return;
  if (selection.some(key => original[key] !== current[key])) return;
  await savePatchLocked(dir, { adb_endpoint: endpoint });
}
