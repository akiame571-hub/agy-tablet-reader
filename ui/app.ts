import { App, applyDocumentTheme, applyHostStyleVariables, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";

const app = new App({ name: "tablet-reader", version: "1.1.1" }, {}, { autoResize: false });
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => byId<HTMLInputElement>(id);
const preferences = byId<HTMLFormElement>("preferences");
const image = byId<HTMLImageElement>("image");
const canvas = byId<HTMLCanvasElement>("canvas");
const sourceLabels = { adb: "ADB", rustdesk: "RustDesk", inbox: "收件箱" };
const fields = ["default_source", "adb_endpoint", "adb_mdns_service", "adb_hardware_serial", "adb_serial"] as const;
const checks = ["auto_trim_black_bars", "enhance_contrast", "auto_restore_minimized"] as const;

type Config = Record<typeof fields[number], string | null> & Record<typeof checks[number], boolean>;
type Page = {
  capture_id: string;
  image_path: string;
  width: number;
  height: number;
  captured_at: string;
  source_used: keyof typeof sourceLabels;
  source_file_mtime?: string;
  age_seconds?: number;
  diagnostics: { discovered_endpoint?: string };
};
type Service = { name: string; type: string; endpoint: string };
type State = {
  pages: Page[];
  config: Config;
  rustdesk_windows: { is_session: boolean; state: string }[];
  adb: { available: boolean; devices: { state: string; serial: string }[]; mdns_services: Service[] };
  inbox: { newest: unknown };
};
type Preview = { preview_data_url: string };
type PageList = { pages: Page[] };

let config: Config;
let pages: Page[] = [];
let activeId = "";
let busy = false;
let connected = false;
let attached = 0;
let noticeTimer: number;

function notice(text: string, error = false) {
  const box = byId("notice");
  window.clearTimeout(noticeTimer);
  box.textContent = text;
  box.classList.toggle("error", error);
  box.hidden = false;
  noticeTimer = window.setTimeout(() => { box.hidden = true; }, error ? 5200 : 2400);
}

async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await app.callServerTool({ name, arguments: args });
  const data = result.structuredContent;
  if (result.isError || !data || data.ok === false) {
    const message = result.content.find(block => block.type === "text")?.text;
    throw new Error(String(data?.message || message || "操作失败，请刷新后重试。"));
  }
  return data as T;
}

function updateActions() {
  const capabilities = app.getHostCapabilities();
  byId("context").hidden = !capabilities?.updateModelContext;
  byId("chat").hidden = !capabilities?.message;
  byId("attachment").textContent = attached ? `已附 ${attached} 页` : "";
  for (const button of document.querySelectorAll<HTMLButtonElement>("button")) {
    button.disabled = (busy || !connected) && button.id !== "close";
  }
  for (const id of ["attach", "send", "remove", "clear", "copy"]) {
    byId<HTMLButtonElement>(id).disabled = busy || !pages.length;
  }
  byId<HTMLButtonElement>("settings").disabled = busy || !config;
  byId<HTMLButtonElement>("capture").disabled = busy || !config;
}

async function run(action: () => Promise<void>) {
  if (busy) return;
  busy = true;
  updateActions();
  try {
    await action();
  } catch (error) {
    notice(error instanceof Error ? error.message : "操作失败，请重试。", true);
  } finally {
    busy = false;
    updateActions();
  }
}

function setPopover(open: boolean) {
  preferences.hidden = !open;
  byId("settings").setAttribute("aria-expanded", String(open));
  if (!open) return;
  for (const id of fields) input(id).value = config[id] ?? "";
  for (const id of checks) input(id).checked = config[id];
  input("default_source").focus();
}

function renderStatus(state: State) {
  const parts: string[] = [];
  const online = state.adb.devices.filter(device => device.state === "device");
  const sessions = state.rustdesk_windows.filter(item => item.is_session);
  if (online.length) parts.push(`ADB 在线 ${online.length}`);
  if (state.adb.mdns_services.length) parts.push(`mDNS 发现 ${state.adb.mdns_services.length}`);
  if (sessions.length) parts.push(sessions.every(w => w.state === "minimized") ? "RustDesk 已最小化" : "RustDesk 在线");
  if (state.config.default_source === "inbox") parts.unshift(state.inbox.newest ? "收件箱有图" : "收件箱为空");
  const badge = byId("status");
  badge.textContent = parts.join(" · ") || "未发现在线设备";
  badge.dataset.ready = String(Boolean(online.length || sessions.length || (state.config.default_source === "inbox" && state.inbox.newest)));
  badge.title = online.map(device => device.serial).join("\n");
  renderDevices(state.adb);
}

