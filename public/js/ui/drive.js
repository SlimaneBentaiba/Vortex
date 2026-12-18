// Google Drive UI (R7).
//
// Compact dialog: connection status, connect/reconnect and disconnect buttons,
// and a quick summary of recent files. All text is built with textContent
// (CSP-safe). The UI never sees tokens or secrets.

const GOOGLE_CONSENT_PREFIX = 'https://accounts.google.com/';

const DRIVE_ERROR_TEXT = {
  access_denied: 'Google Drive access was not granted.',
  oauth_error: 'Google sign-in failed. Please try again.',
  oauth_failed: 'Google sign-in failed. Please try again.',
  scope_not_allowed: 'The required Google Drive permission was not granted.',
  missing_refresh_token: 'Google did not return a refresh token. Please try again.',
  missing_code: 'Google did not return a sign-in code. Please try again.',
  storage_error: 'The connection could not be saved. Please try again.',
};

function hashResult() {
  if (typeof window === 'undefined' || typeof window.location?.hash !== 'string') {
    return { result: null, reason: null };
  }
  const match = /^#drive=(connected|error)(?:&reason=([A-Za-z_]+))?$/.exec(window.location.hash);
  if (!match) return { result: null, reason: null };
  return { result: match[1], reason: match[2] || null };
}

/**
 * Mount the Google Drive UI.
 * @param {object} params
 * @param {HTMLElement} params.mount - Sidebar nav list for the button.
 * @param {HTMLElement} [params.root] - Dialog host (document.body).
 * @param {Document} [params.doc]
 * @param {object} params.api - Drive API functions from api/client.js.
 * @param {function(string): void} [params.onStatus]
 */
