export declare class OwnedReadChanged extends Error {
}
export declare function ownedReader(configured: string): {
    root: string;
    text: (file: string, max?: number) => string | null;
    names: (dir: string) => string[];
    hasDirectory: (dir: string) => boolean;
    resetBudget(): void;
};
export type OwnedReader = ReturnType<typeof ownedReader>;
