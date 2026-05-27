"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.envOr = envOr;
exports.envBool = envBool;
function envOr(name, def) {
    const raw = process.env[name];
    const v = raw === undefined ? '' : String(raw).trim();
    return v ? v : def;
}
function envBool(name, def) {
    const raw = process.env[name];
    if (raw === undefined)
        return def;
    const v = String(raw).trim().toLowerCase();
    if (!v)
        return def;
    return !['0', 'false', 'no', 'off'].includes(v);
}
//# sourceMappingURL=env.js.map