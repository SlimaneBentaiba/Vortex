// Memory screen: list, add, edit and delete personal memories.
//
// Rendered as a native <dialog> so it works as a full-screen panel on phones
// without extra page markup. The API layer is injected so this module stays
// dependency-free and testable.

const MEMORY_TYPES = ['personal', 'goal', 'episodic', 'knowledge', 'behavioral'];

function saveErrorMessage(error) {
  switch (error) {
    case 'secret_detected':
      return 'That memory looks like it contains a secret (password, key, or token), so it was not saved.';
    case 'invalid_input':
      return 'Please check the title and content, then try again.';
    case 'unauthorized':
    case 'reauth_required':
      return 'Your session has expired. Please sign in again.';
    case 'quota_exceeded':
      return 'Memory limit reached. Delete an old memory first.';
    case 'conflict':
      return 'This memory was changed elsewhere. Reload and try again.';
    case 'not_found':
      return 'That memory no longer exists.';
    default:
      return 'Could not save. Please try again.';
  }
}

/**
 * @param {object} params
 * @param {HTMLElement} params.mount - Sidebar nav list to insert the Memory button.
 * @param {HTMLElement} [params.root] - Element that hosts the dialog (document.body).
 * @param {Document} [params.doc] - Document used to create elements.
 * @param {object} params.api - Memory API functions (list/create/update/delete).
 * @param {(message: string) => boolean} [params.confirm] - Confirmation prompt.
 */
