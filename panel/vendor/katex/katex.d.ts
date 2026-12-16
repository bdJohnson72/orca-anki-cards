// Just what panel/app.ts uses of the KaTeX copy next to this file.
declare const katex: {
  version: string
  render(tex: string, element: HTMLElement, options?: Record<string, unknown>): void
  renderToString(tex: string, options?: Record<string, unknown>): string
}
export default katex
