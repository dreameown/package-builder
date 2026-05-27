export type FilePolicyVisibilityChangedEvent = {
    event_type: 'file_policy_visibility_changed';
    file_id: string;
    owner_user_id: string;
    is_public: boolean;
    updated_at: number;
};
export declare function filePolicyEventSubject(): string;
export declare function publishFilePolicyVisibilityChanged(evt: FilePolicyVisibilityChangedEvent): Promise<void>;
//# sourceMappingURL=filePolicyEventBus.d.ts.map