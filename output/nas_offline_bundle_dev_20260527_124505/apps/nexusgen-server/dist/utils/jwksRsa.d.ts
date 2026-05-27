export type RsaJwksCache = Map<string, string>;
/**
 * 将 nas-authd 返回的 JWKS 转为 kid -> PEM(spki) 映射（仅 RSA / RS256）。
 */
export declare function parseJwksToPemByKid(body: unknown): RsaJwksCache;
//# sourceMappingURL=jwksRsa.d.ts.map