import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const whitePage = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAACgAAAAUCAIAAABwJOjsAAAAJUlEQVR4nO3NMQEAAAgDILV/5xljDxRgk0zDVVaxWCwWi8XiigcB4QMlssy/eAAAAABJRU5ErkJggg==",
  "base64",
);

describe("bundled MCP server over stdio", () => {
  const errors = [];
  let dir;
  let client;
  let inbox;

  async function connect() {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve("dist/server.mjs"), "--data-dir", dir],
      cwd: dir,
      env: {
        TABLET_READER_PYTHON: process.env.TABLET_READER_PYTHON || "python",
        TABLET_READER_ADB: join(dir, "missing", "adb.exe"),
        TABLET_READER_INBOX_DIR: inbox,
      },
      stderr: "pipe",
    });
    transport.stderr.on("data", chunk => errors.push(chunk.toString()));
    client = new Client({ name: "tablet-reader-test", version: "1.1.1" });
    client.onerror = error => errors.push(error.message);
    await client.connect(transport);
  }

  async function call(name, args = {}) {
    const response = await client.callTool({ name, arguments: args });
    expect(response.isError, response.content[0].text).toBe(false);
    return response.structuredContent;
  }

  async function panel(name, args = {}) {
    const response = await client.callTool({ name, arguments: args });
    expect(response.content).toEqual([]);
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent?.ok, response.structuredContent?.message).not.toBe(false);
    return response.structuredContent;
  }

  beforeAll(async () => {
    dir = await mkdtemp(resolve("tests", "stdio-"));
    inbox = join(dir, "手写 收件箱");
    await mkdir(inbox);
    await writeFile(join(inbox, "线代.png"), whitePage);
    await connect();
  });

  afterAll(async () => {
    await client?.close();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    expect(errors).toEqual([]);
  });

  it("keeps all five tablet tools and marks all six panel actions app-only", async () => {
    expect(client.getServerVersion()).toEqual({ name: "tablet_reader", version: "1.1.1" });
    const { tools } = await client.listTools();
    expect(tools.filter(tool => tool.name.startsWith("tablet_")).map(tool => tool.name).sort()).toEqual([
      "tablet_capture", "tablet_cleanup", "tablet_configure", "tablet_session", "tablet_status",
    ]);
    const actions = tools.filter(tool => tool.name.startsWith("app_"));
    expect(actions.map(tool => tool.name).sort()).toEqual([
      "app_capture", "app_cleanup", "app_configure", "app_get_state", "app_preview", "app_session",
    ]);
    for (const tool of actions) expect(tool._meta.ui.visibility).toEqual(["app"]);
    expect(tools.find(tool => tool.name === "open_tablet_reader")._meta).toEqual({
      ui: { resourceUri: "ui://tablet-reader/panel.html" },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "平板手写直读" },
          { type: "global", title: "平板手写直读" },
        ],
      },
    });
    const capture = tools.find(tool => tool.name === "tablet_capture");
    expect(capture.inputSchema.properties.source.enum).toEqual(["auto", "rustdesk", "adb", "inbox"]);
    expect(capture.inputSchema.properties.crop.properties.left.minimum).toBe(0);
  });

  it("exposes only the same twelve mutable settings to the model and panel", async () => {
    const { tools } = await client.listTools();
    for (const name of ["tablet_configure", "app_configure"]) {
      const { inputSchema } = tools.find(tool => tool.name === name);
      expect(inputSchema.additionalProperties).toBe(false);
      expect(Object.keys(inputSchema.properties).sort()).toEqual([
        "adb_endpoint", "adb_hardware_serial", "adb_mdns_service", "adb_serial",
        "auto_restore_minimized", "auto_trim_black_bars", "crops", "default_source",
        "enhance_contrast", "retention_count", "rustdesk_pinned_hwnd", "rustdesk_title_filter",
      ]);
    }
  });

  it("opens a lightweight sidebar and reads the self-contained MCP App resource", async () => {
    const uri = "ui://tablet-reader/panel.html";
    const meta = { ui: { prefersBorder: false } };
    const { resources } = await client.listResources();
    expect(resources).toContainEqual(expect.objectContaining({
      name: "tablet-reader-panel", uri, _meta: meta, mimeType: "text/html;profile=mcp-app",
    }));
    const { contents: [resource] } = await client.readResource({ uri });
    expect(resource).toMatchObject({ uri, mimeType: "text/html;profile=mcp-app", _meta: meta });
    expect(resource.text).toBe(await readFile("dist/panel.html", "utf8"));
    expect(Buffer.byteLength(resource.text)).toBeLessThan(500_000);
    expect(resource.text).not.toMatch(/<(?:script\b[^>]*\bsrc|link\b[^>]*\bhref)\s*=/i);
    expect(resource.text).toContain("抓取当前平板");
    expect(await call("open_tablet_reader")).toEqual({ session_name: "sidebar", page_count: 0 });
  });

  it("rejects invalid identities and path traversal from the panel", async () => {
    for (const args of [
      { adb_mdns_service: "x".repeat(129) }, { adb_hardware_serial: "bad;id" },
    ]) {
      const response = await client.callTool({ name: "app_configure", arguments: args });
      expect(response.isError).toBe(true);
    }
    for (const capture_id of ["../config.json", "..\\cap_20260908_122200_ca", "cap_20260908_122200_ca.png",
      "C:\\captures\\cap_20260908_122200_ca", "cap_20260908_122200_ca:stream"]) {
      const response = await client.callTool({ name: "app_preview", arguments: { capture_id } });
      expect(response.isError).toBe(true);
    }
  });

  it("rejects invalid tool arguments before persisting config", async () => {
    for (const args of [
      { adb_endpoint: "192.0.2.1:5555;echo" },
      { crops: { adb: { left: .5, top: .2, right: .5, bottom: .8 } } },
      { retention_count: 0 },
    ]) {
      const response = await client.callTool({ name: "tablet_configure", arguments: args });
      expect(response.isError).toBe(true);
    }
    expect(existsSync(join(dir, "config.json"))).toBe(false);
    expect((await call("tablet_configure")).config).toMatchObject({
      default_source: "auto", retention_count: 50, auto_restore_minimized: false,
      auto_trim_black_bars: true, enhance_contrast: false, inbox_dir: inbox,
    });
  });

  it.each(["tablet_configure", "app_configure"])("%s rejects host paths without changing config.json", async name => {
    const file = join(dir, "config.json");
    const before = JSON.stringify({ python_path: "python", adb_path: join(dir, "adb.exe"), inbox_dir: inbox });
    await writeFile(file, before, { flag: "wx" });
    try {
      for (const key of ["python_path", "adb_path", "inbox_dir"]) {
        for (const args of [{ [key]: join(dir, "other") }, { [key]: null, retention_count: 99 }]) {
          const response = await client.callTool({ name, arguments: args });
          expect(response.isError, key).toBe(true);
          expect(await readFile(file, "utf8")).toBe(before);
        }
      }
    } finally {
      await rm(file, { force: true });
    }
  });

  it("persists partial configuration and returns live status after restart", async () => {
    const full = { left: 0, top: 0, right: 1, bottom: 1 };
    await call("tablet_configure", {
      retention_count: 1, default_source: "inbox", crops: { adb: full },
    });
    const { config } = await call("tablet_configure", { crops: { rustdesk: full } });
    expect(config).toMatchObject({
      inbox_dir: inbox, adb_path: join(dir, "missing", "adb.exe"),
      python_path: process.env.TABLET_READER_PYTHON || "python",
    });
    expect(JSON.parse(await readFile(join(dir, "config.json"), "utf8"))).toEqual({
      retention_count: 1, default_source: "inbox", crops: { rustdesk: full, adb: full },
    });
    await client.close();
    await connect();
    const status = await call("tablet_status");
    expect(status.config).toEqual(config);
    expect(status.rustdesk_windows).toBeInstanceOf(Array);
    expect(status.adb.devices).toBeInstanceOf(Array);
    expect(status.inbox.newest.source_file).toBe(join(inbox, "线代.png"));
    expect(status.capture_stats.count).toBe(0);
  }, 20_000);

  it("returns no_live_source for auto even with a populated default inbox", async () => {
    await call("tablet_configure", { rustdesk_title_filter: "tablet-reader-missing-window-67a63a87" });
    const response = await client.callTool({ name: "tablet_capture", arguments: { source: "auto" } });
    expect(response.isError).toBe(true);
    expect(response.structuredContent).toMatchObject({
      code: "no_live_source",
      rustdesk: { code: "no_rustdesk_window" },
      adb: { code: "adb_not_found" },
    });
    expect(response.structuredContent).not.toHaveProperty("image_path");
  }, 20_000);

  it("serializes simultaneous captures and preserves session files through rolling retention", async () => {
    const page_session = "矩阵推导";
    const captures = await Promise.all(["第一页", "第二页"].map(label => client.callTool({
      name: "tablet_capture", arguments: {
        page_session, label, crop: { left: .25, top: 0, right: .75, bottom: 1 },
      },
    })));
    const pages = captures.map((response, index) => {
      expect(response.isError, response.content[0].text).toBe(false);
      expect(response.content[0].text).toContain('read_file');
      expect(response.content[0].text).toContain('ImageOptions: {"MediaResolution": "high"}');
      const page = response.structuredContent;
      expect(page).toMatchObject({
        page_session, page_index: index + 1, source_used: "inbox", width: 20, height: 20,
        source_file: join(inbox, "线代.png"), diagnostics: { input_width: 40, input_height: 20 },
      });
      expect(page.image_path).toMatch(/cap_\d{8}_\d{6}_[a-f0-9]+\.png$/);
      expect(page.age_seconds).toBeGreaterThanOrEqual(0);
      expect(Date.parse(page.source_file_mtime)).toBeGreaterThan(0);
      expect(Date.parse(page.captured_at)).toBeGreaterThan(0);
      return page;
    });
    const named = await call("tablet_session", { action: "get", session_name: page_session });
    expect(named.pages).toEqual(pages);
    const listed = await call("tablet_session", { action: "list" });
    expect(listed.sessions[0]).toMatchObject({ session_name: page_session, page_count: 2 });

    const first = await call("tablet_capture", { source: "inbox" });
    const last = await call("tablet_capture", { source: "inbox" });
    expect(first.page_index).toBeNull();
    expect(existsSync(first.image_path)).toBe(false);
    expect((await readFile(last.image_path)).subarray(0, 8)).toEqual(whitePage.subarray(0, 8));
    expect((await call("tablet_status")).capture_stats.count).toBe(3);

    const unrelated = join(dir, "captures", "notes.png");
    await writeFile(unrelated, whitePage);
    expect(await call("tablet_cleanup", { keep_latest: 0 })).toMatchObject({ deleted: 1, remaining: 2 });
    for (const page of pages) expect(existsSync(page.image_path)).toBe(true);
    expect(await call("tablet_cleanup", { keep_latest: 0, clear_sessions: true }))
      .toMatchObject({ cleared_sessions: 1, deleted: 2, remaining: 0 });
    expect(existsSync(unrelated)).toBe(true);
    expect((await call("tablet_session", { action: "list" })).sessions).toEqual([]);
  }, 60_000);

  it("clears a named session and surfaces a structured capture error", async () => {
    const page = await call("tablet_capture", { page_session: "单页" });
    expect(await call("tablet_session", { action: "clear", session_name: "单页" })).toMatchObject({ cleared_pages: 1 });
    expect(existsSync(page.image_path)).toBe(true);
    const file = join(dir, "config.json");
    const before = await readFile(file, "utf8");
    try {
      await writeFile(file, JSON.stringify({ ...JSON.parse(before), inbox_dir: join(dir, "empty") }));
      const response = await client.callTool({ name: "tablet_capture", arguments: { source: "inbox" } });
      expect(response.isError).toBe(true);
      expect(response.structuredContent.code).toBe("inbox_empty");
    } finally {
      await writeFile(file, before);
    }
    expect((await call("tablet_cleanup", { keep_latest: 0 })).deleted).toBe(1);
  }, 30_000);

  it("captures the full PNG with a single bounded preview and reopens it by id", async () => {
    const { config } = await panel("app_configure", {
      adb_endpoint: "192.0.2.10:5555", adb_mdns_service: "adb-X", adb_hardware_serial: "X",
    });
    expect(config.adb_mdns_service).toBe("adb-X");
    expect(config.inbox_dir).toBe(inbox);
    const stored = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
    for (const key of ["python_path", "adb_path", "inbox_dir"]) expect(stored).not.toHaveProperty(key);
    const first = await panel("app_capture");
    expect(first).toMatchObject({ page_session: "sidebar", page_index: 1, width: 40, height: 20 });
    expect(first.capture_id).toMatch(/^cap_\d{8}_\d{6}_[a-f0-9]+$/);
    expect(first.pages).toHaveLength(1);
    expect(first.pages[0].capture_id).toBe(first.capture_id);
    expect(first.preview_data_url).toMatch(/^data:image\/jpeg;base64,/);
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(280_000);
    expect((await readFile(first.image_path)).subarray(0, 8)).toEqual(whitePage.subarray(0, 8));
    const preview = await panel("app_preview", { capture_id: first.capture_id });
    expect(preview.preview_data_url).toBe(first.preview_data_url);
    expect(await readFile(join(dir, "sessions.json"), "utf8")).not.toContain("preview_data_url");
    expect(await call("open_tablet_reader")).toEqual({ session_name: "sidebar", page_count: 1 });
    const state = await panel("app_get_state", { refresh_devices: true });
    expect(state.pages).toEqual(first.pages);
    expect(state.adb.mdns_services).toEqual([]);
    expect(state.rustdesk_windows).toBeInstanceOf(Array);
    expect(state.capture_stats.count).toBe(1);
    expect((await panel("app_get_state", { session_name: "other" })).pages).toEqual([]);
    expect(state.config.adb_endpoint).toBe("192.0.2.10:5555");
  }, 30_000);

  it("renumbers the sidebar queue, releases only the removed page and honors include_preview=false", async () => {
    const next = await panel("app_capture", { include_preview: false });
    expect(next).not.toHaveProperty("preview_data_url");
    expect(next.pages).toHaveLength(2);
    const first = next.pages[0];
    const result = await panel("app_session", { action: "remove_page", capture_id: first.capture_id });
    expect(result.pages).toEqual([{ ...next.pages[1], page_index: 1 }]);
    expect((await panel("app_session", { action: "get" })).pages).toEqual(result.pages);
    expect((await panel("app_session", { action: "list" })).sessions[0].page_count).toBe(1);
    expect(await panel("app_cleanup", { keep_latest: 0 })).toMatchObject({ deleted: 1, remaining: 1 });
    expect(existsSync(first.image_path)).toBe(false);
    expect(existsSync(next.image_path)).toBe(true);
    expect(await panel("app_session", { action: "clear" })).toMatchObject({ cleared_pages: 1, pages: [] });
    expect(await panel("app_cleanup", { keep_latest: 0 })).toMatchObject({ deleted: 1, remaining: 0 });
  }, 20_000);
});
