# 平板手写直读 · tablet-reader

平板手写直读是一个运行在 Antigravity 侧边栏的 MCP App。点「抓取当前平板」即可预览手写页。每翻一页抓取一次，最后把整段推导一起交给 AI 批改、转写成 LaTeX，或结合上一轮对话继续核对。

- **原图直读**。面板用 JPEG 快速预览，在本机保存无损 PNG。点「附到下一条消息」或「发送批改」后，主对话按页序直接调用原生 `read_file`，每页只需 1 次高分辨率读图，省去每轮读取技能文件、查询工具 schema 和重新截图的步骤。
- **地址变了也能找回设备**。固定平板的 mDNS 服务后，插件会在连接旧地址前先查找新地址。还可以指定硬件序列号，避免热点重新分配旧 IP 后误抓其他设备的画面。
- **侧边栏和对话都能用**。全局面板和对话侧边栏共享多页队列。想直接用自然语言操作时，原有的五个 `tablet_*` 工具也可用。

## 30 秒安装

### 方式 A · 直接克隆（推荐）

准备好 Git、Node.js 和 Python 环境后，在 Windows PowerShell 执行下面一行。仓库已包含 `dist/server.mjs` 和 `dist/panel.html`，克隆后无需执行 `npm install`。

```powershell
git clone https://github.com/akiame571-hub/agy-tablet-reader.git "$env:USERPROFILE\.gemini\config\plugins\tablet-reader"
```

1. 重新加载 Antigravity，在插件管理中确认已启用「平板手写直读」。
2. 点击对话侧边栏的「+」或全局侧边栏中的「平板手写直读」。也可以在对话里说「打开平板手写直读侧边栏」。
3. 选好下文的一种连接方式，打开「设置」选择默认来源，点「保存设置」。点「抓取当前平板」，确认预览、来源和时间与刚才打开的页面一致。

### 方式 B · 从源码构建

需要改代码时，先克隆仓库，再在仓库根目录用 PowerShell 7 或命令提示符执行以下命令。Windows PowerShell 5.1 请将三条命令分行执行。

```sh
npm install && npm run build && npm test
```

构建会生成服务器和面板两个文件。修改 `src/` 或 `ui/` 后，请重新构建并重新加载 Antigravity。

## 环境要求与自检

