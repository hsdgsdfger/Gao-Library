import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

import type { WorkerCommand } from '../shared/protocol/requests';
import type { WorkerResult } from '../shared/protocol/responses';
import type { UpscaleModel, UpscaleResult } from '../shared/upscale';

/** NCNN 模型 stem（不含 .bin/.param 后缀）。 */
const MODEL_STEMS: Record<UpscaleModel, string> = {
  standard: 'upscayl-standard-4x',
  'digital-art': 'digital-art-4x',
};

const MIME_TO_FORMAT: Record<string, 'png' | 'jpg' | 'webp'> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

interface WorkerRequester {
  request(command: WorkerCommand): Promise<WorkerResult>;
}

export interface UpscaleAssetsInput {
  libraryId: string;
  assetIds: string[];
  scale: 1 | 2 | 4;
  model: UpscaleModel;
}

/** Upscayl 运行时在安装包里的固定位置（resources/resources/upscayl）。 */
export function upscaylInstallPaths(): { binary: string; models: string } {
  const root = path.join(process.resourcesPath, 'resources', 'upscayl');
  return {
    binary: path.join(root, 'upscayl-bin.exe'),
    models: path.join(root, 'models'),
  };
}

function runUpscayl(input: {
  binary: string;
  models: string;
  modelStem: string;
  inputPath: string;
  outputPath: string;
  format: 'png' | 'jpg' | 'webp';
  scale: 1 | 2 | 4;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = [
      '-i', input.inputPath,
      '-o', input.outputPath,
      '-z', '4',
      '-m', input.models,
      '-n', input.modelStem,
      '-f', input.format,
    ];
    // 模型是 4x 网络：2x 让 Upscayl 直接输出 2x；1x 先出 4x，再由 sharp 缩回原尺寸。
    if (input.scale === 2) args.push('-s', '2');
    const child = spawn(input.binary, args, {
      cwd: input.models,
      windowsHide: true,
      shell: false,
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.once('error', (error) => reject(error));
    child.once('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`Upscayl 退出码 ${code}: ${stderr.slice(-800)}`));
    });
  });
}

/**
 * 逐张放大并覆盖原文件：读原图 → Upscayl → 写回（content.replace）。
 * 不弹确认；单张失败不中断后续，失败项汇总返回。
 */
export async function upscaleAssets(input: {
  worker: WorkerRequester;
  request: UpscaleAssetsInput;
  onProgress?: (done: number, total: number, assetId: string) => void;
}): Promise<UpscaleResult> {
  const { binary, models } = upscaylInstallPaths();
  if (!fs.existsSync(binary)) {
    throw new Error(`找不到 Upscayl 运行时：${binary}`);
  }
  const modelStem = MODEL_STEMS[input.request.model];
  if (!fs.existsSync(path.join(models, `${modelStem}.param`))) {
    throw new Error(`找不到放大模型：${modelStem}`);
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'serpent-upscale-'));
  const failed: Array<{ assetId: string; message: string }> = [];
  let succeeded = 0;

  try {
    for (let index = 0; index < input.request.assetIds.length; index += 1) {
      const assetId = input.request.assetIds[index]!;
      try {
        const read = await input.worker.request({
          type: 'asset.content.read',
          libraryId: input.request.libraryId,
          assetId,
        });
        if (!read.ok) throw new Error(read.error.message);
        if (read.type !== 'asset.content.read') throw new Error('读取内容响应异常');
        if (read.truncated) throw new Error('原文件过大，无法完整读取');

        const format = MIME_TO_FORMAT[(read.mimeType ?? '').toLowerCase()];
        if (!format) throw new Error(`不支持的图片类型：${read.mimeType ?? '未知'}`);

        const inputPath = path.join(workDir, `${randomUUID()}.${format}`);
        const outputPath = path.join(workDir, `${randomUUID()}.${format}`);
        const inputBuffer = Buffer.from(read.dataBase64, 'base64');
        fs.writeFileSync(inputPath, inputBuffer);
        try {
          await runUpscayl({
            binary,
            models,
            modelStem,
            inputPath,
            outputPath,
            format,
            scale: input.request.scale,
          });
          let output = fs.readFileSync(outputPath);
          // 1x：4x 放大后按原图尺寸缩回，等于"同尺寸重修"。
          if (input.request.scale === 1) {
            const meta = await sharp(inputBuffer).metadata();
            if (!meta.width || !meta.height) throw new Error('无法读取原图尺寸');
            output = await sharp(output)
              .resize(meta.width, meta.height, { fit: 'fill' })
              .toFormat(format === 'jpg' ? 'jpeg' : format)
              .toBuffer();
          }
          if (output.length === 0) throw new Error('Upscayl 输出为空');

          const replaced = await input.worker.request({
            type: 'asset.content.replace',
            libraryId: input.request.libraryId,
            assetId,
            dataBase64: output.toString('base64'),
            expectedRevisionId: read.revisionId,
          });
          if (!replaced.ok) throw new Error(replaced.error.message);
          succeeded += 1;
        } finally {
          fs.rmSync(inputPath, { force: true });
          fs.rmSync(outputPath, { force: true });
        }
      } catch (error) {
        failed.push({
          assetId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      input.onProgress?.(index + 1, input.request.assetIds.length, assetId);
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  return {
    ok: true,
    total: input.request.assetIds.length,
    succeeded,
    failed,
  };
}
