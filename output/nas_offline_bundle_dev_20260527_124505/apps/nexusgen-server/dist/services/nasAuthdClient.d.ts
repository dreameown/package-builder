export interface NasAuthdVerifyResponse {
    ok: boolean;
    user_id?: string;
    role?: string;
    capabilities?: string[];
    error?: string;
}
export interface NasAuthdUserInfoResponse {
    user_id: string;
    email?: string;
    role: string;
    capabilities?: string[];
    disabled?: boolean;
}
export interface NasAuthdListUsersResponse {
    users: NasAuthdUserInfoResponse[];
    total: number;
}
/** POST /v1/sessions — 由 nas-authd 验密并签发 RS256 access_token */
export interface NasAuthdSessionUser {
    id: string;
    username: string;
    role: string;
    capabilities?: string[];
    createdAt: string;
    updatedAt: string;
    isActive: boolean;
}
export interface NasAuthdSessionResponse {
    access_token: string;
    token_type: string;
    expires_in: number;
    user?: NasAuthdSessionUser;
}
export declare function getNasAuthdSocket(): Promise<string>;
export declare function isNasAuthdEnabled(): Promise<boolean>;
/** 仅验密（如 WebDAV），仍走 nas-authd，由其对上游 password-auth 代理 /v1/users/verify */
export declare function nasAuthdVerifyByEmail(email: string, password: string): Promise<NasAuthdVerifyResponse>;
/**
 * 登录会话：由 nas-authd 验密并签发 JWT（本服务不再签发）。
 */
export declare function nasAuthdCreateSession(email: string, password: string): Promise<NasAuthdSessionResponse>;
export declare function nasAuthdUserInfo(userId: string): Promise<NasAuthdUserInfoResponse>;
export declare function nasAuthdListUsers(q?: string): Promise<NasAuthdListUsersResponse>;
export declare function nasAuthdJson<T = any>(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs?: number, headers?: Record<string, string>): Promise<T>;
export declare function nasAuthdUpsertUser(input: {
    user_id: string;
    email?: string;
    password: string;
    role?: string;
    capabilities?: string[];
    disabled?: boolean;
}): Promise<{
    status: string;
    user_id: string;
}>;
export declare function nasAuthdPatchUser(input: {
    user_id: string;
    email?: string;
    role?: string;
    capabilities?: string[];
    disabled?: boolean;
}): Promise<{
    status: string;
    user_id: string;
}>;
export declare function nasAuthdDeleteUser(userId: string): Promise<{
    status: string;
    user_id: string;
}>;
//# sourceMappingURL=nasAuthdClient.d.ts.map