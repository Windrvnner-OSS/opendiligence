// The worker owns both Wasm instances and their memory for one read. No models are downloaded at runtime.
import { PDFiumLibrary } from "@hyzyla/pdfium"
// @ts-ignore Bun embeds static file imports in the compiled service.
import renderer from "@hyzyla/pdfium/pdfium.wasm" with { type: "file" }
// @ts-ignore Bundled English recognition data.
import english from "@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz" with { type: "file" }
import { parentPort, workerData } from "node:worker_threads"
// @ts-ignore Tesseract's Emscripten module ships without declarations.
import tesseract from "tesseract.js-core/tesseract-core-simd-lstm.wasm.js"

const request: { bytes: Uint8Array; pages: number[] } = workerData
const library = await PDFiumLibrary.init({ wasmBinary: await Bun.file(renderer).bytes() })
const doc = await library.loadDocument(request.bytes)
const engine = await tesseract()
engine.FS.writeFile("eng.traineddata", Bun.gunzipSync(await Bun.file(english).bytes()))
const api = new engine.TessBaseAPI()
if (api.Init(null, "eng", 1) !== 0) throw new Error("Could not load the English OCR model.")

const rows: [number, string][] = []
for (const number of request.pages) {
  const page = doc.getPage(number - 1)
  const size = page.getOriginalSize()
  // Render one grayscale page at a time. Keep large sheets within the PDF reader's raster budget.
  const scale = Math.min(2, 4096 / Math.max(size.originalWidth, size.originalHeight))
  const image = await page.render({ scale, colorSpace: "Gray", render: "bitmap" })
  page.close()
  const pixels = engine._malloc(image.data.length)
  engine.HEAPU8.set(image.data, pixels)
  api.SetImage(pixels, image.width, image.height, 1, image.width)
  const text = api.GetUTF8Text().trim()
  engine._free(pixels)
  if (text) rows.push([number, text])
}
parentPort!.postMessage(rows)
