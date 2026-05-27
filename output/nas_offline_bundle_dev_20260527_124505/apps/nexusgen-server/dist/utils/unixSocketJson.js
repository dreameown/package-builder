"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.unixSocketJson = unixSocketJson;
const http = __importStar(require("node:http"));
async function unixSocketJson({ socketPath, method, path, headers, body, timeoutMs = 10000, }) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
        const req = http.request({
            socketPath,
            method,
            path,
            headers: {
                ...(headers || {}),
                ...(payload
                    ? {
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(payload),
                    }
                    : {}),
            },
        }, (res) => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => (raw += chunk));
            res.on('end', () => {
                const status = res.statusCode ?? 0;
                if (!raw) {
                    resolve({ status, data: null, rawText: '' });
                    return;
                }
                try {
                    resolve({ status, data: JSON.parse(raw), rawText: raw });
                }
                catch {
                    resolve({ status, data: null, rawText: raw });
                }
            });
        });
        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error(`unix socket request timeout after ${timeoutMs}ms`));
        });
        req.on('error', reject);
        if (payload)
            req.write(payload);
        req.end();
    });
}
//# sourceMappingURL=unixSocketJson.js.map