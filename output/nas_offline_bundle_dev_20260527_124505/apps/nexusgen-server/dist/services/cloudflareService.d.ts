interface AppAccessConfig {
    baseDomain: string;
}
interface CloudflareConfig extends AppAccessConfig {
    token: string;
    zoneName: string;
    originIp: string;
}
type EnvLike = Record<string, string | undefined>;
type CloudflareDnsRecord = {
    id: string;
    name: string;
    type: string;
    content: string;
    proxied?: boolean;
};
type ResponseLike = {
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
    text(): Promise<string>;
};
type FetchLike = (input: string, init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
}) => Promise<ResponseLike>;
export declare function buildAppHostname(appId: string, baseDomain: string): string;
export declare function buildAppUrl(appId: string, baseDomain: string): string;
export declare function getAppAccessConfig(env?: EnvLike): AppAccessConfig;
export declare function getCloudflareConfig(env?: EnvLike): CloudflareConfig;
export declare function findZoneIdByName(zoneName: string, config?: CloudflareConfig, fetchImpl?: FetchLike): Promise<string>;
export declare function findDnsRecordByName(zoneId: string, hostname: string, config?: CloudflareConfig, fetchImpl?: FetchLike): Promise<CloudflareDnsRecord | null>;
export declare function createDnsRecord(zoneId: string, hostname: string, ip: string, proxied: boolean, config?: CloudflareConfig, fetchImpl?: FetchLike): Promise<CloudflareDnsRecord>;
export declare function updateDnsRecord(zoneId: string, recordId: string, hostname: string, ip: string, proxied: boolean, config?: CloudflareConfig, fetchImpl?: FetchLike): Promise<CloudflareDnsRecord>;
export declare function syncDnsRecord({ hostname, ip, proxied, config, fetchImpl, }: {
    hostname: string;
    ip: string;
    proxied?: boolean;
    config?: CloudflareConfig;
    fetchImpl?: FetchLike;
}): Promise<{
    action: 'created' | 'updated' | 'unchanged';
    recordId: string;
    hostname: string;
}>;
export {};
//# sourceMappingURL=cloudflareService.d.ts.map