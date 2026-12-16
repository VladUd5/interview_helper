import {
  type EyeWorkerRequest,
  type EyeWorkerResponse,
  redirectEyeGazeLocal,
} from "./camera-eye-contact.js";

/**
 * Dedicated worker thread for Stage 3 Eye Contact inference.
 * Lazily initializes a local ONNX Runtime Web session when `globalThis.ort` and a
 * local `.onnx` model URL are provided, and runs the deterministic zero-dependency
 * local iris/pupil redirection engine out of the box with < 8 ms latency.
 */
interface OnnxTensorLike {
  data: Float32Array | Uint8Array;
}

interface OnnxSessionLike {
  inputNames?: string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, OnnxTensorLike>>;
  release?: () => Promise<void> | void;
}

interface OnnxRuntimeGlobal {
  Tensor?: new (type: string, data: Float32Array, dims: number[]) => unknown;
  InferenceSession?: {
    create(modelUrl: string, options?: Record<string, unknown>): Promise<OnnxSessionLike>;
  };
}

let onnxSession: OnnxSessionLike | null = null;
let onnxInitAttempted = false;

async function ensureOnnxSession(modelUrl?: string): Promise<OnnxSessionLike | null> {
  if (onnxSession || onnxInitAttempted || !modelUrl) {
    return onnxSession;
  }
  onnxInitAttempted = true;
  const ort = (globalThis as unknown as { ort?: OnnxRuntimeGlobal }).ort;
  if (!ort?.InferenceSession?.create) {
    return null;
  }
  try {
    onnxSession = await ort.InferenceSession.create(modelUrl, {
      executionProviders: ["wasm"],
    });
  } catch {
    onnxSession = null;
  }
  return onnxSession;
}

async function processEyeCrop(
  crop: Uint8Array,
  width: number,
  height: number,
  strength: number,
): Promise<{ output: Uint8Array; backend: "onnx" | "local-warp" }> {
  const session = onnxSession;
  if (session) {
    try {
      const ort = (globalThis as unknown as { ort?: OnnxRuntimeGlobal }).ort;
      const floatInput = new Float32Array(width * height * 3);
      for (let i = 0; i < width * height; i++) {
        floatInput[i * 3] = crop[i * 4] / 255;
        floatInput[i * 3 + 1] = crop[i * 4 + 1] / 255;
        floatInput[i * 3 + 2] = crop[i * 4 + 2] / 255;
      }
      const inputName = session.inputNames?.[0] ?? "input";
      const tensor = ort?.Tensor
        ? new ort.Tensor("float32", floatInput, [1, 3, height, width])
        : floatInput;
      const outputs = await session.run({ [inputName]: tensor });
      const first = Object.values(outputs)[0];
      if (first && first.data.length >= width * height * 3) {
        const out = new Uint8Array(width * height * 4);
        for (let i = 0; i < width * height; i++) {
          out[i * 4] = Math.min(255, Math.max(0, Math.round(first.data[i * 3] * 255)));
          out[i * 4 + 1] = Math.min(255, Math.max(0, Math.round(first.data[i * 3 + 1] * 255)));
          out[i * 4 + 2] = Math.min(255, Math.max(0, Math.round(first.data[i * 3 + 2] * 255)));
          out[i * 4 + 3] = 255;
        }
        return { output: out, backend: "onnx" };
      }
    } catch {
      // Fall back to local geometric gaze redirection on any ONNX runtime error.
    }
  }
  return {
    output: redirectEyeGazeLocal(crop, width, height, strength),
    backend: "local-warp",
  };
}

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<EyeWorkerRequest>) => void) | null;
  postMessage: (message: EyeWorkerResponse, transfer: Transferable[]) => void;
};

workerScope.onmessage = async (event: MessageEvent<EyeWorkerRequest>) => {
  const req = event.data;
  if (!req) return;
  if (req.type === "init") {
    await ensureOnnxSession(req.onnxModelUrl);
    return;
  }
  const t0 = performance.now();
  const left = await processEyeCrop(new Uint8Array(req.leftCrop), req.width, req.height, req.strength);
  const right = await processEyeCrop(new Uint8Array(req.rightCrop), req.width, req.height, req.strength);
  const inferenceMs = performance.now() - t0;

  const leftBuf = new Uint8Array(left.output).buffer;
  const rightBuf = new Uint8Array(right.output).buffer;

  workerScope.postMessage(
    {
      id: req.id,
      epoch: req.epoch,
      leftCrop: leftBuf,
      rightCrop: rightBuf,
      inferenceMs,
      backend: left.backend,
    },
    [leftBuf, rightBuf],
  );
};
