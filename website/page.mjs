import { loadDefaultSimplifiedChineseParser } from 'budoux'
import { openingPhoto, streetAtlas, worldMap } from './route.mjs'
import { icon } from './icons.mjs'

import { languages, translations } from './languages.mjs'

const chinese = loadDefaultSimplifiedChineseParser()

function languageMenu(locale, label) {
  const root = locale.path ? '../' : './'
  const items = languages.map(({ code, name, path }) => {
    const active = locale.code === code
    return `<a href="${root + path}" lang="${code}" hreflang="${code}"${active ? ' aria-current="page"' : ''}>
              <bdi>${name}</bdi>
              ${active ? '<svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 10 4 4 8-9"/></svg>' : ''}
            </a>`
  })
  return `<details class="languages">
          <summary class="language" aria-label="${label} · ${locale.name}">
            ${icon('globe',17)}<bdi>${locale.name}</bdi>
            <svg class="chevron" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 6 5 5 5-5"/></svg>
          </summary>
          <div class="languages-list">${items.join('\n            ')}</div>
        </details>`
}

export function render({ tag, github, notes, date, win, mac, checksums }, locale) {
  const { code: lang, path, index } = locale
  const zh = lang === 'zh-CN'
  const t = translations(locale)
  const headline = label => zh ? chinese.parse(label).join('<wbr>') : label
  const docs = 'https://fanrj3.github.io/PanoOne-docs/' + (zh ? '' : 'en/')
  const site = 'https://fanrj3.github.io/PanoOne/'
  const assets = path ? '../assets/' : 'assets/'
  const title = t.title
  const description = t.description.replaceAll('<br>', '')
  const screenshot = assets + (zh ? 'block.png' : 'block-en.png')
  const film = assets + (zh ? 'panoone-zh' : 'panoone-en')
  const subtitles = languages.filter(({ code }) => !['zh-CN', 'en'].includes(code))
    .map(({ code, name }) => `<track kind="subtitles" src="${assets}${code}.vtt" srclang="${code}" label="${name}"${code === lang ? ' default' : ''}>`)
    .join('\n        ')
  const brand = `<img src="${assets}logo.png" width="36" height="36" alt="">PanoOne`
  const chapter = t.chapter
  const download = (file, name, os, type) => `<a class="download ${os}" href="${file.url}" aria-label="${t.download} PanoOne ${tag} · ${name} ${type} · ${file.mb} MB">
          ${icon(os, 23)}
          <span><strong>${name}</strong><small>${type} · ${file.mb} MB</small></span>
          <span class="stub">${icon('down', 18)}</span>
        </a>`
  return `<!doctype html>
<html lang="${lang}"${locale.rtl ? ' dir="rtl"' : ''}>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>PanoOne · ${title}</title>
  <meta name="description" content="${description}">
  <link rel="icon" href="${assets}logo.png">
  <link rel="canonical" href="${site}${path}">
  ${languages.map(item => `<link rel="alternate" hreflang="${item.code}" href="${site + item.path}">`).join('\n  ')}
  <link rel="alternate" hreflang="x-default" href="${site}">
  <meta property="og:title" content="PanoOne · ${title}">
  <meta property="og:description" content="${description}">
  <meta property="og:image" content="${site}assets/${openingPhoto}">
  <link rel="preload" href="${assets}fraunces.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="preload" href="${assets}inter.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="${assets}style.css">
  <script defer src="${assets}language.js"></script>
  <script defer src="${assets}atlas.js"></script>
  <script defer src="${assets}film.js"></script>
</head>
<body>
  <header>
    <div class="wrap bar">
      <a class="brand" href="./">${brand}</a>
      <nav aria-label="${t.navigation}">
        <a hreflang="${zh ? 'zh-CN' : 'en'}" href="${docs}">${t.docs}</a>
        <a class="plugins" hreflang="${zh ? 'zh-CN' : 'en'}" href="${docs}guide/marketplace">${t.plugins}</a>
        <a class="code" href="${github}" aria-label="GitHub">${icon('github', 19)}<span>GitHub</span></a>
        ${languageMenu(locale, t.language)}
      </nav>
    </div>
  </header>
  <main>
    <section class="wrap hero" aria-labelledby="title">
      <div class="intro">
        <div class="identity">
          <h1 id="title">PanoOne</h1>
          <a class="version" dir="ltr" href="${notes}" aria-label="${tag} ${t.notes}">${tag}</a>
        </div>
        <p class="headline">${headline(title)}</p>
        <p class="description">${t.description}</p>
        <a class="watch-film" href="${film}.mp4" aria-haspopup="dialog" aria-controls="film">
          <svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">
            <circle cx="13" cy="13" r="12" fill="currentColor"/>
            <path d="M10.5 7.8 18.5 13l-8 5.2z" fill="var(--paper)"/>
          </svg>
          ${t.watch} <span dir="ltr">1:04</span>
        </a>
        ${worldMap(index, t)}
        <div class="downloads" dir="ltr">
          ${download(win, 'Windows', 'windows', 'x64')}
          ${download(mac, 'macOS', 'apple', 'Apple Silicon')}
        </div>
        <div class="resources">
          <a hreflang="${zh ? 'zh-CN' : 'en'}" href="${docs}guide/install">${icon('book', 16)}${t.install}</a>
          <a href="${notes}">${icon('notes', 17)}${t.changes}</a>
          <a href="${checksums}">${icon('shield', 16)}${t.checksums}</a>
        </div>
      </div>
      ${streetAtlas(assets, index, t)}
    </section>
    <div class="meridian wrap" aria-hidden="true">
      <svg width="52" height="52" viewBox="0 0 52 52" fill="none">
        <circle cx="26" cy="26" r="17" stroke="currentColor"/>
        <circle cx="26" cy="26" r="14.5" stroke="currentColor" stroke-dasharray="1 2.8"/>
        <path d="m15 15 11 7 11-7-7 11 7 11-11-7-11 7 7-11z" fill="#dba548"/>
        <path d="m26 2 4.5 19.5L50 26l-19.5 4.5L26 50l-4.5-19.5L2 26l19.5-4.5z" fill="#fff9e8" stroke="currentColor"/>
        <path d="m26 2 4.5 19.5L26 26Z" fill="#b64720"/>
        <path d="m50 26-19.5 4.5L26 26Zm-24 0v24l-4.5-19.5Zm0 0H2l19.5-4.5Z" fill="currentColor"/>
        <circle cx="26" cy="26" r="2.8" fill="#ffc34d" stroke="currentColor"/>
      </svg>
    </div>
    <section class="start" aria-labelledby="first-project">
      <div class="wrap lesson">
        <div class="example">
          <img class="manhattan" src="${assets}manhattan.webp" width="1100" height="440" alt="" loading="lazy">
          <h2 id="first-project">${headline(t.lesson)}</h2>
          <p>${t.instructions}</p>
          <a class="guide" hreflang="${zh ? 'zh-CN' : 'en'}" href="${docs}">${t.guide}${icon('arrow', 20)}</a>
          <p class="sources">${t.setup}<a hreflang="${zh ? 'zh-CN' : 'en'}" href="${docs}guide/settings#token">${t.token}</a>${t.google}<a hreflang="${zh ? 'zh-CN' : 'en'}" href="${docs}guide/marketplace">${t.addPlugin}</a>${t.period}</p>
        </div>
        <figure>
          <a class="preview" href="${screenshot}" target="_blank" rel="noopener" aria-label="${t.fullScreenshot}">
            <img src="${screenshot}" width="1280" height="760" loading="lazy" alt="${t.screenshot}">
            <span>${icon('expand', 16)}</span>
          </a>
          <figcaption>
            <span>${icon('pin', 16)}${chapter}</span>
            <span class="coordinates" dir="ltr">40.7575° N &nbsp; 73.9850° W</span>
          </figcaption>
        </figure>
      </div>
    </section>
  </main>
  <dialog id="film" aria-label="PanoOne · ${t.watch}">
    <div class="film-bar">
      <strong>PanoOne</strong>
      <a href="${github}/tree/main/website/film" target="_blank" rel="noopener">${t.filmCredits}</a>
      <button type="button" aria-label="${t.closeFilm}" autofocus>
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          <path d="m4 4 12 12M16 4 4 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
        </svg>
      </button>
    </div>
    <video controls playsinline preload="none" dir="ltr" aria-label="PanoOne · ${t.watch}" data-poster="${film}.jpg">
      ${subtitles}
    </video>
  </dialog>
  <footer class="wrap">
    <span class="edition" dir="ltr"><img src="${assets}logo.png" width="25" height="25" alt="">PanoOne ${tag} <time datetime="${date}">${date}</time></span>
    <div>
      <a hreflang="${zh ? 'zh-CN' : 'en'}" href="${docs}plugins/architecture">${t.developers}</a>
      <a href="${github}/releases">${t.releases}</a>
      <a href="${github}/issues">${t.feedback}${icon('external', 15)}</a>
    </div>
  </footer>
</body>
</html>
`
}
