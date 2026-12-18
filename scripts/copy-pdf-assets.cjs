// Copies the PDF.js worker, CMaps and standard fonts shipped by pdfjs-dist into
// public/ under stable names, so the app can load them relative to its own URL on
// every host it runs from (GitHub Pages, the desktop sync server, Android assets).
// Idempotent and skipped when the already-copied version matches the installed one.
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const source = path.join(root, 'node_modules', 'pdfjs-dist')
const assets = path.join(root, 'public', 'pdfjs')
const stamp = path.join(assets, '.version')
const workerTarget = path.join(root, 'public', 'pdf.worker.min.js')

const version = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8')).version
const upToDate = () => fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === version && fs.existsSync(workerTarget)
if (upToDate()) {
  console.log(`PDF.js assets ${version} already in place`)
} else {
  fs.rmSync(assets, { recursive: true, force: true })
  fs.mkdirSync(assets, { recursive: true })
  fs.copyFileSync(path.join(source, 'legacy', 'build', 'pdf.worker.min.mjs'), workerTarget)
  for (const folder of ['cmaps', 'standard_fonts']) {
    const from = path.join(source, folder)
    const to = path.join(assets, folder)
    fs.mkdirSync(to, { recursive: true })
    for (const name of fs.readdirSync(from)) fs.copyFileSync(path.join(from, name), path.join(to, name))
  }
  fs.writeFileSync(stamp, version)
  console.log(`Copied PDF.js ${version} worker, CMaps and standard fonts into public/`)
}
