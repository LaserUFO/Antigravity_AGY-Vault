# AGY Vault · 反重力离线插件维护台

> **开发声明**：本插件由 **Google Antigravity** 结合 **Gemini 4 系列模型**（Gemini 4 series models）协作设计与开发完成。  
> **零外部依赖**：纯 Node.js（ESM）+ 原生 Web 技术实现，无需 `npm install` 任何第三方依赖包。

`agy-vault` 是面向 **Google Antigravity（Windows）** 的离线插件备份、同名插件硬切换、冲突诊断、内存分析、对话项目迁移与多 Gemini API Key（BYOK）切换一体化维护插件及独立 Web 维护台。

## 核心功能

- **同名插件槽位与硬切换**：按插件声明名 `plugin.json.name` 自动归类槽位；导入同名的官方原版、本地魔改版或第三方分支时，以原子硬移动在 `~/.gemini/config/plugins/` 与离线备份库之间切换，切换前自动计算 SHA-256 指纹并在检测到本地修改时另存备份，避免覆盖丢失；支持一键无头停用/切换并自动重启 Antigravity。
- **离线导入与全量备份**：支持本地文件夹导入、`.tar.gz` / `.tgz` / `.zip` 压缩包安全导入（内置 Zip-Slip 与符号链接拦截）、兼容导入 `agy-market` 停用库插件，支持一键快照全部激活插件与导出带 `.sha256` 校验的全量备份包。
- **5 层只读冲突诊断**：扫描同名多副本冲突、Windows 符号链接/Junction 失效隐患、MCP 服务键重名、Skill/Subagent 重名覆盖、以及宿主界面增强（CDP / 客户端文件修改）叠加风险，支持一键停泊、隔离重命名（自动重写 `.md` 中的 `sidecar://` 与 `customization://` 引用）和 Junction 实体化。
- **场景预设（Profiles）**：一键保存当前激活插件集合与变体版本为情景预设，快速切换不同工作流。
- **插件内存与负载分析（按需只读采样）**：拆解 Antigravity 主进程 / GPU / Renderer / `language_server.exe` 与插件 Sidecar / 本地 MCP 的 Private 私有内存与 Working Set，结合端口与 `sidecar.log` 三级归属插件（含动态派生的子进程池）、估算规则与技能元数据 Token 开销、对比前后两次采样的 `ΔMB` 增量，并提供**已验证父进程死亡僵尸进程清理**与**已卸载插件 `sidecar_data` 残留缓存清理**（支持宿主退出后回放最后一次运行态快照）。
- **离线对话项目迁移（Route B）**：在独立维护台「对话迁移」页支持只读浏览全部主对话、筛选无项目（`outside-of-project`）及工作区待同步对话、查看底层 SQLite + Protobuf 字段结构、Dry-Run 差异预览、4 种工作区绑定策略（含多目录保留/合并）、自动联动同步子代理对话、写入前自动生成带 SHA-256 校验的 Gzip 压缩快照（默认保留最近 10 份）与一键回滚。
- **额度与多 Gemini API Key 切换（BYOK）+ 无头自动重启**：在侧边栏底部精简窗格与维护台「额度与 Key」页支持在 Google 账户订阅额度与多个 Gemini API Key 槽位之间无损切换；所有密钥字节仅存于 Windows 凭据管理器（`antigravity.byok:gemini_api_key` 与 `agy-vault.byok.slot:*`，白名单隔离不触碰 OAuth 凭据，零明文落盘）；通用无头一次性执行器（`restart-worker.mjs`）同时支持 **BYOK 切 Key 并自动重启** 与 **插件硬切换/停用并自动重启**，并带 `try ... finally` 必重启兜底与跨重启结果回显。

## 环境要求

- **操作系统**：Windows 10 / 11（依赖 Windows 凭据管理器、PowerShell 与 Windows 进程管理工具）
- **运行时**：Node.js `>= 22.5.0`（使用了内置 `node:sqlite` 等原生模块，零外部依赖）
- **宿主软件**：Google Antigravity 桌面端

## 安装方式

