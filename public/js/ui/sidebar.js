// Sidebar: a drawer on narrow screens, always visible on wide screens.
// Wide-screen behaviour is pure CSS; this module only manages the drawer.

const WIDE = '(min-width: 52rem)';

/**
 * @param {{ sidebar: HTMLElement, scrim: HTMLElement, openButton: HTMLElement,
 *           closeButton: HTMLElement, mainRegion: HTMLElement }} els
 */
export function initSidebar({ sidebar, scrim, openButton, closeButton, mainRegion }) {
  const wide = window.matchMedia(WIDE);
  const app = sidebar.closest('.app');

  function setOpen(open) {
    if (wide.matches) {
      if (app) app.classList.toggle('is-sidebar-collapsed', !open);
      scrim.hidden = true;
      mainRegion.inert = false;
      openButton.setAttribute('aria-expanded', String(open));
      return;
    }
    sidebar.classList.toggle('is-open', open);
    scrim.hidden = !open;
    openButton.setAttribute('aria-expanded', String(open));
    // While the drawer is open, the page behind it is not reachable.
    mainRegion.inert = open;
  }

  function open() {
    setOpen(true);
    if (!wide.matches) closeButton.focus();
  }

  function close({ restoreFocus = true } = {}) {
    const wasOpen = sidebar.classList.contains('is-open');
    setOpen(false);
    if (wasOpen && restoreFocus && !wide.matches) openButton.focus();
  }

  openButton.addEventListener('click', open);
  closeButton.addEventListener('click', () => close());
  scrim.addEventListener('click', () => close());
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && sidebar.classList.contains('is-open')) close();
  });
  // If the window becomes wide while the drawer is open, reset it.
  wide.addEventListener('change', () => close({ restoreFocus: false }));

  return { close };
}
