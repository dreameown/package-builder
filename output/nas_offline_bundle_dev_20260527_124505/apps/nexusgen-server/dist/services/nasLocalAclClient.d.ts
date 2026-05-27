/**
 * nas_all_in_one 本地 ACL 服务（推荐通过 service discovery + unix socket 访问）
 *
 * 服务名约定：nas-local-acl
 * - 由系统的 service-registry 提供 socket 路径解析
 * - socket 上跑的是 HTTP/JSON（与 unixSocketJson 兼容）
 */
export declare function getNasLocalAclSocket(): Promise<string>;
export declare function isNasLocalAclEnabled(): Promise<boolean>;
export declare function nasLocalAclCheck(input: {
    user_name: string;
    path: string;
    required?: number;
}): Promise<{
    ok: boolean;
    mask: number;
    matched_prefix?: string;
}>;
export declare function nasLocalAclProvisionUser(input: {
    pool_id: string;
    user_name: string;
}): Promise<void>;
export declare function nasLocalAclListUserGroups(userName: string): Promise<Array<{
    id: number;
    name: string;
}>>;
export declare function nasLocalAclListRules(input: {
    principal_type: 'user' | 'group';
    principal_name: string;
}): Promise<Array<{
    path_prefix: string;
    mask: number;
}>>;
export declare function nasLocalAclUpsertRule(input: {
    principal_type: 'user' | 'group';
    principal_name: string;
    path_prefix: string;
    mask: number;
}): Promise<void>;
//# sourceMappingURL=nasLocalAclClient.d.ts.map