export function createDriveUI({
  mount,
  root = document.body,
  doc = document,
  api = {},
  onStatus = () => {},
} = {}) {
  const el = (tag, className, text) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const navItem = el('li');
  const openButton = el('button', 'nav__item nav__item--action drive-open', 'Google Drive');
  openButton.type = 'button';
  navItem.append(openButton);
  mount?.append(navItem);

  const dialog = el('dialog', 'settings-dialog drive-dialog');
  const header = el('header', 'settings-dialog__header');
  header.append(el('h2', 'settings-dialog__title', 'Google Drive'));
  const closeButton = el('button', 'icon-button settings-close', '\u00d7');
  closeButton.type = 'button';
  closeButton.setAttribute('aria-label', 'Close Google Drive');
  header.append(closeButton);
  dialog.append(header);

  const status = el('p', 'settings-label drive-status', '');
  dialog.append(status);

  // ---- Connection ----
  const connectionSection = el('section', 'notifications-section');
  connectionSection.append(el('p', 'settings-label', 'Connection'));
  const connectionText = el('p', 'settings-backend drive-connection', 'Not connected.');
  const reconnectNote = el('p', 'notice notice--error drive-reconnect', 'Reconnect Drive to grant updated access.');
  reconnectNote.hidden = true;
  const connectButton = el('button', 'send-button drive-connect', 'Connect Google Drive');
  connectButton.type = 'button';
  const disconnectButton = el('button', 'nav__item nav__item--action drive-disconnect', 'Disconnect Google Drive');
  disconnectButton.type = 'button';
  disconnectButton.hidden = true;
  connectionSection.append(connectionText, reconnectNote, connectButton, disconnectButton);
  dialog.append(connectionSection);

  // ---- Quick summary ----
  const summarySection = el('section', 'notifications-section drive-summary');
  summarySection.append(el('p', 'settings-label', 'Quick summary'));
  const summaryText = el('p', 'settings-backend drive-summary-text', 'Not connected.');
  const fileList = el('ul', 'planner__list drive-files');
  summarySection.append(summaryText, fileList);
  dialog.append(summarySection);

  root.append(dialog);

  const state = { configured: false, connected: false, needsReconnect: false };

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function applyStatus(info) {
    state.configured = Boolean(info.configured);
    state.connected = Boolean(info.connected);
    state.needsReconnect = Boolean(info.needsReconnect);
    if (!state.configured) {
      connectionText.textContent = 'Google Drive is not configured on this server.';
    } else if (state.connected && state.needsReconnect) {
      connectionText.textContent = 'Connected with limited access.';
    } else if (state.connected) {
      const since = typeof info.connectedAt === 'string' ? info.connectedAt.slice(0, 10) : null;
      connectionText.textContent = since ? `Connected since ${since}.` : 'Connected.';
    } else {
      connectionText.textContent = 'Not connected.';
    }
    reconnectNote.hidden = !(state.configured && state.connected && state.needsReconnect);
    connectButton.textContent = state.needsReconnect ? 'Reconnect Google Drive' : 'Connect Google Drive';
    connectButton.hidden = state.connected && !state.needsReconnect;
    connectButton.disabled = !state.configured;
    disconnectButton.hidden = !state.connected;
    summarySection.hidden = !(state.configured && state.connected && !state.needsReconnect);
  }

  async function loadSummary() {
    clear(fileList);
    if (!(state.configured && state.connected && !state.needsReconnect)) {
      summaryText.textContent = state.needsReconnect
        ? 'Reconnect Drive to grant updated access.'
        : 'Not connected.';
      return;
    }
    summaryText.textContent = 'Loading recent files\u2026';
    const result = await api.findDriveFiles('', 5);
    if (!result.ok) {
      summaryText.textContent = result.message || 'Could not load recent files.';
      return;
    }
    const files = Array.isArray(result.files) ? result.files : [];
    summaryText.textContent = files.length === 0
      ? 'No files yet. Ask in chat to create one.'
      : `${files.length} recent file${files.length === 1 ? '' : 's'}. Ask in chat to search, read or manage files.`;
    for (const file of files) {
      const date = typeof file.modifiedTime === 'string' ? ` (${file.modifiedTime.slice(0, 10)})` : '';
      fileList.append(el('li', 'planner__item', `${file.name}${date}`));
    }
  }

  async function load() {
    status.textContent = 'Checking\u2026';
    const result = await api.getDriveStatus();
    if (!result.ok) {
      status.textContent = result.message || 'Could not load Google Drive status.';
      return;
    }
    applyStatus(result);
    await loadSummary();
    const { result: hash, reason } = hashResult();
    if (hash === 'connected' && state.connected) {
      status.textContent = 'Google Drive connected.';
    } else if (hash === 'error') {
      status.textContent = DRIVE_ERROR_TEXT[reason] || DRIVE_ERROR_TEXT.oauth_failed;
    } else {
      status.textContent = '';
    }
  }

  connectButton.addEventListener('click', async () => {
    status.textContent = 'Opening Google\u2026';
    try {
      const result = await api.getDriveConnectUrl();
      if (result.ok && typeof result.authorizationUrl === 'string'
        && result.authorizationUrl.startsWith(GOOGLE_CONSENT_PREFIX)
        && typeof window !== 'undefined' && typeof window.location?.assign === 'function') {
        window.location.assign(result.authorizationUrl);
        return;
      }
      status.textContent = result.message || 'Could not start Google Drive sign-in.';
    } catch {
      status.textContent = 'Could not start Google Drive sign-in.';
    }
  });

  disconnectButton.addEventListener('click', async () => {
    status.textContent = 'Disconnecting\u2026';
    try {
      const result = await api.disconnectDrive();
      if (!result.ok) {
        status.textContent = result.message || 'Could not disconnect Google Drive.';
        return;
      }
      clear(fileList);
      await load();
      status.textContent = result.revoked
        ? 'Google Drive disconnected.'
        : 'Google Drive disconnected on this server.';
      onStatus('Google Drive disconnected.');
    } catch {
      status.textContent = 'Could not disconnect Google Drive.';
    }
  });

  function open() {
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else if (typeof dialog.setAttribute === 'function') {
      dialog.setAttribute('open', '');
    }
    load().catch(() => { status.textContent = 'Could not load Google Drive status.'; });
  }

  function close() {
    if (typeof dialog.close === 'function') dialog.close();
    else if (typeof dialog.removeAttribute === 'function') dialog.removeAttribute('open');
  }

  openButton.addEventListener('click', open);
  closeButton.addEventListener('click', close);

  return { open, close, refresh: load };
}
