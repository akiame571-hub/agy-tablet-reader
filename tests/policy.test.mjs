import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { captureWithPolicy, runHelper } from "../src/capture-runner.mjs";
import { dataDirectory, mutableConfigSchema } from "../src/config.mjs";

vi.mock("node:child_process", { spy: true });

const fail = code => ({ ok: false, code });
const success = source_used => ({ ok: true, source_used, diagnostics: {} });

function route(responses, options = {}, config = {}) {
  const calls = [];
  const run = vi.fn(async command => {
    calls.push([command.source, command.options.auto_restore_minimized]);
    return responses.shift();
  });
  return captureWithPolicy(config, options, "unused.tmp", run).then(result => ({ calls, result }));
}

describe("live-source policy", () => {
  it("shares a 25-second deadline across the RustDesk check and ADB fallback", async () => {
    let now = 10_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const run = vi.fn(async ({ source }) => {
        now += 1500;
        return source === "rustdesk" ? fail("no_rustdesk_window") : success("adb");
      });
      await captureWithPolicy({}, {}, "unused.tmp", run);
      expect(run.mock.calls.map(([, timeout]) => timeout)).toEqual([25_000, 23_500]);
    } finally {
      clock.mockRestore();
    }
  });

  it("prefers a unique visible or occluded RustDesk session", async () => {
    const { calls, result } = await route([success("rustdesk")], { auto_restore_minimized: true });
    expect(calls).toEqual([["rustdesk", false]]);
    expect(result.source_used).toBe("rustdesk");
  });

  it.each(["rustdesk_minimized", "rustdesk_black_frame", "no_rustdesk_window"])(
    "falls back to authorized ADB for %s without restoring", async code => {
      const { calls, result } = await route([fail(code), success("adb")], {}, { auto_restore_minimized: true });
      expect(calls).toEqual([["rustdesk", false], ["adb", false]]);
      expect(result).toMatchObject({ source_used: "adb", diagnostics: { fallback_reason: code } });
    });

  it("restores only after ADB is unavailable and restore is enabled", async () => {
    const { calls, result } = await route([
      fail("rustdesk_minimized"), fail("adb_unauthorized"), success("rustdesk"),
    ], { auto_restore_minimized: true });
    expect(calls).toEqual([["rustdesk", false], ["adb", false], ["rustdesk", true]]);
    expect(result.ok).toBe(true);
  });

  it("honors an explicit restore opt-out over the saved setting", async () => {
    const { calls, result } = await route([fail("rustdesk_minimized"), fail("adb_offline")],
      { auto_restore_minimized: false }, { auto_restore_minimized: true });
    expect(calls).toHaveLength(2);
    expect(result).toMatchObject({ code: "rustdesk_minimized", adb: { code: "adb_offline" } });
  });

  it("pins the original minimized window during the ADB check", async () => {
    const run = vi.fn()
      .mockResolvedValueOnce({ ...fail("rustdesk_minimized"), window: { hwnd: 103 } })
      .mockResolvedValueOnce(fail("adb_not_found"))
      .mockResolvedValueOnce(success("rustdesk"));
    await captureWithPolicy({ auto_restore_minimized: true }, {}, "unused.tmp", run);
    expect(run.mock.calls[2][0].options).toMatchObject({ hwnd: 103, auto_restore_minimized: true });
  });

  it("never substitutes an inbox image when auto has no live source", async () => {
    const { calls, result } = await route([fail("no_rustdesk_window"), fail("adb_not_found")],
      { source: "auto" }, { default_source: "inbox" });
    expect(calls).toEqual([["rustdesk", false], ["adb", false]]);
    expect(result.code).toBe("no_live_source");
  });

  it("preserves black-frame diagnostics when no device is available", async () => {
    const { result } = await route([fail("rustdesk_black_frame"), fail("adb_unreachable")]);
    expect(result.code).toBe("rustdesk_black_frame");
  });

  it("returns candidates instead of guessing a window or device", async () => {
    const { calls, result } = await route([fail("multiple_rustdesk_windows")]);
    expect(calls).toHaveLength(1);
    expect(result.code).toBe("multiple_rustdesk_windows");
    const multiple = await route([fail("rustdesk_minimized"), fail("adb_multiple_devices")],
      { auto_restore_minimized: true });
    expect(multiple.result.code).toBe("adb_multiple_devices");
  });

  it("uses inbox only on explicit selection or configured default", async () => {
    for (const [options, config] of [[{ source: "inbox" }, {}], [{}, { default_source: "inbox" }]]) {
      const { calls } = await route([success("inbox")], options, config);
      expect(calls).toEqual([["inbox", false]]);
    }
  });

  it("reports a helper deadline without leaving the interpreter running", async () => {
    const config = { inbox_dir: ".", adb_path: resolve("tests", "missing", "adb.exe") };
    const result = await runHelper({ action: "status", config }, 1);
    expect(result.code).toBe("capture_timeout");
  });

  it("rejects non-Python executables from either host setting before spawning", async () => {
    spawn.mockClear().mockImplementation(() => { throw new Error("Unexpected process launch"); });
    vi.stubEnv("TABLET_READER_PYTHON", resolve("tests", "evil.exe"));
    try {
      for (const python_path of [undefined, "cmd.exe", "powershell.exe", "python.bat", "py3.exe",
        "python3..2.exe", "python.exe.cmd", resolve("tests", "evil.exe"), "invalid\0python.exe"]) {
        const result = await runHelper({ action: "status", config: { python_path } });
        expect(result).toMatchObject({ ok: false, code: "python_start_failed" });
        expect(result.message).toContain("TABLET_READER_PYTHON");
        expect(result.message).not.toContain("tablet_configure");
      }
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      spawn.mockReset();
      vi.unstubAllEnvs();
    }
  });

  it("accepts only supported Python command names and versioned Windows filenames", async () => {
    for (const name of ["python", "python3", "py", "python.exe", "PY.EXE", "python312.exe", "Python3.12.exe"]) {
      const python_path = resolve("tests", "missing", name);
      spawn.mockClear();
      const result = await runHelper({ action: "status", config: { python_path } });
      expect(spawn).toHaveBeenCalledExactlyOnceWith(python_path, expect.any(Array), expect.objectContaining({ shell: false }));
      expect(result.code).toBe("python_start_failed");
    }
  });

  it("prioritizes the configured interpreter over the environment and explains startup failures", async () => {
    const fromEnv = resolve("tests", "missing-env", "python.exe");
    const fromConfig = resolve("tests", "missing-config", "python.exe");
    vi.stubEnv("TABLET_READER_PYTHON", " " + fromEnv + " ");
    try {
      for (const [config, expected] of [[{}, fromEnv], [{ python_path: fromConfig }, fromConfig]]) {
        const result = await runHelper({ action: "status", config });
        expect(result.code).toBe("python_start_failed");
        expect(result.message).toContain(expected);
        expect(result.message).not.toContain("tablet_configure");
        expect(result.message).toContain("${PLUGIN_DATA}/config.json");
        expect(result.message).toContain("TABLET_READER_PYTHON");
        expect(result.message).toContain("PATH");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("configuration validation", () => {
  it("resolves data directory by CLI, environment, then home", () => {
    expect(dataDirectory(["--data-dir", "one"], { PLUGIN_DATA: "two" })).toBe(resolve("one"));
    expect(dataDirectory([], { PLUGIN_DATA: "two" })).toBe(resolve("two"));
    expect(dataDirectory([], {})).toBe(join(homedir(), ".gemini", "antigravity", "plugin_data", "tablet-reader"));
  });

  it("rejects invalid endpoints including metacharacters, port ranges, labels and IPs", () => {
    for (const adb_endpoint of [
      "pad:0", "pad:65536", "host:4\n", "host:20 && whoami", "-x:1", "1.2.3.999:5555", "pad..lan:1",
      "host:80|id", "hello", "user@host:80", "host:32;dir", "pad:80/path",
    ]) {
      expect(mutableConfigSchema.safeParse({ adb_endpoint }).success, adb_endpoint).toBe(false);
    }
    for (const adb_endpoint of ["pad-1.local:65535", "192.0.2.4:37029"]) {
      expect(mutableConfigSchema.safeParse({ adb_endpoint }).success).toBe(true);
    }
  });

  it("validates crop ordering and bounds", () => {
    const full = { left: 0, right: 1, top: 0, bottom: 1 };
    expect(mutableConfigSchema.safeParse({ crops: { adb: full } }).success).toBe(true);
    for (const invalid of [{ top: -1 }, { right: 2 }, { bottom: 0 }, { left: 1 }]) {
      expect(mutableConfigSchema.safeParse({ crops: { rustdesk: { ...full, ...invalid } } }).success).toBe(false);
    }
  });
});
