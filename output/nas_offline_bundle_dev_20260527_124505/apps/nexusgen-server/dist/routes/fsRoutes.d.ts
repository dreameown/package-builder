declare const router: import("express-serve-static-core").Router;
export type FsListPagination = {
    page: number;
    limit?: number;
};
export type FsListPage = {
    items: any[];
    total: number;
    page: number;
    limit: number;
};
export declare function parseFsListPagination(query: Record<string, unknown>): FsListPagination;
export declare function listDirEntries(absDir: string, logicalDir: string, pagination?: FsListPagination, options?: {
    includeThumbnailStatus?: boolean;
}): Promise<FsListPage>;
export default router;
//# sourceMappingURL=fsRoutes.d.ts.map