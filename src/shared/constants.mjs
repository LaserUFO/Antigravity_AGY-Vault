// Shared constants & capability metadata for AGY Vault (`src/shared/constants.mjs`).

export const PLUGIN_ID = 'agy-vault';
export const SIDECAR_ID = 'launcher_pane';
export const PLUGIN_DISPLAY_NAME = 'AGY Vault · 反重力离线插件维护台';
export const PLUGIN_VERSION = '1.2.0';
export const SIDECAR_URI = `sidecar://${PLUGIN_ID}/${SIDECAR_ID}/`;
export const CUSTOMIZATION_URI = `customization://${PLUGIN_ID}`;

export const GZIP_MIN_BYTES = 1024;
export const MAX_TARBALL_BYTES = 256 * 1024 * 1024;

export const OUTSIDE_PROJECT_ID = 'outside-of-project';
export const CLI_DEFAULT_PROJECT_ID = 'default-cli-project';
export const CONV_BACKUP_RETENTION_DEFAULT = 10;

export const BYOK_ACTIVE_CRED_TARGET = 'antigravity.byok:gemini_api_key';
export const BYOK_ACTIVE_CRED_USER = 'gemini_api_key';
export const BYOK_ACTIVE_CRED_TYPE = 1; // CRED_TYPE_GENERIC
export const BYOK_ACTIVE_CRED_PERSIST = 2; // CRED_PERSIST_LOCAL_MACHINE
export const BYOK_SLOT_CRED_PREFIX = 'agy-vault.byok.slot:';
export const BYOK_MAX_LABEL_LEN = 60;
export const BYOK_MIN_KEY_LEN = 10;
export const BYOK_MAX_KEY_LEN = 512;

export const LOCK_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
export const MOVE_FALLBACK_CODES = new Set(['EXDEV', 'EBUSY', 'EPERM', 'EACCES', 'EEXIST', 'ENOTEMPTY']);
export const RETIRED_BINARY_RE = /\.old\.\d{10,}$/;

export const PLUGIN_JSON_ALLOWED_KEYS = new Set([
  'name',
  'displayName',
  'description',
  'version',
  'logo',
  'author',
  'homepage',
  'repository',
  'suggestedPrompts',
  'disabled',
]);

export const CAPABILITY_BADGE_META = Object.freeze({
  'declarative-only': {
    id: 'declarative-only',
    icon: '🟢',
    labelZh: '纯声明式技能',
    labelEn: 'Declarative Skill',
  },
  'global-rules': {
    id: 'global-rules',
    icon: '🔵',
    labelZh: '常驻规则',
    labelEn: 'Global Rules',
  },
  'sidecar-ui': {
    id: 'sidecar-ui',
    icon: '🟣',
    labelZh: 'Sidebar 侧边栏',
    labelEn: 'Sidebar Panel',
  },
  'mcp-stdio': {
    id: 'mcp-stdio',
    icon: '🟠',
    labelZh: '本地 MCP 进程',
    labelEn: 'Local MCP',
  },
  'mcp-remote': {
    id: 'mcp-remote',
    icon: '🌐',
    labelZh: '远程 MCP 服务',
    labelEn: 'Remote MCP',
  },
  'lifecycle-hooks': {
    id: 'lifecycle-hooks',
    icon: '🔶',
    labelZh: '生命周期钩子',
    labelEn: 'Lifecycle Hooks',
  },
  'host-enhancement': {
    id: 'host-enhancement',
    icon: '💡',
    labelZh: '宿主界面增强',
    labelEn: 'Host Enhancement',
  },
});
