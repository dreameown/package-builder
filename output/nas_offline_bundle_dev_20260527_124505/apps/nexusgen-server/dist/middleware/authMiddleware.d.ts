import { Request, Response, NextFunction } from 'express';
import { JWTPayload } from '../types';
declare global {
    namespace Express {
        interface Request {
            user?: JWTPayload;
        }
    }
}
/**
 * 认证中间件 - 验证 JWT Token
 * 支持两种方式传递 token：
 * 1. Authorization Header: Bearer <token>
 * 2. URL 查询参数: ?token=<token> (用于图片等资源直接访问)
 */
export declare function authMiddleware(req: Request, res: Response, next: NextFunction): void;
export declare function userCapabilities(user?: JWTPayload): Set<string>;
export declare function hasAnyCapability(user: JWTPayload | undefined, required: string[]): boolean;
export declare function requireAnyCapability(required: string[]): (req: Request, res: Response, next: NextFunction) => void;
export declare function requireCapabilityByMethod(policy: Partial<Record<string, string[]>>): (req: Request, res: Response, next: NextFunction) => void;
/**
 * 可选认证中间件 - 如果有 Token 则验证，没有也放行
 */
export declare function optionalAuthMiddleware(req: Request, _res: Response, next: NextFunction): void;
/**
 * 管理员权限中间件 - 必须是管理员才能访问
 */
export declare function adminMiddleware(req: Request, res: Response, next: NextFunction): void;
//# sourceMappingURL=authMiddleware.d.ts.map