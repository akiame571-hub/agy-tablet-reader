import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { readdir, rename, rm, stat, unlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { captureId, configure, readJson, rememberEndpoint, withStateLock, writeJson } from "./config.mjs";

const sessionList = z.array(z.strictObject({
  session_name: z.string(),
  pages: z.array(z.looseObject({
    capture_id: captureId.optional(), image_path: z.string(), page_index: z.int().positive(),
  })),
}));

function sessionsFile(dir) {
  return join(dir, "sessions.json");
}

async function readSessions(dir) {
  const sessions = sessionList.parse(await readJson(sessionsFile(dir), []));
  for (const session of sessions) {
    for (const page of session.pages) {
      // v1.0 stored the same generated basename only in image_path.
      const id = basename(page.image_path, ".png");
      if (captureId.safeParse(id).success && resolve(page.image_path) === resolve(dir, "captures", id + ".png")) {
        page.capture_id = id;
      }
    }
  }
  return sessions;
}

export function resolveCapturePath(dir, capture_id) {
  const folder = resolve(dir, "captures");
  const file = join(folder, captureId.parse(capture_id) + ".png");
  for (const path of [folder, file]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("截图目录和文件必须位于插件数据目录内。");
    }
  }
  return file;
}

export function capturePath(dir) {
  const timestamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "_");
  return resolveCapturePath(dir, "cap_" + timestamp + "_" + randomBytes(6).toString("hex"));
}

async function appendLocked(dir, capture) {
  const sessions = await readSessions(dir);
  let session = sessions.find(item => item.session_name === capture.page_session);
  if (!session) {
    session = { session_name: capture.page_session, pages: [] };
    sessions.push(session);
  }
  const page = {
    ...capture, capture_id: captureId.parse(basename(capture.image_path, ".png")),
    page_index: session.pages.length + 1,
  };
  session.pages.push(page);
  await writeJson(sessionsFile(dir), sessions);
  return { page, pages: session.pages };
}

export async function appendPage(dir, capture) {
  return withStateLock(dir, async () => (await appendLocked(dir, capture)).page);
}

export async function manageSessions(dir, args) {
  if (["list", "get"].includes(args.action)) return sessionAction(dir, args);
  return withStateLock(dir, () => sessionAction(dir, args));
}

async function sessionAction(dir, { action, session_name, capture_id }) {
  const sessions = await readSessions(dir);
  if (action === "list") {
    return { sessions: sessions.map(s => ({
      session_name: s.session_name, page_count: s.pages.length,
      last_capture: s.pages.at(-1)?.captured_at,
    })) };
  }
  if (!session_name) return { ok: false, code: "session_name_required", message: "请指定 session_name。" };
  const session = sessions.find(item => item.session_name === session_name);
  if (!session) return { ok: false, code: "session_not_found", message: "未找到指定会话。" };
  if (action === "get") return session;
  if (action === "remove_page") {
    const index = session.pages.findIndex(page => capture_id && page.capture_id === capture_id);
    if (index < 0) return { ok: false, code: "page_not_found", message: "未找到指定页面。" };
    session.pages.splice(index, 1);
    session.pages.forEach((page, i) => { page.page_index = i + 1; });
    const updated = session.pages.length ? sessions : sessions.filter(item => item !== session);
    await writeJson(sessionsFile(dir), updated);
    return { ...session, removed: capture_id };
  }
  if (action !== "clear") throw new Error("未知会话操作。");
  await writeJson(sessionsFile(dir), sessions.filter(item => item !== session));
  return { session_name, cleared_pages: session.pages.length };
}

async function listCaptures(dir) {
  const folder = join(dir, "captures");
  const entries = await readdir(folder, { withFileTypes: true });
  const captures = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^cap_\d{8}_\d{6}_[a-f0-9]+\.png$/.test(entry.name)) continue;
    const path = join(folder, entry.name);
    const { mtimeMs, size } = await stat(path);
    captures.push({ path, mtimeMs, size });
  }
  return captures.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));
}

export async function captureStats(dir) {
  const captures = await withStateLock(dir, () => listCaptures(dir));
  return {
    count: captures.length,
    total_bytes: captures.reduce((sum, file) => sum + file.size, 0),
    newest: captures[0]?.path ?? null,
  };
}

export async function cleanup(dir, keepLatest, clearSessions = false, newestPath = null) {
  return withStateLock(dir, () => cleanupLocked(dir, keepLatest, clearSessions, newestPath));
}

async function cleanupLocked(dir, keepLatest, clearSessions, newestPath) {
  const sessions = await readSessions(dir);
  const captures = await listCaptures(dir);
  const retained = new Set();
  if (clearSessions) {
    await writeJson(sessionsFile(dir), []);
  } else {
    for (const session of sessions) {
      for (const page of session.pages) retained.add(page.image_path);
    }
  }
  // An in-progress capture takes one of the latest slots even if file timestamps tie.
  if (newestPath) captures.sort((a, b) => Number(b.path === newestPath) - Number(a.path === newestPath));
  let deleted = 0;
  const failures = [];
  for (const file of captures.slice(keepLatest)) {
    if (retained.has(file.path)) continue;
    try {
      await unlink(file.path);
      deleted++;
    } catch (error) {
      failures.push({ path: file.path, code: error.code });
    }
  }
  return { deleted, remaining: captures.length - deleted, cleared_sessions: clearSessions ? sessions.length : 0, failures };
}

export async function commitCapture(dir, original, capture, temp) {
  return withStateLock(dir, async () => {
    const current = await configure(dir);
    const { image_path } = capture;
    await rename(temp, image_path);
    let committed = { page: capture, pages: [] };
    try {
      if (capture.page_session) committed = await appendLocked(dir, capture);
    } catch (error) {
      await rm(image_path, { force: true });
      throw error;
    }
    const { diagnostics } = committed.page;
    if (capture.source_used === "adb" && diagnostics.discovered_endpoint) {
      try {
        await rememberEndpoint(dir, original, current, diagnostics.discovered_endpoint);
      } catch (error) {
        diagnostics.endpoint_save_error = error.message;
      }
    }
    try {
      const { failures } = await cleanupLocked(dir, current.retention_count, false, image_path);
      if (failures.length) diagnostics.retention_failures = failures;
    } catch (error) {
      diagnostics.retention_error = error.message;
    }
    return committed;
  });
}
