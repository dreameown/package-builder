import { User, LoginResponse } from '../types';
/**
 * 用户登录：口令校验与 JWT 签发均在 nas-authd（POST /v1/sessions）。
 */
export declare function login(username: string, password: string): Promise<LoginResponse>;
/**
 * 创建用户
 */
export declare function createUser(username: string, password: string, role?: 'admin' | 'user'): Promise<Omit<User, 'passwordHash'>>;
/**
 * 修改密码
 */
export declare function changePassword(userId: string, oldPassword: string, newPassword: string): Promise<void>;
/**
 * 重置密码（管理员）
 */
export declare function resetPassword(userId: string, newPassword: string): Promise<void>;
/**
 * 初始化管理员账户
 */
export declare function initAdminUser(): Promise<void>;
//# sourceMappingURL=authService.d.ts.map