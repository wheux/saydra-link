# Saydra Link v0.5.0 旧版本升级与数据迁移说明

## 一、Windows 端升级说明（从 v0.3.0 / v0.4.x 升级至 v0.5.0）

### 1. 安装版原地升级（保持 D 盘安装位置，保留全部数据）
- **应用内更新**：当发布到 GitHub Releases 后，点击「重启更新」将自动保持您现有的 D 盘安装目录（如 `D:\SaydraLink`），升级完成后自动重启。
- **手动覆盖安装**：先退出正在运行的旧版 Saydra Link（右键托盘 → 退出），运行 `SaydraLink-Setup-0.5.0.exe` 并选择原有安装目录即可。
- **数据保留范围**：`%APPDATA%\SaydraLink\` 下的全部数据均自动原地保留，包括：
  - 历史听写记录与旧版词典（`saydra-link.db`）
  - 已配对手机授权与 TLS 服务端证书（`lan-devices.json`, `lan-cert.json`，**升级后无需重新扫码**）
  - 大模型 API 配置、快捷键与自定义设置（`config.json`，`safeStorage` 密钥自动兼容）
  - 互传记录与接收文件保存目录设置
- `v0.5.0` 新增的万能剪贴板 SQLite 数据库（`clipboard-history.db`）与图片缓存目录（`clipboard-cache\`）会在首次启动时自动创建，不影响任何旧数据。

### 2. 绿色免安装便携版升级
- 便携版通过程序同级 `portable.flag` 将数据存储在同级 `data\` 目录。
- 升级时请将新版 `SaydraLink-Windows-Portable-0.5.0.zip` 解压到新目录，然后**先退出旧版程序**，再把旧版目录下的整个 `data\` 文件夹（含 `Local State`、`saydra-link.db`、`lan-cert.json`、`lan-devices.json`、`config.json`）完整复制到新版目录即可（切勿漏拷 `Local State`，否则 Windows DPAPI `safeStorage` 无法解密旧配置）。

---

## 二、Android 端升级与签名兼容性说明

### 1. 本次交付的 `SaydraLink-0.5.0-release.apk` 签名策略
- **现状核查**：此前已安装在您手机上的 `v0.3.0` ~ `v0.4.2` APK 使用的是本机开发调试密钥（`debug.keystore`，证书 SHA-256 指纹 `9d4bfd2f02f75744ed2122459d66a69481ee94b1ddfd7041505d4372afc64fe3`），且 `versionCode` 从 `v0.4.2` 的 `5` 递增为 `v0.5.0` 的 **`6`**。
- **工程安全修复（风险 1）**：`android/app/build.gradle.kts` 现已彻底禁止未配置 `keystore.properties` 时**静默**回退 Debug 签名——默认执行 `./gradlew assembleRelease` 会直接中止并报错提示，防止误打错签名。
- **老用户无缝覆盖安装方案（本次默认交付）**：为保证您手机上正在使用的 `v0.4.x` 可以**直接覆盖升级而不清空数据、无需重新扫码配对**，本次交付目录中的 `SaydraLink-0.5.0-release.apk` 通过显式兼容开关 `-PallowDebugReleaseSigning=true` 使用与旧版一致的兼容签名构建。直接覆盖安装即可完整保留：
  - 已配对电脑凭据与证书指纹钉扎（`EncryptedSharedPreferences`）
  - 未发送文字草稿与润色偏好
  - 互传历史与本地文件缓存
  - 升级后打开即自动重连电脑，**无需重新扫码**。

### 2. 未来切换「独立正式签名密钥」时的加密迁移流程（零重新扫码）
如果您决定从下一版本起启用您自己独立保存的正式 Release Keystore（`android/keystore.properties`，切勿提交至 Git），Android 系统因签名证书不同不允许直接覆盖旧 APK，请按以下 4 步平滑迁移：
1. **升级前在旧版 App 中导出加密迁移包**：打开手机端 Saydra Link → 顶部「更新与迁移」弹窗 → 输入自定义强口令 → 点击 **「导出加密迁移包」**，将 `.slbackup.json` 保存到手机「下载」目录（文件采用 PBKDF2-HMAC-SHA256 + AES-256-GCM 加密，不含明文 Token）。
2. **卸载旧版签名 APK**（或备份好迁移包后卸载）。
3. **安装新正式签名版 APK**：构建前在 `android/keystore.properties` 配置您的独立 `storeFile` / `storePassword` / `keyAlias` / `keyPassword`，运行 `./gradlew assembleRelease` 构建并安装。
4. **导入迁移包免扫码恢复**：打开新版 App → 点击 **「导入加密迁移包」** → 选择 `.slbackup.json` 并输入同一口令 → 配对电脑、设备 Token、证书指纹、未发草稿与润色设置将自动还原并立即重连电脑。

---

## 三、应用内更新延后机制说明
- Windows 端与 Android 端均会在**语音录音中、电脑通用麦克风供音中、或文件传输进行中**自动延后安装更新，待任务全部结束后再提示重启/确认安装，绝不中断当前操作。
- Android 应用内更新现在强制要求 `android-update.json` 提供合法 64 位 SHA-256 哈希，下载后独立校验通过才允许调起系统安装器。