| 组件 | 要求与用途 | 自检 |
| --- | --- | --- |
| 系统与宿主 | Windows 10 / 11（64 位），已安装 Antigravity | 插件管理中可见「平板手写直读」 |
| Git | 用于克隆仓库 | `git --version` |
| Node.js | 22 或更高版本，Antigravity 可从 `PATH` 找到 `node` | `node -v` |
| Python | 3.10+，推荐 3.11–3.13。所有来源均需 Pillow、NumPy 和 pywin32 | `python --version` |
| Android SDK Platform-Tools | 仅 ADB 方案需要。建议使用最新版，解压到 `C:\platform-tools\` | `C:\platform-tools\adb.exe version` |
| RustDesk | 可选。仅通过远程会话窗口抓图时需要，电脑和平板各安装一份 | 电脑端会话窗口能看到平板画面 |

### 安装并检查 Python 依赖

在 PowerShell 里用同一个 Python 安装依赖并检查导入。第二行输出 `OK` 即可。

```powershell
python -m pip install pillow numpy pywin32
python -c "import PIL, numpy, win32gui; print('OK')"
```

### 仅限本机用户设置的路径（v1.1.1）

**Python 解释器、ADB 可执行文件和截图收件箱目录只能由你在宿主机上设置。** 模型、侧边栏和 MCP 工具可以查看当前生效的路径，不能修改或清除这三项。请直接编辑本机的 `${PLUGIN_DATA}/config.json`，或设置启动 Antigravity 时使用的环境变量。

| 本机配置字段 | 对应环境变量 | 两者均未设置时 |
| --- | --- | --- |
| `python_path` | `TABLET_READER_PYTHON` | 使用 `PATH` 中的 `python` |
| `adb_path` | `TABLET_READER_ADB` | 在 `PATH` 和常用安装目录中查找 `adb.exe` |
| `inbox_dir` | `TABLET_READER_INBOX_DIR` | 使用 `${PLUGIN_DATA}/inbox` |

每项优先读取本机配置文件。字段缺失或为 `null` 时才读取对应环境变量。环境变量会去除首尾空白，空值和含空字符（NUL）的值会被忽略。保存设备或截图设置时，环境变量中的路径不会写入文件。**从旧版升级时**，请先核对文件中已有的三项路径。若希望改用环境变量，请手动删除对应字段或改为 `null`。

例如，在 PowerShell 中保存用户环境变量。请按需选择命令，替换为自己的实际路径，然后完全退出并重新启动 Antigravity。

```powershell
[Environment]::SetEnvironmentVariable("TABLET_READER_PYTHON", "C:\Python312\python.exe", "User")
[Environment]::SetEnvironmentVariable("TABLET_READER_ADB", "C:\Android\platform-tools\adb.exe", "User")
[Environment]::SetEnvironmentVariable("TABLET_READER_INBOX_DIR", "D:\Tablet\Inbox", "User")
```

解释器只接受 `python`、`python3`、`py`，以及文件名为 `python.exe`、`py.exe` 或带数字版本号（如 `python3.12.exe`）的解释器。ADB 文件名必须是 `adb.exe`。用 `python -c "import sys; print(sys.executable)"` 查看当前解释器的完整路径。

如果电脑上装了多个 Python，或依赖只安装在用户目录中，用下面一行模拟截图助手的启动方式。若导入失败，可在虚拟环境里安装依赖，再在本机指定该环境的 `Scripts\python.exe`。

```powershell
python -E -s -c "import PIL, numpy, win32gui; print('OK')"
```

### 安装 ADB

下载 Windows 版 Platform-Tools 并解压，确保文件位于 `C:\platform-tools\adb.exe`，插件会自动发现它。[Google 官方下载页](https://developer.android.com/tools/releases/platform-tools)

首次安装也可以复制下面这一行到 PowerShell。它会下载官方压缩包、解压到 C 盘根目录、显示版本并清理压缩包。若系统限制写入 C 盘根目录，可手动解压到有写入权限的位置。

```powershell
& { $zip = Join-Path $env:TEMP ("platform-tools-" + [guid]::NewGuid() + ".zip"); try { Invoke-WebRequest -UseBasicParsing -Uri "https://dl.google.com/android/repository/platform-tools-latest-windows.zip" -OutFile $zip -ErrorAction Stop; Expand-Archive -LiteralPath $zip -DestinationPath "C:\" -ErrorAction Stop; & "C:\platform-tools\adb.exe" version } finally { Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue } }
```

如果使用其他安装目录，请在本机将 `TABLET_READER_ADB` 或配置文件中的 `adb_path` 指向该目录的 `adb.exe`，并在下文命令中替换对应路径。已加入 `PATH` 时，可直接使用 `adb`。

## 连接平板，四种方式选一种

| 使用场景 | 建议方案 | 默认来源 |
| --- | --- | --- |
| 校园网不稳定，或同一个 Wi-Fi 下的设备互相访问不了 | 电脑移动热点 + ADB | `adb` |
| 电脑和平板分处不同网段 | EasyTier + 无线 ADB | `adb` |
| 已经用 RustDesk 查看平板画面 | RustDesk 窗口直抓 | `rustdesk` |
| 希望自己挑选截图，免开调试权限 | 截图收件箱 | `inbox` |

`auto` 优先尝试 RustDesk 实时会话。窗口关闭、最小化或返回黑帧时，再尝试 ADB。只想从指定平板读图时，建议直接选 `adb`。

### 方案一 · 电脑移动热点 + ADB（最推荐）

让平板直接连电脑发出的 Wi-Fi，截图流量走两台设备之间的局域网，可绕开校园网的 AP 隔离和不稳定的公共 Wi-Fi。

1. 电脑打开「设置 → 网络和 Internet → 移动热点」，通过 Wi-Fi 共享连接，设置热点名称和密码。建议关闭「节能」，避免热点在空闲时自动关闭。
2. 平板连接该热点，开启「自动连接」。如果地址经常变化，可在**这个热点**的隐私设置中将「使用随机 MAC」改为「使用设备 MAC」，让热点更容易识别同一台平板。
3. 在平板「设置 → 关于平板」中连续点按「版本号」约 7 次，按提示开启开发者选项。接下来任选 1A 或 1B。

下文的 `TABLET001`、`adb-TABLET001` 和 `192.0.2.20` 都是示例。请以自己的平板、热点已连接设备列表和 ADB 实际输出为准。尖括号内的地址和端口需要整体替换。

#### 方法 1A · 短接 USB，切到固定 5555 端口

适合手边有 USB 数据线、希望日常无线使用的人。完成首次授权后，切换到无线模式通常只需插线约 5 秒，以命令返回的状态为准。

1. 在平板「开发者选项」打开「USB 调试」。用支持传输数据的线连接电脑，解锁平板，在授权弹窗中确认这台电脑。
2. 先运行第一条命令。确认目标平板所在行的状态是 `device`，再运行第二条。看到 `restarting in TCP mode port: 5555` 后拔掉 USB 线。

```powershell
C:\platform-tools\adb.exe devices -l
C:\platform-tools\adb.exe tcpip 5555
```

3. 等几秒，查看平板广播的服务名和连接地址。

```powershell
C:\platform-tools\adb.exe mdns services
```

示例输出中，第一列是服务名，第三列是当前连接地址。

```text
List of discovered mdns services
adb-TABLET001    _adb._tcp.    192.0.2.20:5555
```

4. 打开侧边栏「设置 → 扫描」，找到对应服务，点「固定设备」。将默认来源设为 ADB，保存后抓取一页。若扫描列表为空，可在热点的已连接设备中查看平板 IPv4，手动填写 `IP:5555`，再试一次。
5. 以后热点分配了新 IP，插件会优先通过 mDNS 查找同一设备，成功保存截图后更新连接地址。部分平板重启后会关闭 5555 监听。此时插回已授权的 USB 线，等约 2 秒，确认设备显示 `device`，保持连线即可通过 USB 回退抓图。要恢复无线模式，再执行一次 `tcpip 5555` 后拔线。

请在自己控制的热点上使用 5555 模式。想使用 Android 自带的加密无线调试，可选下面的 1B。

#### 方法 1B · 纯无线配对（Android 11+）

1. 在「开发者选项 → 无线调试」开启无线调试，允许当前热点。点「使用配对码配对设备」，保持弹窗打开。
2. 使用**配对弹窗**显示的 IP 和配对端口，在电脑运行第一条命令，按提示输入六位配对码。
3. 返回**无线调试主页**，查看「IP 地址和端口」。用这里的连接端口运行第二条命令，再检查设备列表。两个端口通常不同。

```powershell
C:\platform-tools\adb.exe pair <ip>:<pairing-port>
C:\platform-tools\adb.exe connect <ip>:<connect-port>
C:\platform-tools\adb.exe devices -l
```

4. 确认状态为 `device`。在侧边栏「设置 → 扫描 → 固定设备」中选中对应的 TLS 连接服务，保存 ADB 来源并抓取。无线调试重启后，连接端口可能改变，可重新扫描。

#### 怎样固定正确的设备

| 字段 | 何时填写 |
| --- | --- |
| `adb_mdns_service` | 点「固定设备」会保存服务实例名，例如 `adb-TABLET001`。TLS 连接服务允许匹配带随机后缀的实例。 |
| `adb_endpoint` | 「固定设备」同时保存当前地址，例如 `192.0.2.20:5555`。也可手填 IPv4 或主机名加端口。 |
| `adb_hardware_serial` | 想进一步核验身份时，填平板的真实硬件序列号。无线连接会读取 `ro.serialno` 比对，USB 回退也要匹配。 |
| `adb_serial` | 仅在需要锁定 `adb devices -l` 第一列的精确传输标识时使用。希望自动换地址或回退 USB 时，请留空。点「固定设备」会清除此项。 |

插件优先使用指定的在线设备，再查找匹配服务名或硬件序列号的 mDNS 广播。遇到多个匹配地址会返回候选列表，请核对服务名和连接端口。扫描只使用 `_adb._tcp` 和 `_adb-tls-connect._tcp`，跳过配对服务和 IPv6 地址。

### 方案二 · EasyTier 虚拟局域网 + 无线 ADB

1. 将电脑和平板加入同一 EasyTier 网络，在客户端确认双方在线，记下**平板的虚拟 IPv4**。确认平板允许通过虚拟网卡访问无线调试端口。
2. 在平板打开无线调试配对弹窗。用虚拟 IP 和弹窗中的配对端口配对，再用无线调试主页的连接端口连接。已配对的电脑可直接连接。

```powershell
C:\platform-tools\adb.exe pair <tablet-easytier-ip>:<pairing-port>
C:\platform-tools\adb.exe connect <tablet-easytier-ip>:<connect-port>
C:\platform-tools\adb.exe devices -l
```

3. 跨网段时 mDNS 组播可能无法到达。确认 `device` 后，在「设置」里将来源设为 ADB，手动把 `adb_endpoint` 填成 `虚拟IP:连接端口`。如果从热点方案切换过来，请核对并清除不再使用的服务名和固定传输标识。
4. 如果能看到对端却连不上，运行 `Test-NetConnection <tablet-easytier-ip> -Port <connect-port>`。若 `TcpTestSucceeded` 为 `False`，先检查虚拟网络路由、访问规则和当前连接端口。

### 方案三 · RustDesk 窗口直抓

1. 在 Android 端打开 RustDesk，点击「共享屏幕」或「启动服务」，允许系统的屏幕共享请求。
2. 从电脑连接平板。保持显示手写内容的远程会话窗口打开。侧边栏选择 `rustdesk` 并抓取。窗口被遮挡时仍可尝试抓取。
3. 若有多个会话，让助手调用 `tablet_status({})` 查看 `rustdesk_windows`。用 `rustdesk_title_filter` 保存标题子串，或用 `rustdesk_pinned_hwnd` 指定窗口句柄。窗口重开后可传 `null` 解除旧绑定。
4. 默认保留最小化状态，避免抢焦点。可手动恢复窗口，或在设置中勾选「允许临时恢复最小化的 RustDesk 窗口」（`auto_restore_minimized`）。如果抓到黑帧，先恢复并显示窗口，再尝试关闭 RustDesk 的硬件加速、重连会话或改用 ADB。

### 方案四 · 截图收件箱（inbox）

1. 通过 `tablet_status({})` 查看 `inbox.directory`。默认位置是 `${PLUGIN_DATA}/inbox`，首次使用可自行创建该目录。要使用已有的同步文件夹，请在本机设置 `TABLET_READER_INBOX_DIR` 或直接编辑配置文件中的 `inbox_dir`。
2. 将平板截图保存或同步到该目录。支持 PNG、JPG、JPEG 和 WebP。请选择真实目录，插件会拒绝符号链接目录并跳过符号链接文件。确认同步完成后，在侧边栏选择「截图收件箱」并保存。
3. 点「抓取当前平板」。插件按**文件修改时间**选最新一张，显示原图距抓取时的秒数。每翻一页先保存新截图，再点击抓取。原文件时间和年龄会随页面路径一起交给助手。

## 侧边栏与多页推导

例如你有三页矩阵推导，想找出最早出现的符号错误。

1. 打开第一页，点「抓取当前平板」。核对分辨率、来源和时间，再翻页抓取后两页。点「第 1 页」「第 2 页」等页码可回看，抓错了就点「删除此页」。
2. 需要自定义问题时，点「附到下一条消息」，然后输入「只检查第 2 页到第 3 页的变形，指出第一处错误，先别给完整解答」。附加的是点击时的队列快照。增删页面后可再次附加来替换快照，或点「清空已附」。
3. 想直接提交时，选择「批改步骤（指出第一处错误）」「转写为 LaTeX」或「结合上下文继续核对」，点「发送批改」。面板会先清空之前附加的内容，避免重复发送。发送失败时队列仍会保留。
4. 全局视图也能点「复制路径」，将按页序排列的原图路径粘贴到目标对话。附加和发送按钮按宿主能力显示。两个视图共享 `sidebar` 会话，切换视图后点「刷新」同步页面。

预览使用最长边 960 像素的 JPEG，读图使用保存到磁盘的 PNG。助手按页调用 `read_file(image_path, ImageOptions={"MediaResolution": "high"})`。如果笔迹较浅，可在「设置」中开启「增强对比度」。默认先裁除边缘黑条，再应用自定义裁剪。

### 对话工具与自定义裁剪

下面是给 Antigravity 助手的工具调用示例。日常使用也可以直接说「把这一页加入线代作业，和前两页一起检查」。

| 工具 | 用法 |
| --- | --- |
| `open_tablet_reader({})` | 打开平板手写直读侧边栏。 |
| `tablet_capture` | 抓一页。可传 `source`、`crop`、`page_session` 和 `label`，成功后读取返回的 `image_path`。 |
| `tablet_status({})` | 查看 ADB 设备、mDNS 服务、RustDesk 窗口、收件箱和截图统计。 |
| `tablet_configure` | 空参数查看设置。仅可保存设备和截图设置，可用 `null` 取消固定窗口、设备或单个裁剪区域。可执行文件路径和收件箱目录只读。 |
| `tablet_session` | `list` 列出会话，`get` 按名称读队列，`remove_page` 按 `capture_id` 移除单页，`clear` 清空指定会话。 |
| `tablet_cleanup` | 用 `keep_latest` 指定保留数。`clear_sessions: true` 会先清空所有会话。 |

例如，只读页面中间 80% 的宽度并增强对比度，可让助手按下面的参数调用 `tablet_capture`。坐标以去黑边后的左上角为原点，范围为 0 到 1。要长期使用同一裁剪区域，可通过 `tablet_configure` 存到 `crops.adb` 或 `crops.rustdesk`。

```json
{
  "source": "adb",
  "crop": { "left": 0.1, "top": 0, "right": 0.9, "bottom": 1 },
  "enhance_contrast": true,
  "page_session": "线代作业",
  "label": "第 2 页"
}
```

## 常见报错与调试

先让助手调用 `tablet_status({})`，核对 `config.default_source`、`adb.path`、`adb.devices`、`adb.mdns_services`、`rustdesk_windows` 和 `inbox.newest`。如果 `auto` 返回 `no_live_source`，展开其中的 `rustdesk` 和 `adb` 字段，分别检查失败原因。

使用 ADB 时，在 PowerShell 依次运行下面两条命令。`adb devices -l` 显示当前连接及授权状态，`adb mdns services` 显示局域网广播。只有广播记录时，还需要完成授权和连接。

```powershell
C:\platform-tools\adb.exe devices -l
C:\platform-tools\adb.exe mdns services
```

| 报错 | 排查与处理 |
| --- | --- |
| `adb_not_found` | 检查 `adb.exe version` 能否运行，核对 `tablet_status` 中的 `adb.path`。在本机修正配置文件中的 `adb_path` 或环境变量 `TABLET_READER_ADB`，清除两处设置可恢复自动查找。 |
| `adb_unreachable` | 核对热点或虚拟网络、当前 IP 和连接端口。运行 `adb connect <ip>:<connect-port>`，再检查设备是否为 `device`。 |
| `adb_unauthorized` | 解锁平板并允许这台电脑调试。无线调试可在已配对设备中移除旧记录，再按 1B 配对。 |
| `adb_offline` | 确认平板仍连在同一网络。重新开关无线调试，查新端口，再连接和刷新。 |
| `adb_mdns_ambiguous` | 比对 `candidates` 中的服务名、类型、端口。重新扫描并固定目标，多个传输同时存在时可用 `adb_serial` 精确指定。 |
| `adb_identity_mismatch` | 检查热点是否重新分配了 IP，对照平板实际序列号和 `adb_hardware_serial`。换设备后更新绑定。 |
| `rustdesk_minimized` | 手动恢复远程会话窗口，或开启 `auto_restore_minimized` 后重试。 |
| `rustdesk_black_frame` | 查看电脑端能否正常显示画面，检查 Android 屏幕共享授权，再尝试关闭 GPU 硬件加速并重连。 |
| `python_start_failed` | 用 `Get-Command python` 检查路径。在本机修正配置文件中的 `python_path` 或环境变量 `TABLET_READER_PYTHON`，重启 Antigravity 后再做 Python 导入自检。 |
| `inbox_empty` | 核对本机配置文件中的 `inbox_dir` 或环境变量 `TABLET_READER_INBOX_DIR`、文件格式和同步进度。将截图文件直接放在收件箱目录的第一层，避免使用符号链接。 |

### 运行完整本地测试

按上文安装 Python 依赖，在仓库根目录执行以下命令。Node 测试会启动打包后的 MCP 服务器，因此先构建。

```powershell
npm install
npm run build
python -m unittest discover -s tests -v
npm test
```

## 安全与隐私

- **ADB 命令受限**。插件仅允许下列六种固定调用，用于枚举、连接、核验身份和截图。唯一允许的 `shell` 子命令是读取 `ro.serialno`，无法执行任意 shell。上文的 `pair` 和 `tcpip` 由你在电脑上手动执行。
- **本机保存**。个人设置写入 `${PLUGIN_DATA}/config.json`，队列写入 `${PLUGIN_DATA}/sessions.json`，PNG 保存在 `${PLUGIN_DATA}/captures/`。Antigravity 单独管理数据目录，日常使用不会把个人配置和截图写到插件仓库。附加或发送时，助手会依据本地路径读取所选原图。
- **保留与清理**。默认保留最新 50 张截图和所有会话仍在引用的原图。「删除此页」和「清空队列」会解除相应会话保护，后续可用 `tablet_cleanup` 清理文件。
- **明确来源**。`auto` 只尝试实时画面。只有显式选择 `inbox` 才会读取收件箱，实时连接失败时绝不会静默用旧图替代。无线设备匹配失败时，只有经过 USB 验证且符合已配置硬件序列号的设备才可回退。

```text
adb devices -l
adb mdns services
adb connect <host:port>
adb -s <serial> shell getprop ro.serialno
adb -s <serial> exec-out screencap -p
adb -d get-serialno
```

## 许可

本项目采用 [MIT 许可证](LICENSE)。
