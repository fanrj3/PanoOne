// The ordinary link still opens the MP4 when the browser has no dialog support.
{
  const link = document.querySelector('.watch-film')
  const dialog = document.getElementById('film')
  const video = dialog.querySelector('video')

  function openFilm(play) {
    if (!dialog.open) dialog.showModal()
    if (!video.src) {
      video.poster = video.dataset.poster
      video.src = link.href
    }
    // A direct link from the repository opens a paused poster.
    if (play) video.play().catch(() => video.focus())
  }

  if (dialog.showModal) {
    link.addEventListener('click', event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      openFilm(true)
    })
    dialog.querySelector('button').addEventListener('click', () => dialog.close())
    dialog.addEventListener('click', event => {
      if (event.target === dialog) dialog.close()
    })
    dialog.addEventListener('close', () => {
      video.pause()
      if (location.hash === '#film') history.replaceState(null, '', location.pathname + location.search)
      link.focus({ preventScroll: true })
    })
    function followFilmLink() {
      if (location.hash === '#film') openFilm(false)
      else if (dialog.open) dialog.close()
    }
    window.addEventListener('hashchange', followFilmLink)
    followFilmLink()
  }
}
