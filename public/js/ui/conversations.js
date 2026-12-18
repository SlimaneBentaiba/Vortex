// Saved chats UI + conversation hash helpers.
//
// The current conversation id is mirrored into the URL hash (`#c=<id>`) so a
// reload can reopen the same chat. The hash is only a hint: the Worker always
// verifies ownership before returning conversation data.

const CONVERSATION_ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

/** Parse `#c=<id>` from a location hash. Returns null when absent/invalid. */
export function parseConversationHash(hash) {
  if (typeof hash !== 'string' || !hash.startsWith('#')) return null;
  const id = new URLSearchParams(hash.slice(1)).get('c');
  if (!id || !CONVERSATION_ID_RE.test(id)) return null;
  return id;
}

/** Build the location hash for a conversation id. */
export function conversationHash(id) {
  if (typeof id !== 'string' || !CONVERSATION_ID_RE.test(id)) return '';
  return `#c=${id}`;
}

/**
 * Mount the saved chats list in the sidebar (replaces the planned placeholder).
 * @param {object} params
 * @param {HTMLElement} params.mount - The sidebar nav list element.
 * @param {Document} [params.doc] - Document used to create elements.
 * @param {(id: string) => void} [params.onOpen]
 * @param {(id: string, title: string) => void} [params.onDelete]
 * @param {(id: string, title: string) => void} [params.onRename]
 */
export function createConversationsUI({
  mount,
  doc = document,
  onOpen = () => {},
  onDelete = () => {},
  onRename = () => {},
} = {}) {
  if (!mount) {
    return { setConversations() {}, clear() {} };
  }

  const planned = mount.querySelectorAll('.nav__item--planned');
  for (const item of planned) {
    if (String(item.textContent || '').includes('Saved chats')) item.remove();
  }

  const section = doc.createElement('li');
  section.className = 'saved-chats';
  const heading = doc.createElement('p');
  heading.className = 'saved-chats__title';
  heading.textContent = 'Saved chats';
  const list = doc.createElement('ul');
  list.className = 'saved-chats__list';
  section.append(heading);
  section.append(list);
  mount.append(section);

  function clearList() {
    list.querySelectorAll('.saved-chat').forEach((el) => el.remove());
    list.querySelectorAll('.saved-chats__empty').forEach((el) => el.remove());
  }

  function setConversations(conversations = [], activeId = null) {
    clearList();
    const items = Array.isArray(conversations) ? conversations : [];
    if (items.length === 0) {
      const empty = doc.createElement('li');
      empty.className = 'saved-chats__empty';
      empty.textContent = 'No saved chats yet';
      list.append(empty);
      return;
    }

    for (const conversation of items) {
      const item = doc.createElement('li');
      item.className = 'saved-chat';

      const open = doc.createElement('button');
      open.type = 'button';
      open.className = 'nav__item nav__item--action saved-chat__open';
      open.textContent = conversation.title || 'Untitled chat';
      if (conversation.id === activeId) open.setAttribute('aria-current', 'true');
      open.addEventListener('click', () => onOpen(conversation.id));

      const rename = doc.createElement('button');
      rename.type = 'button';
      rename.className = 'icon-button saved-chat__rename';
      rename.textContent = '\u270e';
      rename.setAttribute('aria-label', `Rename ${conversation.title || 'chat'}`);
      rename.addEventListener('click', () => onRename(conversation.id, conversation.title || ''));

      const remove = doc.createElement('button');
      remove.type = 'button';
      remove.className = 'icon-button saved-chat__delete';
      remove.textContent = '\u00d7';
      remove.setAttribute('aria-label', `Delete ${conversation.title || 'chat'}`);
      remove.addEventListener('click', () => onDelete(conversation.id, conversation.title || ''));

      item.append(open);
      item.append(rename);
      item.append(remove);
      list.append(item);
    }
  }

  return {
    setConversations,
    clear() {
      setConversations([], null);
    },
  };
}
