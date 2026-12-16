// Fails when a translation key is missing in one language, unused placeholders differ, or code
// references a key that does not exist.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('../src/', import.meta.url).pathname
const de = JSON.parse(readFileSync(join(root, 'i18n/de.json'), 'utf8'))
const en = JSON.parse(readFileSync(join(root, 'i18n/en.json'), 'utf8'))
const problems = []

const placeholders = (s) =>
  [...s.matchAll(/\{(\w+)\}/g)]
    .map((m) => m[1])
    .sort()
    .join(',')
for (const key of new Set([...Object.keys(de), ...Object.keys(en)])) {
  if (!(key in de)) problems.push(`missing in de.json: ${key}`)
  else if (!(key in en)) problems.push(`missing in en.json: ${key}`)
  else {
    if (!de[key].trim() || !en[key].trim()) problems.push(`empty text: ${key}`)
    if (placeholders(de[key]) !== placeholders(en[key]))
      problems.push(`placeholders differ: ${key}`)
  }
}

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path)
    else if (/\.(ts|tsx)$/.test(name)) {
      const text = readFileSync(path, 'utf8')
      for (const m of text.matchAll(/\bt\('([a-zA-Z0-9_.]+)'/g)) {
        if (!(m[1] in en)) problems.push(`unknown key ${m[1]} in ${path}`)
      }
    }
  }
}
walk(root)

if (problems.length > 0) {
  console.error(problems.join('\n'))
  process.exit(1)
}
console.warn(`i18n ok: ${Object.keys(en).length} keys in de and en`)
