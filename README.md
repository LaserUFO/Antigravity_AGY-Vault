# AGY Vault · 反重力离线插件维护台

面向 **Google Antigravity（Windows）** 的离线插件管理与维护工具，提供**侧边栏快捷面板**与**独立离线 Web 维护台**双入口，基于原生 Node.js 实现，零外部依赖。

> 本项目由 **Google Antigravity** 结合 **Gemini 4 系列模型**（Gemini 4 series models）协作开发。

## 核心功能

- **同名插件槽位与无损切换**  
  按插件名称自动归类官方版、本地修改版与第三方变体，支持离线备份与原子切换；切换前自动校验文件指纹以保护本地修改，并支持一键切换或停用插件后自动重启 Antigravity。
- **离线导入、全量备份与场景预设**  
  支持从本地文件夹或 `.zip` / `.tar.gz` 压缩包安全导入插件，一键备份全部已启用插件并导出带 SHA-256 校验的归档包；可将常用插件组合保存为**场景预设（Profiles）**，按工作流快速切换。
- **插件冲突诊断与修复**  
  一键扫描同名多副本、符号链接异常、MCP 服务键重名、Skill / Subagent 名称覆盖及界面增强类插件叠加风险，提供停用、隔离重命名（自动修正内部引用）和链接实体化等快捷修复。
- **内存与负载分析**  
  按需采样 Antigravity 主程序与各插件进程的内存占用，支持前后对比增量变化、估算插件规则与技能开销，并可清理残留孤儿进程及已卸载插件缓存。
- **离线对话项目迁移**  
  脱离客户端批量管理历史对话：支持筛选未归属项目或工作区不同步的对话、配置多目录工作区绑定策略、自动同步子代理对话、迁移前预览变更、自动生成压缩快照并支持一键回滚。
- **账户额度与 Gemini API Key 切换（BYOK）**  
  在侧边栏和独立维护台均可一键切换 Google 账户订阅额度与多个 Gemini API Key 槽位，并自动重启生效；所有密钥均托管于 Windows 凭据管理器，不以明文落盘。

## 运行环境

- **操作系统**：Windows 10 / 11
- **Node.js**：`>= 22.5.0`（零第三方依赖，无需 `npm install`）
- **宿主软件**：Google Antigravity 桌面端

## 安装方式

### 方式一：下载 Release 压缩包（推荐）

1. 前往 [Releases](https://github.com/LaserUFO/Antigravity_AGY-Vault/releases) 下载最新版本的压缩包并解压到任意目录。
2. 在解压后的目录中打开 PowerShell 运行安装脚本：
   ```powershell
   node scripts/install-local.mjs
   ```
   脚本会将插件安装至 `~/.gemini/config/plugins/agy-vault/`，并自动生成独立维护台启动脚本。
3. 也可直接将解压出的 `agy-vault` 目录手动复制到 `~/.gemini/config/plugins/agy-vault/`。

### 方式二：通过 Git 克隆安装

```powershell
git clone https://github.com/LaserUFO/Antigravity_AGY-Vault.git
cd Antigravity_AGY-Vault
npm run install:local
```

## 使用方式

- **侧边栏面板**：安装后在 Antigravity 插件管理中启用 **AGY Vault**，即可从侧边栏查看插件槽位状态、快速切换账户额度 / API Key，或一键拉起完整维护台。
- **独立离线维护台**：在侧边栏点击「打开维护台」，或在退出 Antigravity 后双击 `~/.gemini/antigravity/plugin_data/agy-vault/打开AGY-Vault维护台.cmd`（亦可在维护台内生成桌面快捷方式）。

## 数据目录与安全说明

| 目录 | 说明 |
| --- | --- |
| `~/.gemini/plugins_backup/agy-vault/` | 离线插件备份、场景预设、导出归档及无密钥标签配置 |
| `~/.gemini/plugins_backup/agy-conv-migrator/` | 对话迁移前的自动压缩快照（默认保留最近 10 份） |
| `~/.gemini/antigravity/plugin_data/agy-vault/` | 运行时临时文件、界面设置与独立维护台启动脚本 |

- **密钥安全**：Gemini API Key 仅保存于 Windows 凭据管理器中（独立条目隔离，不触碰 Antigravity 的 OAuth 登录凭据），备份目录仅存储名称与备注，零明文落盘。
- **数据隔离**：插件备份与对话快照独立存放在 `~/.gemini/plugins_backup/`，与运行缓存分离，降低误删风险。
- **非侵入式设计**：不修改 Antigravity 核心配置文件 `config.json`，不创建 Windows 符号链接；所有维护台页面关闭约 45 秒后后台服务自动退出，也可手动一键停止。

## 本地开发

下载源码即可直接安装运行；如需修改前端或后端代码，可使用以下命令构建、测试并更新本地安装：

```powershell
npm run build
npm test
npm run install:local
agy plugin validate . --strict
```

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
