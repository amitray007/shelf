import { globSync, readFileSync } from 'node:fs'

const allowed = new Set(['MIT', 'Apache-2.0', '0BSD', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC'])
const packages = new Map()
for (const path of globSync('node_modules/.pnpm/*/node_modules/{*,@*/*}/package.json')) {
  const { name, version, license } = JSON.parse(readFileSync(path, 'utf8'))
  packages.set(`${name}@${version}`, license)
}
const rejected = [...packages].filter(([, license]) => !allowed.has(license))
console.log({
  packages: packages.size,
  licenses: [...new Set(packages.values())].sort(),
  rejected,
})
if (!packages.size || rejected.length) process.exitCode = 1
