export type NasRuntimeSnapshot = {
    registrySocket: string;
    /** nas-config GET /v1/config 全量扁平键（字符串值） */
    flat: Readonly<Record<string, string>>;
    /** 已解析的模块 JSON（顶层对象） */
    modules: Readonly<Record<string, Record<string, unknown> | null>>;
    derived: {
        nasFileGatewaySocket: string;
        nasFileGatewayBaseUrl: string;
        nasMmGatewaySocket: string;
        nasMmGatewayHttpBase: string;
        nasRunDir: string;
        storagedConfigPath: string;
        listenPort: number;
        nodeEnv: string;
    };
};
export declare function getRuntimeConfig(): NasRuntimeSnapshot;
export declare function getRuntimeConfigOptional(): NasRuntimeSnapshot | null;
export type LoadRuntimeConfigArgs = {
    /** service-registry Unix socket（唯一必需的 bootstrap 路径） */
    registrySocket: string;
};
export declare function loadRuntimeConfig(args: LoadRuntimeConfigArgs): Promise<void>;
/**
 * 读扁平键：优先 nas-config 快照，否则同名环境变量（可在 loadRuntimeConfig 之前调用，例如路由模块顶层的 multer）。
 */
export declare function configString(key: string, defaultValue?: string): string;
/** @deprecated 与 configString 行为相同，保留别名便于语义标注「早期路径」 */
export declare function configStringSafe(key: string, defaultValue?: string): string;
//# sourceMappingURL=runtimeConfig.d.ts.map