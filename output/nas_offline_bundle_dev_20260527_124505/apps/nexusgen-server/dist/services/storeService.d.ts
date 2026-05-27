interface StoreAppDef {
    id: string;
    name: string;
    description: string;
    type: 'docker' | 'ai_model';
    category: string;
    icon: string;
    version: string;
    size: string;
    isOfficial: boolean;
    dockerImage?: string;
    ports?: Record<string, number>;
    volumes?: string[];
    envVars?: Record<string, string>;
    modelProvider?: 'ollama' | 'cloud';
    modelId?: string;
    apiEndpoint?: string;
    parameterSize?: string;
    webPort?: number;
}
interface DockerfileInstallPayload {
    appName?: string;
    dockerfile?: string;
    imageName?: string;
    containerName?: string;
    autoStart?: boolean;
    ports?: Record<string, number>;
    volumes?: string[];
    envVars?: Record<string, string>;
}
export declare const storeService: {
    getApps(filters: {
        type?: string;
        category?: string;
        search?: string;
        userId?: string;
        channel?: string;
        platform?: string;
        clientVersion?: string;
    }): Promise<any[]>;
    getApp(appId: string, userId: string): Promise<any>;
    installApp(appId: string, userId: string, config?: Record<string, unknown>): Promise<{
        success: boolean;
        message: string;
        installId: string;
    }>;
    startApp(appId: string, userId: string): Promise<{
        success: boolean;
        message: string;
    }>;
    stopApp(appId: string, userId: string): Promise<{
        success: boolean;
        message: string;
    }>;
    uninstallApp(appId: string, userId: string): Promise<{
        success: boolean;
        message: string;
    }>;
    getAppLogs(appId: string, userId: string, lines?: number): Promise<string>;
    updateAppConfig(appId: string, userId: string, config: Record<string, unknown>): Promise<{
        success: boolean;
        message: string;
        config: any;
    }>;
    getServiceStatus(): Promise<Record<string, boolean>>;
    installFromDockerfile(userId: string, payload: DockerfileInstallPayload): Promise<{
        success: boolean;
        message: string;
        installId: string;
        appId: string;
        imageName: string;
        containerId?: undefined;
    } | {
        success: boolean;
        message: string;
        installId: string;
        appId: string;
        imageName: string;
        containerId: string;
    }>;
    _pullAndStartDocker(installId: string, app: StoreAppDef, config: Record<string, unknown>, userId: string): Promise<void>;
    _pullOllamaModel(installId: string, app: StoreAppDef): Promise<void>;
    _getDockerImageSizes(images: string[]): Promise<Map<string, string>>;
    _refreshDockerImageSizesInBackground(apps: Array<{
        id: string;
        dockerImage?: string;
    }>): Promise<void>;
    _formatBytes(bytes: number): string;
};
export {};
//# sourceMappingURL=storeService.d.ts.map