export function createMemoryUI({
  mount,
  root = document.body,
  doc = document,
  api,
  confirm = (message) => window.confirm(message),
} = {}) {
  let editingId = null;
  let editingUpdatedAt = null;

  const navItem = doc.createElement('li');
  const openButton = doc.createElement('button');
  openButton.type = 'button';
  openButton.className = 'nav__item nav__item--action memory-open';
  openButton.textContent = 'Memory';
  navItem.append(openButton);
  mount?.append(navItem);

  const dialog = doc.createElement('dialog');
  dialog.className = 'memory-dialog';

  const header = doc.createElement('header');
  header.className = 'memory-dialog__header';
  const heading = doc.createElement('h2');
  heading.className = 'memory-dialog__title';
  heading.textContent = 'Memory';
  const closeButton = doc.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'icon-button memory-close';
  closeButton.textContent = '\u00d7';
  closeButton.setAttribute('aria-label', 'Close memory');
  header.append(heading);
  header.append(closeButton);

  const form = doc.createElement('form');
  form.className = 'memory-form';

  const typeLabel = doc.createElement('label');
  typeLabel.setAttribute('for', 'memory-type');
  typeLabel.textContent = 'Type';
  const typeInput = doc.createElement('select');
  typeInput.id = 'memory-type';
  typeInput.className = 'memory-type';
  for (const type of MEMORY_TYPES) {
    const option = doc.createElement('option');
    option.value = type;
    option.textContent = type;
    typeInput.append(option);
  }
  typeInput.value = 'knowledge';

  const titleLabel = doc.createElement('label');
  titleLabel.setAttribute('for', 'memory-title');
  titleLabel.textContent = 'Title';
  const titleInput = doc.createElement('input');
  titleInput.type = 'text';
  titleInput.id = 'memory-title';
  titleInput.className = 'memory-title';
  titleInput.maxLength = 200;
  titleInput.autocomplete = 'off';

  const contentLabel = doc.createElement('label');
  contentLabel.setAttribute('for', 'memory-content');
  contentLabel.textContent = 'Content';
  const contentInput = doc.createElement('textarea');
  contentInput.id = 'memory-content';
  contentInput.className = 'memory-content';
  contentInput.rows = 4;
  contentInput.maxLength = 2000;

  const saveButton = doc.createElement('button');
  saveButton.type = 'submit';
  saveButton.className = 'nav__item nav__item--action memory-save';
  saveButton.textContent = 'Save memory';
  const cancelButton = doc.createElement('button');
  cancelButton.type = 'button';
  cancelButton.className = 'nav__item memory-cancel';
  cancelButton.textContent = 'Cancel';
  cancelButton.hidden = true;

  const status = doc.createElement('p');
  status.className = 'notice memory-status';
  status.hidden = true;
  status.setAttribute('role', 'status');

  const list = doc.createElement('ul');
  list.className = 'memory-list';

  form.append(typeLabel);
  form.append(typeInput);
  form.append(titleLabel);
  form.append(titleInput);
  form.append(contentLabel);
  form.append(contentInput);
  form.append(saveButton);
  form.append(cancelButton);

  dialog.append(header);
  dialog.append(status);
  dialog.append(form);
  dialog.append(list);
  root.append(dialog);

  function setStatus(message, isError = false) {
    status.hidden = !message;
    status.textContent = message || '';
    status.className = message && isError
      ? 'notice notice--error memory-status'
      : 'notice memory-status';
  }

  function resetForm() {
    editingId = null;
    editingUpdatedAt = null;
    typeInput.value = 'knowledge';
    titleInput.value = '';
    contentInput.value = '';
    saveButton.textContent = 'Save memory';
    cancelButton.hidden = true;
  }

  function startEdit(memory) {
    editingId = memory.id;
    editingUpdatedAt = memory.updatedAt;
    typeInput.value = memory.type || 'knowledge';
    titleInput.value = memory.title || '';
    contentInput.value = memory.content || '';
    saveButton.textContent = 'Save changes';
    cancelButton.hidden = false;
    setStatus(null);
    if (typeof titleInput.focus === 'function') titleInput.focus();
  }

  function render(items) {
    list.querySelectorAll('.memory-item').forEach((el) => el.remove());
    list.querySelectorAll('.memory-empty').forEach((el) => el.remove());

    if (items.length === 0) {
      const empty = doc.createElement('li');
      empty.className = 'memory-empty';
      empty.textContent = 'No memories yet.';
      list.append(empty);
      return;
    }

    for (const memory of items) {
      const item = doc.createElement('li');
      item.className = 'memory-item';

      const title = doc.createElement('p');
      title.className = 'memory-item__title';
      title.textContent = memory.title || 'Untitled memory';

      const meta = doc.createElement('p');
      meta.className = 'memory-item__meta';
      meta.textContent = [
        memory.type,
        memory.status === 'pending_confirmation' ? 'awaiting confirmation' : null,
        memory.sensitivity && memory.sensitivity !== 'normal' ? memory.sensitivity : null,
      ].filter(Boolean).join(' \u00b7 ');

      const content = doc.createElement('p');
      content.className = 'memory-item__content';
      content.textContent = memory.content || '';

      const edit = doc.createElement('button');
      edit.type = 'button';
      edit.className = 'nav__item nav__item--action memory-item__edit';
      edit.textContent = 'Edit';
      edit.addEventListener('click', () => startEdit(memory));

      const remove = doc.createElement('button');
      remove.type = 'button';
      remove.className = 'icon-button memory-item__delete';
      remove.textContent = '\u00d7';
      remove.setAttribute('aria-label', `Delete ${memory.title || 'memory'}`);
      remove.addEventListener('click', () => deleteMemory(memory));

      item.append(title);
      item.append(meta);
      item.append(content);
      item.append(edit);
      item.append(remove);
      list.append(item);
    }
  }

  async function refresh() {
    const result = await api.listMemories({ limit: 50 });
    if (!result.ok) {
      setStatus(saveErrorMessage(result.error), true);
      return;
    }
    render(Array.isArray(result.items) ? result.items : []);
  }

  async function save() {
    const title = titleInput.value.trim();
    const content = contentInput.value.trim();
    if (!title || !content) {
      setStatus('Title and content are required.', true);
      return;
    }

    const wasEditing = Boolean(editingId);
    const result = wasEditing
      ? await api.updateMemory(
          editingId,
          { title, content },
          { confirmed: true, expectUpdatedAt: editingUpdatedAt },
        )
      : await api.createMemory(
          { type: typeInput.value || 'knowledge', title, content },
          { confirmed: true },
        );

    if (!result.ok) {
      setStatus(saveErrorMessage(result.error), true);
      return;
    }

    resetForm();
    await refresh();
    setStatus(wasEditing ? 'Memory updated.' : 'Memory saved.', false);
  }

  async function deleteMemory(memory) {
    const confirmed = confirm('Delete this memory permanently?');
    if (!confirmed) return;

    const result = await api.deleteMemory(memory.id);
    if (!result.ok) {
      setStatus(saveErrorMessage(result.error), true);
      return;
    }
    if (editingId === memory.id) resetForm();
    await refresh();
    setStatus('Memory deleted.', false);
  }

  function open() {
    setStatus(null);
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else if (typeof dialog.setAttribute === 'function') {
      dialog.setAttribute('open', '');
    }
    refresh();
  }

  function close() {
    if (typeof dialog.close === 'function') dialog.close();
    else if (typeof dialog.removeAttribute === 'function') dialog.removeAttribute('open');
  }

  openButton.addEventListener('click', open);
  closeButton.addEventListener('click', close);
  cancelButton.addEventListener('click', resetForm);
  form.addEventListener('submit', (event) => {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    save();
  });

  return { open, close, refresh };
}
