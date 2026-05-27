export declare function initFileTrashStore(): Promise<void>;
export declare const fileTrashQueries: {
    createTrashItem: (input: {
        id: string;
        userId: string;
        originalPath: string;
        trashPath: string;
        deletedAt: string;
        expiresAt: string | null;
        metadataJson: string | null;
    }) => Promise<void>;
    listTrash: (userId: string, limit: number, offset: number) => Promise<any[]>;
    countTrash: (userId: string) => Promise<number>;
    findTrashItem: (id: string, userId: string) => Promise<any>;
    deleteTrashItem: (id: string, userId: string) => Promise<void>;
};
//# sourceMappingURL=fileTrashStore.d.ts.map