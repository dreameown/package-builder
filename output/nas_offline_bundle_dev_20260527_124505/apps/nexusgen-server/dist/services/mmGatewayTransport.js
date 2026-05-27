"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getMmGatewayForSearch = getMmGatewayForSearch;
const runtimeConfig_1 = require("../config/runtimeConfig");
/** 与启动时 loadRuntimeConfig 解析结果一致；勿再读 process.env */
function getMmGatewayForSearch() {
    const d = (0, runtimeConfig_1.getRuntimeConfig)().derived;
    return { socket: d.nasMmGatewaySocket, base: d.nasMmGatewayHttpBase };
}
//# sourceMappingURL=mmGatewayTransport.js.map