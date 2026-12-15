// Google Drive UI (R7).
//
// Lets the signed-in user connect Google Drive (drive.file scope only), see
// the connection state, disconnect it, and create or find files. All text is
// built with textContent (CSP-safe). The UI never sees tokens or secrets; the
// Worker keeps the encrypted refresh token.

const GOOGLE_CONSENT_PREFIX = 'https://accounts.google.com/';

const DRIVE_ERROR_TEXT = {
  access_denied: 'Google Drive access was not granted.',
  oauth_error: 'Google sign-in failed. Please try again.',
  oauth_failed: 'Google sign-in failed. Please try again.',
  scope_not_allowed: 'Only the drive.file permission is accepted.',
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
  const connectButton = el('button', 'send-button drive-connect', 'Connect Google Drive');
  connectButton.type = 'button';
  const disconnectButton = el('button', 'nav__item nav__item--action drive-disconnect', 'Disconnect Google Drive');
  disconnectButton.type = 'button';
  disconnectButton.hidden = true;
  connectionSection.append(connectionText, connectButton, disconnectButton);
  dialog.append(connectionSection);

  // ---- Create file ----
  const createForm = el('form', 'planner__goal-form drive-create-form');
  createForm.autocomplete = 'off';
  createForm.hidden = true;
  const nameLabel = el('label', 'settings-label', 'File name ');
  const nameInput = el('input', 'planner__input');
  nameInput.type = 'text';
  nameInput.maxLength = 200;
  nameInput.placeholder = 'VORTEX note.txt';
  nameInput.required = true;
  nameLabel.append(nameInput);
  const contentLabel = el('label', 'settings-label', 'Content ');
  const contentInput = el('textarea', 'planner__input');
  contentInput.rows = 3;
  contentInput.maxLength = 100000;
  contentInput.placeholder = 'Text to save';
  contentLabel.append(contentInput);
  const createButton = el('button', 'send-button drive-create-submit', 'Create file');
  createButton.type = 'submit';
  createForm.append(nameLabel, contentLabel, createButton);
  dialog.append(createForm);

  // ---- Find files ----
  const findForm = el('form', 'planner__goal-form drive-find-form');
  findForm.autocomplete = 'off';
  findForm.hidden = true;
  const findLabel = el('label', 'settings-label', 'Find files by name ');
  const findInput = el('input', 'planner__input');
  findInput.type = 'text';
  findInput.maxLength = 200;
  findInput.placeholder = 'Exam';
  findLabel.append(findInput);
  const findButton = el('button', 'send-button drive-find-submit', 'Find files');
  findButton.type = 'submit';
  findForm.append(findLabel, findButton);
  dialog.append(findForm);

  const fileList = el('ul', 'planner__list drive-files');
  fileList.hidden = true;
  dialog.append(fileList);

  root.append(dialog);

  const state = { configured: false, connected: false };

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function applyStatus(info) {
    state.configured = Boolean(info.configured);
    state.connected = Boolean(info.connected);
    if (!state.configured) {
      connectionText.textContent = 'Google Drive is not configured on this server.';
    } else if (state.connected) {
      const since = typeof info.connectedAt === 'string' ? info.connectedAt.slice(0, 10) : null;
      connectionText.textContent = since ? `Connected since ${since}.` : 'Connected.';
    } else {
      connectionText.textContent = 'Not connected.';
    }
    connectButton.hidden = state.connected;
    connectButton.disabled = !state.configured;
    disconnectButton.hidden = !state.connected;
    createForm.hidden = !state.connected;
    findForm.hidden = !state.connected;
    fileList.hidden = !state.connected;
  }

  async function load() {
    status.textContent = 'Checking\u2026';
    const result = await api.getDriveStatus();
    if (!result.ok) {
      status.textContent = result.message || 'Could not load Google Drive status.';
      return;
    }
    applyStatus(result);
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

  createForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    status.textContent = 'Creating file\u2026';
    try {
      const result = await api.createDriveFile({ name: nameInput.value, content: contentInput.value });
      if (!result.ok) {
        status.textContent = result.message || 'Could not create the file.';
        return;
      }
      const fileName = result.file?.name || 'File';
      nameInput.value = '';
      contentInput.value = '';
      status.textContent = `Created ${fileName} in Google Drive.`;
      onStatus('File created in Google Drive.');
    } catch {
      status.textContent = 'Could not create the file.';
    }
  });

  findForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    clear(fileList);
    status.textContent = 'Searching\u2026';
    try {
      const result = await api.findDriveFiles(findInput.value);
      if (!result.ok) {
        status.textContent = result.message || 'Could not search Google Drive.';
        return;
      }
      const files = Array.isArray(result.files) ? result.files : [];
      if (files.length === 0) {
        fileList.append(el('li', 'planner__note', 'No files found.'));
      } else {
        for (const file of files) {
          const date = typeof file.modifiedTime === 'string' ? ` (${file.modifiedTime.slice(0, 10)})` : '';
          fileList.append(el('li', 'planner__item', `${file.name}${date}`));
        }
      }
      status.textContent = `Found ${files.length} file${files.length === 1 ? '' : 's'}.`;
    } catch {
      status.textContent = 'Could not search Google Drive.';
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
