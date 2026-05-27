type PortMappingReq = {
    host_port: string;
    container_port: string;
    protocol: 'tcp' | 'udp';
};
type VolumeMountReq = {
    source: string;
    destination: string;
    read_only?: boolean;
};
type CreateContainerReq = {
    name: string;
    image: string;
    ports?: PortMappingReq[];
    volumes?: VolumeMountReq[];
    env?: string[];
    restart?: string;
    labels?: Record<string, string>;
};
type AppCenterApp = {
    name: string;
    image: string;
    ports?: number[];
    volumes?: string[];
    restart?: string;
    enabled: boolean;
};
export declare function pullImage(image: string): Promise<void>;
export declare function createContainer(req: CreateContainerReq): Promise<{
    id: string;
}>;
export declare function startContainer(idOrName: string): Promise<void>;
export declare function stopContainer(idOrName: string): Promise<void>;
export declare function removeContainer(idOrName: string, force?: boolean): Promise<void>;
export declare function removeImage(imageIdOrRef: string, force?: boolean): Promise<void>;
export declare function health(): Promise<boolean>;
export declare function getAppCenterApps(): Promise<{
    apps: AppCenterApp[];
}>;
export declare function putAppCenterApps(payload: {
    apps: AppCenterApp[];
}): Promise<{
    ok: boolean;
    apps: AppCenterApp[];
    warnings?: string[];
}>;
export {};
//# sourceMappingURL=nasSystemdDockerClient.d.ts.map