### 方式一：下载 Release 压缩包安装（推荐，无需 Git）

1. 前往本仓库 [Releases](https://github.com/LaserUFO/agy-vault/releases) 页面，下载最新版的 `agy-vault-v1.2.0.zip` 并解压到任意临时文件夹。
2. 在解压后的目录中打开终端（PowerShell）运行一键安装脚本：
   ```powershell
   node scripts/install-local.mjs
   ```
   该脚本会将插件以实体文件方式安装到 `~/.gemini/config/plugins/agy-vault/`，并在 `~/.gemini/antigravity/plugin_data/agy-vault/` 生成独立离线维护台启动脚本（`打开AGY-Vault维护台.cmd`）。
3. 也可以直接将解压后的文件夹重命名为 `agy-vault` 并复制到 `~/.gemini/config/plugins/agy-vault/`。

### 方式二：通过 Git 克隆安装

```powershell
git clone https://github.com/LaserUFO/agy-vault.git
cd agy-vault
npm run install:local
```

### 验证插件包合规性

安装或检出后，可使用 Antigravity CLI 验证插件清单与文件结构：

```powershell
agy plugin validate https://github.com/LaserUFO/agy-vault --strict
```

## 常用打开与维护方式

- 在 Antigravity 侧边栏打开：[AGY Vault](sidecar://agy-vault/launcher_pane/)
- 在 Antigravity 原生插件管理中查看：[AGY Vault](customization://agy-vault)
- 脱离 Antigravity 独立打开：双击 `~/.gemini/antigravity/plugin_data/agy-vault/打开AGY-Vault维护台.cmd`（或使用维护台内生成的桌面快捷方式）。

## 数据目录与安全原则

- **离线插件备份库目录**：`~/.gemini/plugins_backup/agy-vault/`（仅存放 `slots/`、`profiles/`、`archives/` 纯备份数据及无明文密钥的 `byok-meta.json` 标签备注，独立于 `~/.gemini/antigravity/plugin_data/`，避免 Antigravity `language_server.exe` 启动垃圾回收误删备份）。
- **对话迁移快照目录**：`~/.gemini/plugins_backup/agy-conv-migrator/`（仅存放 Gzip 压缩的迁移快照，默认保留最近 10 份）。
- **运行态与启动脚本目录**：`~/.gemini/antigravity/plugin_data/agy-vault/`（仅存放 `runtime/`、`staging/`、`journal/`、`settings.json` 与独立启动脚本，不包含持久化备份）。
- **凭据安全边界**：Gemini API Key 密钥字节全程仅保存在 Windows 凭据管理器白名单条目（`antigravity.byok:gemini_api_key` 与 `agy-vault.byok.slot:*`）中，通过 `stdin` 传递并经 SHA-256 回读校验，不触碰 `gemini:antigravity` OAuth 凭据，零明文落盘。
- **独立维护台生命周期**：浏览器页面通过 SSE 心跳与后端联动；所有维护台标签页关闭后约 **45 秒**后台服务会自动退出，也可在维护台顶部点击 **「退出后台服务」** 立即停止。
- **宿主保护与调试端口**：在客户端仍运行期间尝试「退出 Antigravity」前均会弹出确认警告，避免在 AI 模型执行任务或编辑文件过程中误触中断；从维护台重新拉起 Antigravity 时默认携带 `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`（可在设置中自定义或清空），确保依赖 `DevToolsActivePort` 的插件正常挂载。工具本身绝不手改 `~/.gemini/config/config.json`，也不创建 Windows 符号链接。

## 本地开发与测试

仓库已提交预构建的单文件前端页面（`sidecars/launcher_pane/index.html` 与 `src/ui/console/dist.html`），用户下载即可直接运行。如果你修改了源码，可执行以下命令重新构建、测试并覆盖本地安装：

```powershell
npm run build
npm test
npm run install:local
```

## 致谢与开源协议

- 本项目全程使用 **Google Antigravity** 及 **Gemini 4 系列模型** 开发与验证。
- 本项目基于 [MIT License](./LICENSE) 开源。
