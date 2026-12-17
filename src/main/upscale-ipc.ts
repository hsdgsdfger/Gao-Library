import { ipcMain } from "electron";

import { UPSCALE_ASSETS_CHANNEL } from "../shared/protocol/channels";
import { createPublicError } from "../shared/protocol/errors";
import { upscaleRequestSchema } from "../shared/upscale";
import { upscaleAssets } from "./image-upscale";
import {
  isAuthorizedWindowSender,
  type MainRuntimeContext,
} from "./runtime/runtime-context";

/**
 * 宿主内置图像超分：逐张放大并覆盖原文件，不弹确认。
 * 从 index.ts 拆出为独立注册点，避免上游重构 index.ts 时冲突。
 */
export function registerUpscaleIpc(ctx: MainRuntimeContext): void {
  ipcMain.handle(UPSCALE_ASSETS_CHANNEL, async (event, input: unknown) => {
    if (!isAuthorizedWindowSender(ctx, event.sender)) {
      return { ok: false, error: createPublicError("INTERNAL_ERROR") };
    }
    try {
      const request = upscaleRequestSchema.parse(input);
      const worker = ctx.workerClient;
      if (!worker) throw new Error("Library Worker 尚未就绪。");
      return await upscaleAssets({ worker, request });
    } catch (error) {
      return {
        ok: false,
        error: {
          code: "UPSCALE_FAILED",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });
}
