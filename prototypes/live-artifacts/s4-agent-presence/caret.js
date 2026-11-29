export function renderCaret(user) {
  const caret = document.createElement('span')
  caret.className = user.kind === 'agent' ? 'caret caret-agent' : 'caret'
  caret.style.setProperty('--caret-color', user.color)

  const label = document.createElement('span')
  label.className = 'caret-label'
  if (user.kind === 'agent') {
    const icon = document.createElement('span')
    icon.setAttribute('aria-hidden', 'true')
    icon.className = 'caret-robot'
    label.append(icon)
  }
  label.append(user.name)
  if (user.status) {
    const status = document.createElement('span')
    status.className = 'caret-status'
    status.textContent = user.status
    label.append(status)
  }

  caret.append(label)
  return caret
}
