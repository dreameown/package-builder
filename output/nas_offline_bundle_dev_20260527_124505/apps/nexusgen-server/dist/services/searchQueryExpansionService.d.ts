export type SearchExpansionScope = 'file' | 'image' | 'video' | 'media';
export interface NormalizeSearchQueryOptions {
    scope?: SearchExpansionScope;
}
export interface ExpandSearchQueriesOptions extends NormalizeSearchQueryOptions {
    limit?: number;
}
export declare function normalizeSearchQuery(query: string, options?: NormalizeSearchQueryOptions): string;
export declare function expandSearchQueries(query: string, options?: ExpandSearchQueriesOptions): string[];
//# sourceMappingURL=searchQueryExpansionService.d.ts.map