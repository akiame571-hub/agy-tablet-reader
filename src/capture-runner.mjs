import { spawn } from "node:child_process";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { environmentPath } from "./config.mjs";

const helperPath = fileURLToPath(new URL("../scripts/capture_helper.py", import.meta.url));
const timeoutMs = 25_000;
const pythonExe = /^(?:python(?:\d+(?:\.\d+)*)?|py)\.exe$/i;

function pythonStartFailed(reason) {
  return {
    ok: false, code: "python_start_failed",
    message: "无法启动 Python。请在本机直接编辑 ${PLUGIN_DATA}/config.json 中的 python_path，" +
      "或设置环境变量 TABLET_READER_PYTHON，或确认 PATH 中能找到 python。原因：" + reason,
  };
}

function stopTree(child) {
  if (!child.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    return;
  }
  const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
  const killer = spawn(taskkill, ["/pid", String(child.pid), "/t", "/f"], {
    shell: false, windowsHide: true, stdio: "ignore", timeout: 2000,
  });
  killer.once("error", () => child.kill());
  killer.once("close", code => { if (code !== 0) child.kill(); });
}

export async function runHelper(command, timeout = timeoutMs) {
  const pythonPath = command.config?.python_path ?? environmentPath(process.env.TABLET_READER_PYTHON) ?? "python";
  const executable = typeof pythonPath === "string" && !pythonPath.includes("\0") ? basename(pythonPath) : "";
  if (!["python", "python3", "py"].includes(executable) && !pythonExe.test(executable)) {
    return pythonStartFailed("仅支持 python、python3、py、python.exe、带版本号的 python.exe 或 py.exe。");
  }
  // Include Python startup in the ADB budget and reserve time for the PNG and JSON.
  const deadline_ms = Date.now() + timeout - 750;
  return new Promise((resolve, reject) => {
    const child = spawn(pythonPath, ["-E", "-s", "-B", "-X", "utf8", helperPath], {
      shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    let failure;
    function abort(code, message) {
      if (failure) return;
      failure = { ok: false, code, message };
      stopTree(child);
    }
    const timer = setTimeout(() => abort("capture_timeout", "截图助手超时，请检查窗口或 ADB 连接。"), timeout);
    child.stdout.setEncoding("utf8").on("data", chunk => {
      if (!failure) stdout += chunk;
      if (stdout.length > 2_000_000) abort("helper_output_too_large", "截图助手返回的数据过大。");
    });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
    child.once("error", error => {
      clearTimeout(timer);
      resolve(pythonStartFailed(error.message));
    });
    // A missing interpreter or abrupt exit can close the input pipe before the write finishes.
    child.stdin.on("error", error => { stderr ||= error.message; });
    child.once("close", code => {
      clearTimeout(timer);
      if (failure) return resolve(failure);
      if (stderr) console.error(stderr);
      try {
        const result = JSON.parse(stdout);
        if (code !== 0 || typeof result?.ok !== "boolean") throw new Error("Invalid helper response");
        resolve(result);
      } catch (error) {
        reject(new Error("Python helper failed (" + code + "): " + (stderr || error.message)));
      }
    });
    child.stdin.end(JSON.stringify({ ...command, deadline_ms }), "utf8");
  });
}

const fallbackReasons = new Set(["rustdesk_minimized", "rustdesk_black_frame", "no_rustdesk_window"]);
const unavailableAdb = new Set(["adb_not_found", "adb_unauthorized", "adb_offline", "adb_unreachable"]);

export async function captureWithPolicy(config, options, output_path, run = runHelper) {
  const requested = options.source ?? config.default_source ?? "auto";
  const restore = options.auto_restore_minimized ?? config.auto_restore_minimized ?? false;
  const deadline = Date.now() + timeoutMs;
  function attempt(source, allowRestore = false, hwnd = options.hwnd) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: false, code: "capture_timeout", message: "截图超时。" };
    return run({
      action: "capture", source, config, output_path, include_preview: options.include_preview,
      options: { ...options, source, hwnd, auto_restore_minimized: allowRestore },
    }, remaining);
  }
  if (requested !== "auto") return attempt(requested, requested === "rustdesk" && restore);

  const desktop = await attempt("rustdesk");
  if (desktop.ok || !fallbackReasons.has(desktop.code)) return desktop;

  const adb = await attempt("adb");
  if (adb.ok) {
    adb.diagnostics = { ...adb.diagnostics, fallback_reason: desktop.code };
    return adb;
  }
  if (!unavailableAdb.has(adb.code) || adb.authorized) {
    return { ...adb, rustdesk: desktop };
  }
  if (desktop.code === "rustdesk_minimized" && restore) {
    // The set of open windows may have changed while ADB was being checked.
    return attempt("rustdesk", true, desktop.window?.hwnd);
  }
  if (desktop.code === "no_rustdesk_window") {
    return {
      ok: false, code: "no_live_source", rustdesk: desktop, adb,
      message: "请打开 RustDesk 平板会话，或在平板上授权无线 ADB 并在设置中填写连接地址。已有截图可显式选择 inbox。",
    };
  }
  return { ...desktop, adb };
}
