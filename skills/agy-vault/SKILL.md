---
name: agy-vault
description: Open the AGY Vault launcher pane for offline plugin backups, same-name plugin hard-switching (including one-click headless switch-and-restart), conflict diagnostics, memory profiling, offline conversation-to-project migration, Gemini API Key / Account Quota BYOK switching via Windows Credential Manager, and standalone maintenance console launch. Use when the user asks to back up plugins offline, switch between same-name plugin variants, switch between Antigravity account quota and Gemini API keys, analyze plugin memory usage, migrate conversations into projects, or launch the Antigravity maintenance console.
---

# AGY Vault · 反重力离线插件维护台

`agy-vault` 提供 Antigravity 侧边栏快速启动面板（内置精简额度与 API Key 快捷切换窗格）与脱离客户端独立运行的离线维护台，支持同名插件硬切换（含无头自动重启）、离线备份/导入/导出、冲突诊断、插件内存分析、离线对话项目迁移、多 Gemini API Key / Google 账户额度无损切换与一键预设切换。

## 打开方式

- 打开侧边栏启动面板：[AGY Vault](sidecar://agy-vault/launcher_pane/)
- 在原生设置中管理插件自身：[AGY Vault](customization://agy-vault)

## 核心原则

1. 如需对正在被 Windows 占用的插件（例如带有 MCP、Sidecar 或二进制文件的插件）进行目录移动或硬切换，引导用户在侧边栏点击 **「退出 Antigravity 并打开离线维护台」**，待客户端安全退出释放文件句柄后再执行硬切换。
2. 所有 `customization://<dir>` 链接必须使用插件安装目录名 `<dir>`（对本工具而言即 `customization://agy-vault`），切勿手改 `~/.gemini/config/config.json` 或调用受限宿主状态写入 RPC。
3. 持久化离线插件备份与非密钥标签元数据统一存放在 `~/.gemini/plugins_backup/agy-vault/`（仅含 `slots/`、`profiles/`、`archives/` 与无明文密钥的 `byok-meta.json`），对话迁移快照存放在 `~/.gemini/plugins_backup/agy-conv-migrator/`（默认 Gzip 压缩保留最近 10 份），所有 Gemini API Key 密钥字节严格保存在 Windows 凭据管理器中（零明文落盘），运行态与启动脚本留在 `~/.gemini/antigravity/plugin_data/agy-vault/`。
