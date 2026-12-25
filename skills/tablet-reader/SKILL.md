---
name: tablet-reader
description: 仅在需要从平板新抓取手写笔记、公式或作业截图，打开平板手写直读侧边栏，或配置、排查 RustDesk、ADB、截图收件箱时使用。侧边栏已提供本地 image_path 时直接高分辨率读图。
---

# 平板手写直读

**先检查用户消息和已附上下文。** 如果其中已有侧边栏提供的一个或多个本地 `image_path`，立即按页序调用 `read_file(image_path, ImageOptions={"MediaResolution": "high"})`，按用户要求处理后结束。跳过以下取图流程，禁止再次抓取或调用 `tablet_status`。收件箱页按附带的原图修改时间和文件年龄说明时效。

用户只要求打开侧边栏时，调用 `open_tablet_reader({})` 即可。用户可在面板中自行抓取、预览、附加或发送多页原图。

先遵守当前工作区的 `AGENTS.md` 和用户指定的作业模式。按其中的 Homework Mode 或 Review Mode 规则控制提示、纠错与完整解答的范围。

## 读取当前页

1. 需要新截图时，调用 `tablet_capture`。默认沿用已保存的来源。用户明确要求实时画面时用 `source="auto"`，指定来源时按其选择。
2. **每次截图成功后，立即调用 `read_file` 打开返回的 `image_path`，始终指定 `ImageOptions: {"MediaResolution": "high"}`。** 逐项核对上下标、指数、分数线、正负号、矩阵行列和括号。模糊处标明疑点，必要时请用户放大或用 `crop` 局部重截，并再次高分辨率读图。
3. 读取收件箱时核对 `source_file_mtime` 和 `age_seconds`，告诉用户所读文件的时间。不可将旧图当作实时画面。

## 连续推导

同一推导每页调用 `tablet_capture` 时传入相同的 `page_session`，可用 `label` 标注题号或步骤。每次确认用户已翻页再截下一页。用 `tablet_session` 的 `action="list"` 查会话，以 `action="get"` 和 `session_name` 取得按 `page_index` 排列的页。复查各页时逐一用上述高分辨率参数读取 `image_path`，按页码指出步骤与衔接问题。仅在用户要求清理时使用 `clear` 或 `tablet_cleanup`。

## 取图失败

先查 `tablet_status` 的窗口、设备和收件箱信息，按错误码处理。

**仅限宿主机用户设置路径。** 模型和 MCP 工具只能查看生效路径。遇到 `python_start_failed`、`adb_not_found` 或 `inbox_empty` 时，请用户自行核对本机的 `${PLUGIN_DATA}/config.json` 或对应环境变量。禁止代用户修改这些路径。配置文件优先，字段缺失或为 `null` 时使用环境变量，更改环境变量后需重启 Antigravity。

- `python_path` 对应 `TABLET_READER_PYTHON`，默认使用 `PATH` 中的 `python`。
- `adb_path` 对应 `TABLET_READER_ADB`，默认自动查找 `adb.exe`。
- `inbox_dir` 对应 `TABLET_READER_INBOX_DIR`，默认使用 `${PLUGIN_DATA}/inbox`。目录和截图文件均不能是符号链接。

设备和截图设置可通过面板或 `tablet_configure` 调整。

- `multiple_rustdesk_windows` 或 `adb_multiple_devices` 时请用户确认目标，用 `hwnd` 或 `device_serial` 重试。
- `adb_mdns_ambiguous` 时展示候选服务名、类型和地址，请用户确认目标。用面板「设置」或 `tablet_configure` 保存 `adb_mdns_service` 和 `adb_endpoint`。若需校验硬件，设置 `adb_hardware_serial`。遇到 `adb_identity_mismatch` 时核对序列号和授权设备。
- `rustdesk_minimized` 时请用户手动恢复，或经用户同意为本次截图传 `auto_restore_minimized=true`。窗口短暂出现，用户接手后由用户控制。
- `no_live_source` 或 `no_rustdesk_window` 时请用户打开 RustDesk 平板会话，检查固定窗口和标题筛选。仅打开启动器无法读到平板。
- `rustdesk_black_frame` 表示 GPU 渲染可能导致黑帧。可请用户检查 RustDesk 硬件加速，或使用无线 ADB。
- 使用 EasyTier 时，请用户先用 Android Platform-Tools 完成无线调试配对和连接，再用 `tablet_configure` 设置 `adb_endpoint`。仅在需要固定传输时设置 `adb_serial`，设为 `null` 可恢复地址自动发现。若组播无法跨网段到达，核对无线调试主页的连接端口。
- 也可请用户将截图放入 `inbox_dir`，明确选择后再用 `source="inbox"`。实时来源失败时禁止自行改读收件箱。
