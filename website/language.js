// The native disclosure and ordinary links still work without JavaScript.
const languages = document.querySelector('.languages')
const trigger = languages.querySelector('summary')
const options = [...languages.querySelectorAll('a')]

function closeAndFocus() {
  languages.open = false
  trigger.focus({preventScroll: true})
}

languages.addEventListener('keydown', event => {
  if (event.key === 'Escape' && languages.open) {
    event.preventDefault()
    closeAndFocus()
    return
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return
  event.preventDefault()
  languages.open = true
  const index = options.indexOf(document.activeElement)
  const last = options.length - 1
  const next = {
    ArrowDown: index === last ? 0 : index + 1,
    ArrowUp: index <= 0 ? last : index - 1,
    Home: 0,
    End: last
  }
  options[next[event.key]].focus({preventScroll: true})
})

languages.querySelector('[aria-current]').addEventListener('click', event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  closeAndFocus()
})
function dismiss(event) {
  if (languages.open && !languages.contains(event.target)) languages.open = false
}
document.addEventListener('pointerdown', dismiss)
document.addEventListener('focusin', dismiss)
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && languages.open) closeAndFocus()
})
window.addEventListener('pageshow', () => { languages.open = false })
