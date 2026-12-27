const atlas = document.querySelector('.street')
const maps = [...atlas.querySelectorAll('.map')]
const cities = [...document.querySelectorAll('.city')]
const frame = atlas.querySelector('.frame')
const zoom = atlas.querySelector('.zoom')
const filmPlayer = document.getElementById('film')
const error = atlas.querySelector('.load-error')
const steps = atlas.querySelector('.steps')
const tour = atlas.querySelector('.tour')
const world = document.querySelector('.world')
const ticker = atlas.querySelector('.metadata')
const motion = matchMedia('(prefers-reduced-motion: reduce)')
const photo = () => frame.querySelector('img:not(.outgoing)')
const markers = map => [...map.querySelectorAll('.stop')]
const current = map => markers(map).findIndex(el => el.hasAttribute('aria-current'))
const cityLabel = atlas.querySelector('.legend b')
function updateTooltip() {
  if (cityLabel.scrollWidth > cityLabel.clientWidth) cityLabel.title = cityLabel.textContent
  else cityLabel.removeAttribute('title')
}
new ResizeObserver(updateTooltip).observe(cityLabel)
document.fonts.ready.then(updateTooltip)

let city = maps.findIndex(map => !map.inert)
let point = current(maps[city])
let request = 0
let timer
let visible = false
let playing = !motion.matches

function schedule() {
  clearTimeout(timer)
  if (!playing || !visible || document.hidden || zoom.open || filmPlayer.open) return
  timer = setTimeout(() => {
    if (filmPlayer.open) return
    const next = (city + 1) % maps.length
    show(next, Number(maps[next].dataset.first))
  }, 7400)
}

filmPlayer.addEventListener('close', schedule)

function setTour(on) {
  playing = on
  tour.querySelector('span').textContent = on ? tour.dataset.stop : tour.dataset.play
  tour.querySelector('path').setAttribute('d', on ? 'M3 2h3v12H3zm7 0h3v12h-3z' : 'M4 2v12l10-6Z')
  ticker.setAttribute('aria-live', on ? 'off' : 'polite')
  world.classList.toggle('playing', on)
  if (!on) {
    request++
    point = current(maps[city])
    frame.removeAttribute('aria-busy')
  }
  schedule()
}

function stopTour() {
  if (playing) setTour(false)
}
function paint(image) {
  const old = photo()
  frame.querySelector('.outgoing')?.remove()
  old.replaceWith(image)
  if (motion.matches) return
  old.classList.add('outgoing')
  old.alt = ''
  frame.append(old)
  const fade = old.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 580, easing: 'ease-in-out' })
  fade.onfinish = () => old.remove()
}

// Only the latest decoded photo may change the visible location or its attribution.
async function show(index, target, focus = false) {
  const map = maps[index]
  const stops = markers(map)
  const next = (target + stops.length) % stops.length
  const stop = stops[next]
  if (index === city) point = next
  if (focus) stop.focus({ preventScroll: true })
  const token = ++request
  const { src, alt, taken, stamp, coords, commons } = stop.dataset
  const { name, road, author, width, height, zone } = map.dataset
  const image = new Image(Number(width), Number(height))
  image.alt = alt
  image.src = src
  frame.setAttribute('aria-busy', 'true')
  error.hidden = true
  try {
    await Promise.all([image.decode(), map.querySelector('img').decode()])
  } catch {
    if (token !== request) return
    stopTour()
    point = current(maps[city])
    error.querySelector('a').href = stop.href
    error.hidden = false
    frame.removeAttribute('aria-busy')
    return
  }
  if (token !== request) return
  if (index !== city) {
    maps[city].inert = true
    map.inert = false
    cities[city].removeAttribute('aria-current')
    cities[index].setAttribute('aria-current','true')
    city = index
  }
  point = next
  stops.forEach(el => el.removeAttribute('aria-current'))
  stop.setAttribute('aria-current', 'true')
  if (photo().src !== image.src) paint(image)
  frame.href = src
  frame.removeAttribute('aria-busy')
  cityLabel.textContent = name
  atlas.querySelector('.legend strong span').textContent = road
  updateTooltip()
  atlas.querySelector('.source').href = stop.href
  const by = atlas.querySelector('.author')
  by.href = 'https://www.mapillary.com/app/user/' + encodeURIComponent(author)
  by.textContent = author
  const via = atlas.querySelector('.commons')
  via.hidden = !commons
  if (commons) via.href = 'https://commons.wikimedia.org/?curid=' + commons
  else via.removeAttribute('href')
  atlas.querySelector('.count b').textContent = String(point + 1).padStart(2, '0')
  const time = ticker.querySelector('time')
  time.dateTime = taken
  time.title = zone
  time.textContent = stamp
  ticker.querySelector('.coords').textContent = coords
  ticker.querySelector('.size').textContent = width + ' × ' + height
  schedule()
}

function follow(link, action) {
  link.addEventListener('click', event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    stopTour()
    action()
  })
}
cities.forEach((link,i) => follow(link, () => show(i, Number(maps[i].dataset.first))))
maps.forEach((map,i) => {
  markers(map).forEach((stop,j) => follow(stop, () => show(i,j)))
  map.addEventListener('keydown', event => {
    const index = markers(map).indexOf(event.target)
    if (index < 0) return
    const keys = { ArrowLeft: index - 1, ArrowRight: index + 1, ArrowUp: index + 1,
      ArrowDown: index - 1, Home: 0, End: markers(map).length - 1 }
    if (!Object.hasOwn(keys, event.key)) return
    event.preventDefault()
    stopTour()
    show(i, keys[event.key], true)
  })
})
steps.querySelectorAll('button').forEach((button,i) => button.addEventListener('click', () => {
  stopTour()
  show(city, point + (i ? 1 : -1))
}))
atlas.addEventListener('focusin', event => {
  if (event.target !== tour && event.target.matches(':focus-visible')) stopTour()
})
tour.addEventListener('click', () => setTour(!playing))
motion.addEventListener('change', () => { if (motion.matches) stopTour() })
document.addEventListener('visibilitychange', schedule)
new IntersectionObserver(([entry]) => {
  visible = entry.isIntersecting && entry.intersectionRatio >= .3
  schedule()
}, {threshold: .3}).observe(atlas)
tour.hidden = steps.hidden = false
setTour(playing)

const initial = photo()
function missingFirst() {
  if (photo() === initial && !frame.hasAttribute('aria-busy')) error.hidden = false
}
initial.addEventListener('error', missingFirst)
if (initial.complete && !initial.naturalWidth) missingFirst()

if (zoom.showModal) follow(frame, () => {
  zoom.append(photo().cloneNode())
  zoom.showModal()
})
zoom.addEventListener('close', () => zoom.querySelector('img')?.remove())
zoom.addEventListener('click', event => {
  if (event.target === zoom) zoom.close()
})