function renderDevices(adb: State["adb"]) {
  const list = byId("devices");
  list.replaceChildren();
  if (!adb.mdns_services.length) {
    list.textContent = adb.available ? "未发现服务，可手动填写连接地址。"
      : "未找到 adb.exe。请在本机设置环境变量 TABLET_READER_ADB，或直接编辑 ${PLUGIN_DATA}/config.json 中的 adb_path。";
  }
  for (const { name, type, endpoint } of adb.mdns_services) {
    const button = document.createElement("button");
    button.type = "button";
    const info = document.createElement("span");
    const title = document.createElement("strong");
    title.textContent = name;
    info.append(title, type.includes("tls") ? "TLS · " + endpoint : endpoint);
    const pin = document.createElement("span");
    pin.textContent = config.adb_mdns_service === name && config.adb_endpoint === endpoint ? "已固定" : "固定设备";
    button.append(info, pin);
    button.onclick = () => run(async () => {
      const patch = { adb_mdns_service: name, adb_endpoint: endpoint, adb_serial: null };
      const saved = await call<{ config: Config }>("app_configure", patch);
      config = saved.config;
      input("adb_mdns_service").value = name;
      input("adb_endpoint").value = endpoint;
      input("adb_serial").value = "";
      renderDevices(adb);
      notice("已固定 " + name);
    });
    list.append(button);
  }
}

function empty(title: string, hint = "") {
  image.hidden = canvas.hidden = true;
  image.onerror = null;
  image.removeAttribute("src");
  byId("empty").hidden = false;
  byId("empty-title").textContent = title;
  byId("empty-hint").textContent = hint;
}

function displayPreview(url: string, id: string) {
  if (activeId !== id || !url.startsWith("data:image/jpeg;base64,")) return;
  image.onerror = async () => {
    if (id !== activeId) return;
    image.hidden = true;
    try {
      const binary = atob(url.slice(url.indexOf(",") + 1));
      const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
      try {
        if (id !== activeId) return;
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
        canvas.hidden = false;
      } finally {
        bitmap.close();
      }
    } catch {
      if (id === activeId) empty("预览加载失败", "可复制路径查看原图");
    }
  };
  byId("empty").hidden = true;
  image.src = url;
  image.hidden = false;
}

async function showPage(id?: string, preview?: string) {
  const page = pages.find(item => item.capture_id === id) ?? pages.at(-1);
  activeId = page?.capture_id ?? "";
  byId("count").textContent = String(pages.length);
  byId("details").hidden = !page;
  byId("paths").hidden = true;
  const strip = byId("pages");
  strip.replaceChildren();
  pages.forEach((item, index) => {
    const button = document.createElement("button");
    button.textContent = `第 ${index + 1} 页`;
    button.setAttribute("aria-pressed", String(item === page));
    button.onclick = () => run(() => showPage(item.capture_id));
    strip.append(button);
  });
  strip.querySelector("[aria-pressed=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  if (!page) {
    empty("等待抓取手写页", "每翻一页，抓取一次");
    return;
  }
  const time = new Date(page.captured_at).toLocaleString("zh-CN", { hour12: false });
  const age = page.source_used === "inbox" ? ` · 原图距抓取 ${page.age_seconds} 秒` : "";
  byId("metadata").textContent = `${page.width} × ${page.height} · ${sourceLabels[page.source_used]} · ${time}${age}`;
  empty("正在加载预览…");
  try {
    const url = preview ?? (await call<Preview>("app_preview", { capture_id: page.capture_id })).preview_data_url;
    displayPreview(url, page.capture_id);
  } catch (error) {
    empty("预览加载失败", "请刷新队列或复制路径查看原图");
    throw error;
  }
}

async function refresh(refresh_devices: boolean) {
  const state = await call<State>("app_get_state", { refresh_devices, session_name: "sidebar" });
  config = state.config;
  renderStatus(state);
  pages = state.pages;
  await showPage(activeId);
}

byId("capture").onclick = () => run(async () => {
  const button = byId("capture");
  button.setAttribute("aria-busy", "true");
  const label = button.querySelector("span")!;
  label.textContent = "正在抓取…";
  try {
    const page = await call<Page & PageList & Preview>("app_capture", { page_session: "sidebar", include_preview: true });
    pages = page.pages;
    if (page.diagnostics.discovered_endpoint) {
      config.adb_endpoint = page.diagnostics.discovered_endpoint;
      const badge = byId("status");
      badge.textContent = "ADB 在线 · mDNS " + config.adb_endpoint;
      badge.dataset.ready = "true";
      badge.title = config.adb_endpoint;
    }
    await showPage(page.capture_id, page.preview_data_url);
  } finally {
    button.removeAttribute("aria-busy");
    label.textContent = "抓取当前平板";
  }
});

