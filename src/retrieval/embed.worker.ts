/**
 * Embedding worker: runs transformers.js entirely off the main thread.
 *
 * The model is the MiniLM-L6-v2 ONNX build. Dtype choices are verified
 * against the actual files in the Hugging Face repo
 * (onnx-community/all-MiniLM-L6-v2-ONNX ships model_q4.onnx / model_fp16.onnx /
 * model.onnx — it has NO model_quantized.onnx, so 'q8' would 404).
 * Model weights are fetched from the HF CDN once and cached by the browser;
 * nothing about the DOCUMENT leaves the device — only anonymous model-file
 * downloads.
 */
import { pipeline, env, type FeatureExtractionPipeline } from '@huggingface/transformers'

// Never try to load local model files; fetch from the HF CDN instead.
env.allowLocalModels = false

export const EMBED_MODEL = 'onnx-community/all-MiniLM-L6-v2-ONNX'

/**
 * Verified load attempts, tried in order: q4 (smallest), then fp32
 * (the repo's plain model.onnx). A dtype whose file does not exist in the
 * repo 404s, so the list must only contain dtypes the repo ships.
 */
export const EMBED_ATTEMPTS: Array<{ model: string; dtype?: 'q4' | 'fp32' }> = [
  { model: EMBED_MODEL, dtype: 'q4' },
  { model: EMBED_MODEL }, // no dtype → fp32 model.onnx
]

let extractor: FeatureExtractionPipeline | undefined

async function getExtractor(): Promise<FeatureExtractionPipeline> {
  extractor ??= await (async () => {
    let lastError: unknown
    for (const attempt of EMBED_ATTEMPTS) {
      try {
        return await pipeline('feature-extraction', attempt.model, {
          dtype: attempt.dtype,
        })
      } catch (err) {
        lastError = err
      }
    }
    throw new Error(
      `embedding model failed to load after ${EMBED_ATTEMPTS.length} attempts: ` +
        (lastError instanceof Error ? lastError.message : String(lastError)),
    )
  })()
  return extractor
}

interface EmbedRequest {
  id: number
  texts: string[]
}

interface EmbedResponse {
  id: number
  vectors?: Float32Array[]
  error?: string
}

self.onmessage = async (event: MessageEvent<EmbedRequest>) => {
  const { id, texts } = event.data
  try {
    const extract = await getExtractor()
    const output = await extract(texts, { pooling: 'mean', normalize: true })
    const dims = output.dims as number[]
    const rows = dims.length === 2 ? dims[0] : 1
    const dim = dims[dims.length - 1]
    const data = output.data as Float32Array
    const vectors: Float32Array[] = []
    for (let i = 0; i < rows; i++) {
      vectors.push(data.slice(i * dim, (i + 1) * dim))
    }
    const response: EmbedResponse = { id, vectors }
    self.postMessage(response)
  } catch (err) {
    const response: EmbedResponse = { id, error: err instanceof Error ? err.message : String(err) }
    self.postMessage(response)
  }
}
