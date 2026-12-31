# GitHub Release v0.5.1 发布草稿（待用户确认后执行）

> **重要提醒**：遵循用户要求，当前尚未推送 Git 远端、尚未创建或覆盖任何 GitHub Release，也未触碰正在使用的 `D:\SaydraLink` 客户端及 `v0.5.0` 旧版本目录。

---

## 拟发布的 Release 标题

`Saydra Link v0.5.1 — 千问实时语音识别、修复 Alt 快捷键与手机远程同步、新增鼠标侧键自定义`

## 拟上传的 Release 资产清单（全部位于 `D:\antigravity_download\saydra-link\v0.5.1\`）

1. `SaydraLink-Setup-0.5.1.exe`（Windows 安装包）
2. `SaydraLink-Setup-0.5.1.exe.blockmap`（Windows 差分更新校验块）
3. `latest.yml`（Windows 自动更新清单）
4. `SaydraLink-Windows-Portable-0.5.1.zip`（Windows 绿色免安装便携包）
5. `SaydraLink-0.5.1-release.apk`（Android 正式包，`versionCode = 7`，兼容老版覆盖升级免扫码）
6. `SaydraLink-0.5.1-debug.apk`（Android 调试包）
7. `android-update.json`（Android 自动更新清单，含精确 SHA-256）
8. `SHA256SUMS.txt`（全部交付包 SHA-256 校验汇总）

---

## 拟填写的 Release Notes 正文

### 本版亮点

1. **新增阿里云百炼千问实时语音识别 (`qwen3-asr-flash-realtime`)**
   - 保留 `fun-asr-realtime` 与 `paraformer-realtime-v2`，严格按官方 Realtime WebSocket 协议独立实现 `qwen3-asr-flash-realtime`（动态字幕修正、尾句完整确认、个人词典与学科热词上下文增强）。
   - 直接复用现有百炼 API Key，保留原有润色模型（如 `qwen3.8-flash`），识别模型与润色模型完全独立；新增备用识别模型、连接耗时测试、3 秒实录识别测试与本地累计次数/时长统计。
   - 手机作为「电脑通用系统麦克风」时继续保持纯音频直通，绝不调用云端识别。
2. **彻底修复 Alt 全局快捷键失效 + 建立电脑⇄手机 10 态远程录音同步**
   - 修复手机麦克风分支误调用 `refuseStart()` 提前复位快捷键状态机的 Bug。
   - 新增独立 `triggerId` 与手机端 `remote.ack` 回执，支持快按快松平滑收尾，手机未连接/模式错误/缺权限/后台受限时电脑端明确提示原因，绝不静默失败，绝不误切蓝牙耳机麦克风。
   - Windows 全局键鼠钩子支持系统休眠唤醒与锁屏解锁自动重建，设置页新增快捷键诊断面板与一键重置按钮。
3. **新增鼠标侧键自定义语音快捷键（免驱动原生 `WH_MOUSE_LL`）**
   - 支持 `鼠标侧键 1 (XButton1)`、`鼠标侧键 2 (XButton2)`、`鼠标中键` 及键鼠组合，支持同功能多快捷键并存。
   - 每条快捷键可独立配置 **按住说话 / 单击切换 / 智能混合（自定义长按时间）** 与 8 种动作，默认拦截浏览器前进/后退，支持按应用生效/禁用、鼠标按键实时测试与一键应用推荐预设（绝不强制覆盖用户原有配置）。

### 升级与兼容性
- 完整保留 `v0.5.0` 的万能剪贴板、学科语音输入模式、Speakmore 三链路架构与 12 项稳定性修复。
- 升级保留 API Key、润色模型、设备配对、历史记录、剪贴板库、词典及原有快捷键配置（自动迁移至新版多绑定结构）；Android 端 `versionCode = 7` 支持直接覆盖旧版，升级后无需重新扫码。

---

## 用户确认后的发布命令参考

```powershell
# 1. 推送本地提交与 tag（仅在用户明确确认后执行）
Set-Location D:\saydra-link
git push origin main
git tag -a v0.5.1 -m "Saydra Link v0.5.1"
git push origin v0.5.1

# 2. 创建 GitHub Release 并上传资产
$dir = 'D:\antigravity_download\saydra-link\v0.5.1'
gh release create v0.5.1 `
  "$dir\SaydraLink-Setup-0.5.1.exe" `
  "$dir\SaydraLink-Setup-0.5.1.exe.blockmap" `
  "$dir\latest.yml" `
  "$dir\SaydraLink-Windows-Portable-0.5.1.zip" `
  "$dir\SaydraLink-0.5.1-release.apk" `
  "$dir\SaydraLink-0.5.1-debug.apk" `
  "$dir\android-update.json" `
  "$dir\SHA256SUMS.txt" `
  --repo wheux/saydra-link `
  --title "Saydra Link v0.5.1 — 千问实时语音识别、修复 Alt 快捷键与新增鼠标侧键" `
  --notes-file "$dir\CHANGELOG-v0.5.1.md"
```
