import { mkdir, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { captureId, captureSchema, configSchema, configure, dataDirectory, sessionSchema } from "./config.mjs";
import { captureWithPolicy, runHelper } from "./capture-runner.mjs";
import { capturePath, captureStats, cleanup, commitCapture, manageSessions, resolveCapturePath } from "./sessions.mjs";

const dir = dataDirectory();
await mkdir(join(dir, "captures"), { recursive: true });
const server = new McpServer({ name: "tablet_reader", version: "1.1.0" });
const APP_URI = "ui://tablet-reader/panel.html";
const panelMeta = { ui: { prefersBorder: false } };
const sidebar = "sidebar";
const cleanupSchema = z.strictObject({
  keep_latest: z.int().nonnegative().optional(), clear_sessions: z.boolean().optional(),
});

registerAppResource(server, "tablet-reader-panel", APP_URI, { _meta: panelMeta }, async () => ({
  contents: [{
    uri: APP_URI, mimeType: RESOURCE_MIME_TYPE, _meta: panelMeta,
    text: await readFile(new URL("../dist/panel.html", import.meta.url), "utf8"),
  }],
}));

function result(data, text = JSON.stringify(data)) {
  return { content: [{ type: "text", text }], structuredContent: data, isError: data.ok === false };
}

function appResult(data) {
  return { content: [], structuredContent: data };
}

// Keep the original per-server ordering. Other panes can capture concurrently
// and share only the short mutations protected by .state.lock.
let queue = Promise.resolve();
function register(name, description, inputSchema, handle, _meta) {
  const appOnly = _meta?.ui?.visibility?.includes("app");
  server.registerTool(name, { description, inputSchema, _meta }, args => {
    const job = queue.then(() => handle(args)).catch(error => {
      const data = { ok: false, code: "tablet_reader_error", message: error.message };
      return appOnly ? appResult(data) : result(data);
    });
    queue = job.then(() => undefined);
    return job;
  });
}

function registerPanel(name, description, schema, handle) {
  register(name, description, schema, async args => appResult(await handle(args)),
    { ui: { visibility: ["app"] } });
}

let cached;
async function status(refresh = true) {
  const config = await configure(dir);
  const key = JSON.stringify([config.adb_path, config.python_path, config.inbox_dir]);
  if (refresh || cached?.key !== key || Date.now() - cached.time > 15_000) {
    const live = await runHelper({ action: "status", config });
    cached = { live, key, time: Date.now() };
  }
  return { ...cached.live, config, capture_stats: await captureStats(dir) };
}

async function capture(options, panel = false) {
  const config = await configure(dir);
  const image_path = capturePath(dir);
  const temp = image_path + ".tmp";
  try {
    const response = await captureWithPolicy(config, options, temp);
    if (!response.ok) return response;
    // Only the caller receives a preview. Session files always contain metadata alone.
    const { preview_data_url, preview_width, preview_height, bytes, ...metadata } = response;
    const { page, pages } = await commitCapture(dir, config, {
      ...metadata, image_path, capture_id: basename(image_path, ".png"),
      page_session: options.page_session ?? null,
      page_index: null, label: options.label ?? null,
    }, temp);
    cached = undefined;
    if (!panel) return page;
    return { ...page, pages, preview_data_url, preview_width, preview_height, bytes };
  } finally {
    await rm(temp, { force: true });
  }
}

async function clean({ keep_latest, clear_sessions }) {
  const kept = keep_latest ?? (await configure(dir)).retention_count;
  const summary = await cleanup(dir, kept, clear_sessions);
  return summary.failures.length ? { ...summary, ok: false, code: "cleanup_incomplete" } : summary;
}

register("tablet_configure", "查看或更新设置。无参数时查看，可用 null 取消固定窗口、设备、路径或单个裁剪区域。",
  configSchema, async patch => result({ config: await configure(dir, patch) }));

register("tablet_status", "查看 RustDesk 窗口、ADB 设备和 mDNS 服务、收件箱、配置和截图统计。",
  z.strictObject({}), async () => result(await status()));

register("tablet_capture", "截取平板手写页。auto 仅使用实时来源。成功后必须用 read_file 高分辨率读取 image_path。",
  captureSchema, async options => {
    const page = await capture(options);
    if (!page.ok) return result(page);
    const age = page.source_used === "inbox" ? "，原文件距今 " + page.age_seconds + " 秒" : "";
    return result(page, page.source_used + " " + page.width + "×" + page.height + age + " " + page.image_path +
      '\n请立即调用 read_file 读取 image_path，使用 ImageOptions: {"MediaResolution": "high"}。');
  });

register("tablet_session", "list 列出会话。get、clear 和 remove_page 需指定 session_name，移除单页还需 capture_id。",
  sessionSchema, async args => result(await manageSessions(dir, args)));

register("tablet_cleanup", "按时间保留最新 keep_latest 张截图，默认沿用 retention_count。clear_sessions=true 会先清空全部会话。",
  cleanupSchema, async args => result(await clean(args)));

register("open_tablet_reader", "打开平板手写直读侧边栏面板，抓取、预览并发送手写页。", z.strictObject({}), async () => {
  const session = await manageSessions(dir, { action: "get", session_name: sidebar });
  return result({ session_name: sidebar, page_count: session.pages?.length ?? 0 }, "已打开平板手写直读侧边栏。");
}, {
  ui: { resourceUri: APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "平板手写直读" },
      { type: "global", title: "平板手写直读" },
    ],
  },
});

registerPanel("app_get_state", "读取设备、设置、统计和页面队列。", z.strictObject({
  refresh_devices: z.boolean().optional(),
  session_name: sessionSchema.shape.session_name,
}), async ({ refresh_devices = false, session_name = sidebar }) => {
  const state = await status(refresh_devices);
  const session = await manageSessions(dir, { action: "get", session_name });
  return { ...state, session_name, pages: session.pages ?? [] };
});

registerPanel("app_capture", "抓取原图并加入队列。", captureSchema.extend({
  page_session: captureSchema.shape.page_session.default(sidebar),
  include_preview: z.boolean().default(true),
}), options => capture(options, true));

registerPanel("app_preview", "按截图编号读取预览。", z.strictObject({ capture_id: captureId }), async ({ capture_id }) => {
  const image_path = resolveCapturePath(dir, capture_id);
  return runHelper({ action: "preview", image_path, config: await configure(dir) });
});

registerPanel("app_configure", "更新面板设置。", configSchema.pick({
  default_source: true, adb_endpoint: true, adb_mdns_service: true, adb_hardware_serial: true, adb_serial: true,
  rustdesk_title_filter: true, rustdesk_pinned_hwnd: true, auto_restore_minimized: true,
  auto_trim_black_bars: true, enhance_contrast: true, retention_count: true, crops: true,
}), async patch => ({ config: await configure(dir, patch) }));

registerPanel("app_session", "查看队列、移除一页或清空队列。", sessionSchema, async args => {
  const session_name = args.session_name ?? sidebar;
  const session = await manageSessions(dir, { ...args, session_name });
  if (session.code === "session_not_found" && ["clear", "get"].includes(args.action)) {
    return { session_name, pages: [] };
  }
  return args.action === "clear" ? { ...session, pages: [] } : session;
});

registerPanel("app_cleanup", "清理未受会话保护的截图。", cleanupSchema, clean);

await server.connect(new StdioServerTransport());
