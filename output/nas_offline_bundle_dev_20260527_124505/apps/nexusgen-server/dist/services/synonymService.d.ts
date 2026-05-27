/**
 * 同义词扩展服务。
 *
 * 本地 AMD 部署不默认访问公网模型；在本地同义词服务接入前，只返回原始查询词，
 * 保证搜索能力可用且不会破坏 master 的本地模型主链路。
 */
export declare function generateSynonyms(query: string): Promise<string[]>;
//# sourceMappingURL=synonymService.d.ts.map