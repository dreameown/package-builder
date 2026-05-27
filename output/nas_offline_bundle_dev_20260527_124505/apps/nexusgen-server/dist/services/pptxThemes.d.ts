export interface ThemePreset {
    name: string;
    primaryColor: string;
    secondaryColor: string;
    accentColor: string;
    backgroundColor: string;
    textColor: string;
    lightTextColor: string;
    fontFace: string;
    fontFaceCJK: string;
    fontFaceHeading: string;
    fontFaceHeadingCJK: string;
    coverStyle: 'classic' | 'centered' | 'dark-tech' | 'ink-wash' | 'minimal-clean' | 'bold-dynamic';
    contentStyle: 'sidebar' | 'topbar' | 'clean' | 'card' | 'bold';
}
export declare const THEME_PRESETS: Record<string, ThemePreset>;
export declare function getThemePreset(presetName?: string, overrides?: Partial<ThemePreset>): ThemePreset;
//# sourceMappingURL=pptxThemes.d.ts.map