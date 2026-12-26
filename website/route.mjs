import { icon } from './icons.mjs'
import { cities } from './cities.mjs'

const openingCity = cities.find(city => city.key === 'nyc')
const first = openingCity.samples[openingCity.first]
const photoFile = sample => sample.file || sample.id + '.jpg'
export const openingPhoto = photoFile(first)
const source = sample => 'https://www.mapillary.com/app/?focus=photo&amp;pKey=' + sample.id
const coordinates = ({lat, lon}) =>
  Math.abs(lat).toFixed(5) + '° ' + (lat < 0 ? 'S' : 'N') + '   ' +
  Math.abs(lon).toFixed(5) + '° ' + (lon < 0 ? 'W' : 'E')

function stamp(sample, city) {
  const local = new Intl.DateTimeFormat('sv-SE', {
    timeZone: city.zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).format(new Date(sample.taken))
  return local.replaceAll('-', '.').replace(' ', '   ')
}

export function worldMap(lang, t) {
  // The Natural Earth mask spans 180° W–180° E, 85° N–60° S.
  const links = cities.map(city => {
    const shot = city.samples[city.first]
    const x = ((shot.lon + 180) / 3.6).toFixed(3)
    const y = ((85 - shot.lat) / 1.45).toFixed(3)
    return `<a href="${source(shot)}" class="city ${city.key}" data-city="${city.key}" style="left:${x}%;top:${y}%"
          aria-label="${city.location[lang]}" ${city === openingCity ? 'aria-current="true"' : ''}><span dir="auto">${city.name[lang]}</span></a>`
  })
  return `<div class="world" dir="ltr" role="group" aria-label="${t.choose}">
          ${links.join('\n          ')}
        </div>`
}

export function streetAtlas(assets, lang, t) {
  const description = sample => sample.alt[lang]
  const map = city => {
    const path = city.path
    const stops = city.samples.map((sample, j) => {
      const [x,y] = city.points[j]
      const label = t.point + (j+1) + ' · ' + stamp(sample, city).slice(-8)
      return `<a class="stop" href="${source(sample)}" aria-label="${label}" title="${label}"
                ${j === city.first ? 'aria-current="true"' : ''} style="left:${(x/9.4).toFixed(3)}%;top:${(y/14.1).toFixed(3)}%"
                data-src="${assets + photoFile(sample)}" data-alt="${description(sample)}"
                data-commons="${sample.commons || ''}" data-taken="${sample.taken}"
                data-stamp="${stamp(sample,city)}" data-coords="${coordinates(sample)}">
                <span>${j+1}</span>
              </a>`
    })
    return `<div class="map" role="group" aria-label="${city.name[lang]} · ${t.samples}"
                ${city === openingCity ? '' : 'inert'} style="--north:${city.angle}deg;--bar:${city.bar}%"
                data-city="${city.key}" data-name="${city.location[lang]}" data-road="${city.road[lang]}"
                data-author="${city.author}" data-width="${city.width}" data-height="${city.height}"
                data-zone="${city.zone}" data-first="${city.first}">
              <div class="terrain">
                <img src="${assets}${city.key}-map.svg" alt="" width="940" height="1410">
                <svg class="track" viewBox="0 0 940 1410" aria-hidden="true">
                  <polyline points="${path}" fill="none" stroke="#fff8de" stroke-width="26"/>
                  <polyline points="${path}" fill="none" stroke="#085c43" stroke-width="14"/>
                </svg>
                ${stops.join('\n                ')}
              </div>
              ${city.key === 'saitama' ? `<span class="place kami">${t.kami}</span>
              <span class="place shimo">${t.shimo}</span>
              <span class="place station">${t.station}</span>` : ''}
              <span class="north" aria-hidden="true">N<svg viewBox="0 0 16 22" width="16" height="22"><path d="M8 1 15 20 8 16 1 20Z" stroke="currentColor" fill="#fffef8"/><path d="M8 1V16L1 20Z" fill="currentColor"/></svg></span>
              <span class="scale">${city.scale} m</span>
            </div>`
  }
  return `<section class="street" aria-label="${t.examples}">
        <div class="print">
          <div class="legend">
            <strong>${icon('pin',17)}<b>${openingCity.location[lang]}</b><span>${openingCity.road[lang]}</span></strong>
            <button class="tour" type="button" hidden data-play="${t.play}" data-stop="${t.pause}">
              <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M4 2v12l10-6Z"/></svg><span></span>
            </button>
          </div>
          <div class="pair">
            <div class="local-maps" dir="ltr">${cities.map(map).join('\n')}</div>
            <a class="frame preview" href="${assets + openingPhoto}" target="_blank" rel="noopener"
              aria-label="${t.zoom}">
              <img src="${assets + openingPhoto}" width="${openingCity.width}" height="${openingCity.height}" fetchpriority="high" alt="${description(first)}">
              <span>${icon('expand', 16)}</span>
            </a>
          </div>
          <div class="reading">
            <div class="metadata" aria-live="polite" aria-atomic="true">
              <time dir="ltr" title="${openingCity.zone}" datetime="${first.taken}">${stamp(first,openingCity)}</time>
              <span class="kind">${t.kind} · <span class="size" dir="ltr">${openingCity.width} × ${openingCity.height}</span></span>
              <span class="coords" dir="ltr">${coordinates(first)}</span>
            </div>
            <div class="steps" dir="ltr" hidden>
              <button type="button" aria-label="${t.prev}">${icon('arrow',18)}</button>
              <span class="count"><b>${String(openingCity.first+1).padStart(2,'0')}</b> / ${String(openingCity.samples.length).padStart(2,'0')}</span>
              <button type="button" aria-label="${t.next}">${icon('arrow',18)}</button>
            </div>
          </div>
          <p class="load-error" role="alert" hidden>${t.error}<a href="${source(first)}">${t.openSource}</a>${t.period}</p>
        </div>
        <div class="credit" dir="ltr">
          <span><a class="source" href="${source(first)}">Mapillary</a> / <a class="author" href="https://www.mapillary.com/app/user/${encodeURIComponent(openingCity.author)}">${openingCity.author}</a> · <a href="https://creativecommons.org/licenses/by-sa/4.0/" rel="license">CC BY-SA 4.0</a><a class="commons" ${first.commons ? `href="https://commons.wikimedia.org/?curid=${first.commons}"` : 'hidden'}>Commons</a></span>
          <span><a href="https://openfreemap.org/">OpenFreeMap</a> · <a href="https://www.openmaptiles.org/">© OpenMapTiles</a> · <a href="https://www.openstreetmap.org/copyright">© OpenStreetMap</a></span>
        </div>
        <dialog class="zoom" aria-label="${t.large}">
          <form method="dialog"><button aria-label="${t.close}"><svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 4l12 12M16 4 4 16"/></svg></button></form>
        </dialog>
      </section>`
}
