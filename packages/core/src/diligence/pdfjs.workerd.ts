// Project documents are local to Rune. PDF.js loads its worker dynamically, which workerd forbids.
export function resolvePDFJS(): never {
  throw new Error("Local PDF extraction is unavailable on workerd")
}
