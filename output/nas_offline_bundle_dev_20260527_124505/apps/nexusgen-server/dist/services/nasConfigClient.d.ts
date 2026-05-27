export declare function getNasModuleConfigValue(moduleName: string, field: string): Promise<string | null>;
export declare function getNasConfigValue(key: string): Promise<string | null>;
export declare function warmupNasConfig(keys: string[]): Promise<void>;
/** @deprecated 已由 loadRuntimeConfig 一次性填充；保留空实现以免旧脚本 import 报错 */
export declare function hydrateProcessEnvFromNasConfig(_keys: string[]): Promise<void>;
//# sourceMappingURL=nasConfigClient.d.ts.map