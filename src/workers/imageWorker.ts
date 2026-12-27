import type { CleanMode } from '../types/schema';
import { cleanImageBufferWithGuard } from '../utils/imageProcessor';
import { eraseResidualInkInExclusionBoxes, type PixelRect } from '../utils/inkAwareCrop';

export interface CleanAndEraseWorkerRequest {
  id: number;
  type: 'clean_and_erase';
  width: number;
  height: number;
  buffer: ArrayBuffer;
  cleanMode: Exclude<CleanMode, 'original'>;
  cropExclusions?: PixelRect[];
  figureCoreRect?: PixelRect;
}

export interface CleanAndEraseWorkerResponse {
  id: number;
  ok: boolean;
  buffer?: ArrayBuffer;
  erasedPixels?: number;
  fallbackTriggered?: boolean;
  error?: string;
}

export interface EraseResidualInkWorkerRequest {
  id: number;
  type: 'erase_residual_ink';
  width: number;
  height: number;
  buffer: ArrayBuffer;
  cropExclusions: PixelRect[];
  figureCoreRect: PixelRect;
}

export type ImageWorkerRequest =
  | CleanAndEraseWorkerRequest
  | EraseResidualInkWorkerRequest;

const workerScope = self as unknown as {
  onmessage: ((ev: MessageEvent<ImageWorkerRequest>) => void) | null;
  postMessage: (message: CleanAndEraseWorkerResponse, transfer?: Transferable[]) => void;
};

workerScope.onmessage = (ev: MessageEvent<ImageWorkerRequest>) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;

  try {
    const clamped = new Uint8ClampedArray(msg.buffer);
    const imageData = {
      width: msg.width,
      height: msg.height,
      data: clamped,
    };

    let fallbackTriggered = false;
    let erasedPixels = 0;

    if (msg.type === 'clean_and_erase') {
      const report = cleanImageBufferWithGuard(imageData, msg.cleanMode);
      fallbackTriggered = report.fallbackTriggered;
      if (msg.cropExclusions && msg.cropExclusions.length > 0 && msg.figureCoreRect) {
        erasedPixels = eraseResidualInkInExclusionBoxes(
          imageData,
          msg.cropExclusions,
          msg.figureCoreRect,
        );
      }
    } else if (msg.type === 'erase_residual_ink') {
      erasedPixels = eraseResidualInkInExclusionBoxes(
        imageData,
        msg.cropExclusions,
        msg.figureCoreRect,
      );
    }

    const outBuffer = clamped.buffer;
    workerScope.postMessage(
      {
        id: msg.id,
        ok: true,
        buffer: outBuffer,
        erasedPixels,
        fallbackTriggered,
      },
      [outBuffer],
    );
  } catch (err) {
    workerScope.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
