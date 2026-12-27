import { cities } from './cities.mjs'
// The browser receives static HTML. Only the build reads GitHub release metadata.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { languages } from './languages.mjs'
import { render } from './page.mjs'

const repo = 'fanrj3/PanoOne'
const source = process.argv[2]
const release = JSON.parse(source ? readFileSync(source, 'utf8') :
  execFileSync('gh', ['api', `repos/${repo}/releases/latest`], { encoding: 'utf8' }))
const tag = release.tag_name
if (release.draft || release.prerelease || !/^v\d+\.\d+\.\d+$/.test(tag) || !release.published_at) {
  throw new Error('Expected a published stable release')
}
const version = tag.slice(1)
const github = `https://github.com/${repo}`
function asset(name) {
  const url = `${github}/releases/download/${tag}/${name}`
  const file = release.assets.find(a => a.name === name && a.state === 'uploaded' && a.browser_download_url === url)
  if (!file || !Number.isSafeInteger(file.size) || file.size < 1) throw new Error(`Missing asset: ${name}`)
  return { url, mb: Math.round(file.size / 1e6) }
}
const win = `PanoOne_${version}_x64-setup.exe`
const mac = `PanoOne_${version}_aarch64.dmg`
for (const file of [win, mac, 'PanoOne.app.tar.gz']) {
  asset(file)
  asset(file + '.sig')
}
asset('latest.json')
const model = {
  tag, github, win: asset(win), mac: asset(mac),
  notes: `${github}/releases/tag/${tag}`,
  checksums: asset('SHA256SUMS.txt').url,
  date: new Date(release.published_at).toISOString().slice(0, 10)
}
const dir = import.meta.dirname
const dest = join(dir, 'dist')
mkdirSync(join(dest, 'assets'), { recursive: true })
for (const [from, to] of [
  ['style.css', 'style.css'],
  ['atlas.js', 'atlas.js'],
  ['language.js', 'language.js'],
  ['film.js', 'film.js'],
  ...['panoone-zh.mp4', 'panoone-en.mp4', 'panoone-zh.jpg', 'panoone-en.jpg',
    'es.vtt', 'hi.vtt', 'ar.vtt'].map(file => ['film/' + file, file]),
  ['images/world.svg', 'world.svg'],
  ...cities.flatMap(({key, samples}) => [
    key + '-map.svg', ...samples.map(s => s.file || s.id + '.jpg')
  ]).map(file => ['images/' + file, file]),
  ['images/manhattan.webp', 'manhattan.webp'],
  ['images/grain.png', 'grain.png'],
  ['fonts/fraunces.woff2', 'fraunces.woff2'],
  ['fonts/fraunces.txt', 'fraunces.txt'],
  ['fonts/atlas-headings.woff', 'atlas-headings.woff'],
  ['fonts/atlas-headings.txt', 'atlas-headings.txt'],
  ['images/block.png', 'block.png'],
  ['images/block-en.png', 'block-en.png'],
  ['../src/assets/panoone-start-mark.png', 'logo.png'],
  ['../src/components/agent/assets/inter-latin-variable.woff2', 'inter.woff2'],
  ['../public/licenses/inter.txt', 'inter.txt'],
]) copyFileSync(resolve(dir, from), join(dest, 'assets', to))

for (const locale of languages) {
  const output = join(dest, locale.path)
  mkdirSync(output, { recursive: true })
  writeFileSync(join(output, 'index.html'), render(model, locale))
}
console.log(`Generated PanoOne ${tag} in ${dest}`)
