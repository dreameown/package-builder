export declare function compactVisibilityTokens(tokens: string[]): string[];
export declare function resolveRequesterVisibilityTokens(userId: string): Promise<string[]>;
export declare function resolveRequesterReadablePrefixes(userId: string): Promise<string[]>;
export declare function invalidateVisibilityTokenCache(userId?: string): void;
export declare function visibilityTokenResolverStats(): Record<string, unknown>;
export declare function visibilityTokensForFile(input: {
    ownerUserId?: string;
    path?: string;
    isPublic?: boolean;
    extraTokens?: string[];
}): string[];
//# sourceMappingURL=visibilityResolver.d.ts.map