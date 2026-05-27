"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.THEME_PRESETS = void 0;
exports.getThemePreset = getThemePreset;
exports.THEME_PRESETS = {
    business: {
        name: 'business',
        primaryColor: '0088CC',
        secondaryColor: '003D66',
        accentColor: 'FF6B35',
        backgroundColor: 'FFFFFF',
        textColor: '333333',
        lightTextColor: 'FFFFFF',
        fontFace: 'Noto Sans CJK SC',
        fontFaceCJK: 'Noto Sans CJK SC',
        fontFaceHeading: 'Noto Sans CJK SC',
        fontFaceHeadingCJK: 'Noto Sans CJK SC',
        coverStyle: 'classic',
        contentStyle: 'sidebar',
    },
    tech: {
        name: 'tech',
        primaryColor: '00D4AA',
        secondaryColor: '1A1A2E',
        accentColor: 'FF3366',
        backgroundColor: '0F0F1A',
        textColor: 'E0E0E0',
        lightTextColor: 'FFFFFF',
        fontFace: 'Consolas',
        fontFaceCJK: 'Noto Sans CJK SC',
        fontFaceHeading: 'Noto Sans CJK SC',
        fontFaceHeadingCJK: 'Noto Sans CJK SC',
        coverStyle: 'dark-tech',
        contentStyle: 'topbar',
    },
    warm: {
        name: 'warm',
        primaryColor: 'D4574A',
        secondaryColor: '5C3A21',
        accentColor: '4A9B8E',
        backgroundColor: 'FDF6F0',
        textColor: '3D3D3D',
        lightTextColor: 'FFFFFF',
        fontFace: 'Georgia',
        fontFaceCJK: 'Noto Serif CJK SC',
        fontFaceHeading: 'Noto Serif CJK SC',
        fontFaceHeadingCJK: 'Noto Serif CJK SC',
        coverStyle: 'ink-wash',
        contentStyle: 'clean',
    },
    minimal: {
        name: 'minimal',
        primaryColor: '2C2C2C',
        secondaryColor: '8C8C8C',
        accentColor: 'E8A838',
        backgroundColor: 'FFFFFF',
        textColor: '2C2C2C',
        lightTextColor: 'FFFFFF',
        fontFace: 'Helvetica',
        fontFaceCJK: 'Noto Sans CJK SC',
        fontFaceHeading: 'Noto Sans CJK SC',
        fontFaceHeadingCJK: 'Noto Sans CJK SC',
        coverStyle: 'minimal-clean',
        contentStyle: 'clean',
    },
    bold: {
        name: 'bold',
        primaryColor: '6C5CE7',
        secondaryColor: '00B894',
        accentColor: 'FDCB6E',
        backgroundColor: 'FFFFFF',
        textColor: '2D3436',
        lightTextColor: 'FFFFFF',
        fontFace: 'Trebuchet MS',
        fontFaceCJK: 'Noto Sans CJK SC',
        fontFaceHeading: 'Noto Sans CJK SC',
        fontFaceHeadingCJK: 'Noto Sans CJK SC',
        coverStyle: 'bold-dynamic',
        contentStyle: 'bold',
    },
};
function getThemePreset(presetName, overrides) {
    const base = exports.THEME_PRESETS[presetName || 'business'] || exports.THEME_PRESETS.business;
    const filteredOverrides = {};
    if (overrides) {
        for (const [key, value] of Object.entries(overrides)) {
            if (value !== undefined && value !== '') {
                filteredOverrides[key] = value;
            }
        }
    }
    return { ...base, ...filteredOverrides };
}
//# sourceMappingURL=pptxThemes.js.map