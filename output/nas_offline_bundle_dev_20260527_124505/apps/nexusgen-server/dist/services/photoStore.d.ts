export declare function initPhotoStore(): Promise<void>;
export declare const photoQueries: {
    listFavoritePaths: (userId: string, limit: number, offset: number) => Promise<Array<{
        path: string;
    }>>;
    countFavorites: (userId: string) => Promise<number>;
    listAllFavoritePaths: (userId: string) => Promise<Array<{
        path: string;
    }>>;
    favorite: (userId: string, photoPath: string, createdAt: string) => Promise<void>;
    unfavorite: (userId: string, photoPath: string) => Promise<void>;
    listAlbums: (userId: string) => Promise<any[]>;
    createAlbum: (input: {
        id: string;
        userId: string;
        name: string;
        description: string | null;
        eventLabel: string | null;
        createdAt: string;
    }) => Promise<void>;
    findAlbum: (albumId: string, userId: string) => Promise<any>;
    updateAlbum: (albumId: string, userId: string, name: string, description: string | null, eventLabel: string | null, updatedAt: string) => Promise<void>;
    deleteAlbum: (albumId: string, userId: string) => Promise<void>;
    listAlbumItemPaths: (albumId: string, userId: string, limit: number, offset: number) => Promise<Array<{
        path: string;
    }>>;
    countAlbumItems: (albumId: string, userId: string) => Promise<number>;
    addAlbumItem: (albumId: string, userId: string, photoPath: string, addedAt: string) => Promise<void>;
    removeAlbumItem: (albumId: string, userId: string, photoPath: string) => Promise<void>;
    touchAlbum: (albumId: string, userId: string, updatedAt: string) => Promise<void>;
    tagEvent: (userId: string, photoPath: string, eventLabel: string, createdAt: string) => Promise<void>;
    untagEvent: (userId: string, photoPath: string, eventLabel: string) => Promise<void>;
    listEventPaths: (userId: string, eventLabel: string) => Promise<Array<{
        path: string;
    }>>;
    listSearchSeedPaths: (userId: string) => Promise<Array<{
        path: string;
    }>>;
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
    deleteAllForUser: (userId: string) => Promise<void>;
};
//# sourceMappingURL=photoStore.d.ts.map