byId("remove").onclick = () => run(async () => {
  const index = pages.findIndex(page => page.capture_id === activeId);
  const result = await call<PageList>("app_session", { action: "remove_page", capture_id: activeId });
  pages = result.pages;
  await showPage(pages[index]?.capture_id);
});
byId("clear").onclick = () => run(async () => {
  await call("app_session", { action: "clear" });
  pages = [];
  await showPage();
});
byId("refresh").onclick = () => run(() => refresh(true));
byId("scan").onclick = () => run(async () => {
  const state = await call<State>("app_get_state", { refresh_devices: true });
  renderStatus(state);
});
byId("settings").onclick = () => setPopover(preferences.hidden);
byId("close").onclick = () => setPopover(false);
document.addEventListener("pointerdown", event => {
  const target = event.target as Node;
  if (!preferences.hidden && !preferences.contains(target) && !byId("settings").contains(target)) setPopover(false);
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !preferences.hidden) {
    setPopover(false);
    byId("settings").focus();
  }
});
preferences.onsubmit = event => {
  event.preventDefault();
  void run(async () => {
    const patch: Partial<Config> = {};
    for (const id of fields) {
      const value = input(id).value.trim() || null;
      if (config[id] !== value) patch[id] = value;
    }
    for (const id of checks) {
      if (config[id] !== input(id).checked) patch[id] = input(id).checked;
    }
    config = (await call<{ config: Config }>("app_configure", patch)).config;
    setPopover(false);
    notice("设置已保存");
    await refresh(false);
  });
};

function promptText(request: string) {
  const paths = pages.map((page, i) => {
    const age = page.source_used === "inbox"
      ? `\n收件箱原图修改时间 ${page.source_file_mtime}，抓取时已过去 ${page.age_seconds} 秒。` : "";
    return `第 ${i + 1} 页 image_path: ${page.image_path}${age}`;
  });
  return [
    "平板手写页已抓取，高清无损 PNG 原图已保存在本地磁盘。",
    "不要读取 tablet-reader 的 SKILL.md，不要调用 tablet_capture 或 tablet_status。",
    '请按页序直接对每个 image_path 调用 read_file，使用 ImageOptions: {"MediaResolution": "high"}。',
    ...paths, request,
  ].join("\n");
}

async function clearContext() {
  const result = await app.updateModelContext({ content: [] });
  if ("isError" in result && result.isError) throw new Error("未能清空已附页面，请重试。");
  attached = 0;
}

byId("attach").onclick = () => run(async () => {
  if (!app.getHostCapabilities()?.updateModelContext) return;
  const result = await app.updateModelContext({
    content: [{
      type: "text",
      text: promptText("请结合我下一条消息的要求处理这些手写页。"),
      _meta: { "com.google.antigravity/ui": {
        label: `平板手写 · ${pages.length} 页`, description: "已截取高清原图，发送后 AI 直接读图",
      } },
    }],
  });
  if ("isError" in result && result.isError) throw new Error("附加失败，请重试。");
  attached = pages.length;
  notice("已附到下一条消息");
});
byId("detach").onclick = () => run(async () => {
  if (!app.getHostCapabilities()?.updateModelContext) return;
  await clearContext();
  notice("已清空附加内容");
});
byId("send").onclick = () => run(async () => {
  const capabilities = app.getHostCapabilities();
  if (!capabilities?.message) return;
  const text = promptText(byId<HTMLSelectElement>("preset").value);
  if (attached && capabilities.updateModelContext) await clearContext();
  const result = await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
  if (result.isError) throw new Error("发送失败，已保留页面队列。");
  notice("已发送给对话");
});
byId("copy").onclick = () => run(async () => {
  const text = pages.map(page => page.image_path).join("\n");
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = byId<HTMLTextAreaElement>("paths");
    area.value = text;
    area.hidden = false;
    area.select();
    if (!document.execCommand("copy")) {
      notice("请按 Ctrl+C 复制已选中的路径");
      return;
    }
    area.hidden = true;
  }
  notice(`已复制 ${pages.length} 个原图路径`);
});

function syncTheme(context?: Partial<McpUiHostContext>) {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
}

app.onhostcontextchanged = syncTheme;
app.ontoolresult = result => {
  if (result.isError) notice("面板打开失败，请刷新后重试。", true);
};
void run(async () => {
  try {
    await app.connect();
    connected = true;
    syncTheme(app.getHostContext());
    await refresh(false);
  } catch (error) {
    byId("status").textContent = connected ? "设备状态读取失败" : "未连接到 Antigravity";
    throw error;
  }
});
