# 浏览器精听助手（Browser Listening Helper）

面向 Windows 平台的独立精听提取工具，**Microsoft Edge（B 站）** 与 **Google Chrome（YouTube）** 共用一套 Manifest V3 扩展与一个本地宿主程序。在单个视频页点一下，即可得到可直接导入 **Saydra** 精听的纯原声 `M4A` 音频和整句英文 `SRT` 字幕。

## 目录结构

```text
D:\ListeningHelper\
├── extension\                 # Edge / Chrome 共用 Manifest V3 扩展源码
├── host\                      # Windows 本地宿主与音轨/字幕核心模块（Python）
├── scripts\
│   ├── setup_env.ps1          # 一键部署 D 盘 .venv、官方 yt-dlp.exe 与 deno.exe（含 SHA-256 校验）
│   ├── install_hosts.ps1      # 为 Edge 和 Chrome 注册用户级 Native Messaging 宿主
│   ├── check_env.ps1          # 端到端自检脚本（注册表 + Native Messaging 协议 + 本地依赖）
│   ├── uninstall_hosts.ps1    # 卸载脚本（保留 D:\精听材料 和 D:\pyVideoTrans 共享模型）
│   └── native_host_launcher.cmd
├── tests\                     # 单元测试与异常边界集成测试
├── docs\
│   └── verification-report.md # 完整验收与实测报告
├── requirements.txt
└── .gitignore                 # 已忽略 .venv/、runtime/、data/，可直接提交 GitHub
```

> 所有运行环境、工具、缓存、日志和临时文件都放在 `D:\ListeningHelper`；默认材料保存目录为 `D:\精听材料`（可在弹窗设置中改到其他 D 盘目录）。

---

## 快速安装步骤

### 第一步：准备本地环境并注册宿主（如本机已完成可跳过）

以普通用户身份打开 PowerShell（无需管理员权限）：

```powershell
# 1. 如在新机器首次部署，先安装 .venv、yt-dlp.exe 与 deno.exe 到 D 盘
powershell -ExecutionPolicy Bypass -File D:\ListeningHelper\scripts\setup_env.ps1

# 2. 为 Edge 和 Chrome 注册用户级 Native Messaging 本地宿主
powershell -ExecutionPolicy Bypass -File D:\ListeningHelper\scripts\install_hosts.ps1

# 3. 运行端到端自检
powershell -ExecutionPolicy Bypass -File D:\ListeningHelper\scripts\check_env.ps1
```

### 第二步：在 Edge 和 Chrome 中手动加载扩展

因为 `extension\manifest.json` 内置了固定公钥 `key`，两款浏览器加载后都会自动生成一致的扩展 ID：`ngdeoiaadfkfbfibmjepcamginiocagi`，无需手动抄写 ID。

- **Microsoft Edge（用于 B 站）**
  1. 地址栏打开 `edge://extensions/`
  2. 打开左侧「**开发人员模式**」开关
  3. 点击「**加载解压缩的扩展**」，选择目录：`D:\ListeningHelper\extension`
  4. 建议点击地址栏右侧拼图图标，将「**浏览器精听助手**」固定到工具栏

- **Google Chrome（用于 YouTube）**
  1. 地址栏打开 `chrome://extensions/`
  2. 打开右上角「**开发者模式**」开关
  3. 点击「**加载已解压的扩展程序**」，选择目录：`D:\ListeningHelper\extension`
  4. 建议点击地址栏右侧拼图图标，将「**浏览器精听助手**」固定到工具栏

> 如果你在某些环境下获得了不同的扩展 ID，只需执行：
> `powershell -ExecutionPolicy Bypass -File D:\ListeningHelper\scripts\install_hosts.ps1 -EdgeExtensionId <Edge实际ID> -ChromeExtensionId <Chrome实际ID>`

---

## 日常使用流程

1. 在 Edge 打开 B 站单个点播视频页（支持非第一分 P，如 `?p=2`），或在 Chrome 打开 YouTube 单个点播视频页（自动忽略 `list=` 播放列表参数）。
2. 点击工具栏中的 **浏览器精听助手** 图标（仅首次使用会做一次环境检测，通过后日常秒开）。
3. 核对标题、分 P 与保存目录后，选择以下任一按钮：
   - **下载音频**：仅提取独立音轨并封装/转码为同名 `.m4a`（绝不回退下载视频流）。
   - **下载音频并生成英文字幕**：输出同名 `.m4a` 和 UTF-8 标准整句英文 `.srt`。
4. 处理期间可随时关闭弹窗或切换标签页，任务在本地独立后台进程继续运行；重新打开弹窗即可查看实时进度或取消任务。
5. 完成后点击「**打开文件夹**」，随后在 **Saydra → 英语精听 → 选择本地材料** 中同时导入同名 `.m4a` 和 `.srt` 即可开始精听。

### 字幕与断句说明

- 优先使用来源明确、纯英文且带时间轴的平台人工字幕（YouTube 跳过自动字幕；B 站跳过中英混排双语或 AI 字幕），并按整句规则重排。
- 无合适人工字幕或勾选「**强制本地重新识别**」时，自动调用本机共享的 Faster-Whisper `small.en` 模型（FFmpeg 16 kHz 单声道 PCM 解码，优先 GPU，不可用或显存不足自动回退 CPU INT8）。
- **一条字幕 = 一句完整的话**，不受 19 秒上限截断；自动拼接跨段半句、拆分同段多句发言并保留独立短回答。
- 字幕生成失败时会完整保留已生成的 `.m4a`，点击「**仅重试字幕**」即可免重新下载直接补做。

---

## 隐私与安全边界

- 仅使用最小扩展权限（`activeTab`、`nativeMessaging`、`storage`）。
- **绝不读取浏览器 Cookie、密码或浏览历史**；遇到登录、大会员/付费、地区限制或风控时明确中文提示并停止（如需特殊场景支持，可在设置中手动指定自己导出的 Netscape `cookies.txt` 路径，默认留空）。
- 所有子进程均以参数数组调用，禁止拼接 shell 命令；保存目录强制限定在 D 盘有效子目录。

---

## 卸载方式

```powershell
powershell -ExecutionPolicy Bypass -File D:\ListeningHelper\scripts\uninstall_hosts.ps1
```

卸载脚本仅移除 Edge 和 Chrome 的用户级 Native Messaging 注册表与宿主清单，**安全保留 `D:\精听材料` 已下载材料以及 `D:\pyVideoTrans` 中的共享模型与 FFmpeg**。随后在浏览器扩展页手动移除扩展即可。
