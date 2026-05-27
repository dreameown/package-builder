import { JWTPayload } from '../types';
/**
 * 仅从 service-registry -> nas-authd 拉取 /v1/jwks；签发方与密钥只在 authd。
 * JWT issuer / JWKS 刷新间隔从 nas-config 读取。
 */
export declare function initNasAuthdJwtVerification(): Promise<void>;
/** 手动/定时刷新 JWKS */
export declare function refreshNasAuthdJwksCache(): Promise<void>;
export declare function scheduleNasAuthdJwksRefresh(): void;
export declare function verifyNasAuthdAccessToken(token: string): JWTPayload | null;
//# sourceMappingURL=nasAuthdJwt.d.ts.map