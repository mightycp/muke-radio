// Station list rendering + add/edit/delete dialog.

const editIcon =
  '<svg viewBox="0 0 24 24"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>';
const trashIcon =
  '<svg viewBox="0 0 24 24"><path d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>';

export function createStationUI({ listEl, dialogEl, addBtn, onSelect, onChange, getState }) {
  const form = dialogEl.querySelector('#station-form');
  const titleEl = dialogEl.querySelector('#dialog-title');
  const nameInput = dialogEl.querySelector('#station-name');
  const urlInput = dialogEl.querySelector('#station-url');
  const cancelBtn = dialogEl.querySelector('#dialog-cancel');

  let editingId = null; // null = adding

  function render() {
    const { stations, lastStationId } = getState();
    listEl.innerHTML = '';
    for (const station of stations) {
      const li = document.createElement('li');
      li.className = 'station-card' + (station.id === lastStationId ? ' selected' : '');
      li.dataset.id = station.id;

      const name = document.createElement('span');
      name.className = 'station-name';
      name.textContent = station.name;
      li.appendChild(name);

      const actions = document.createElement('span');
      actions.className = 'station-actions';

      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'icon-btn';
      edit.setAttribute('aria-label', `Edit ${station.name}`);
      edit.innerHTML = editIcon;
      edit.addEventListener('click', (e) => {
        e.stopPropagation();
        openDialog(station);
      });
      actions.appendChild(edit);

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'icon-btn danger';
      del.setAttribute('aria-label', `Delete ${station.name}`);
      del.innerHTML = trashIcon;
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteStation(station);
      });
      actions.appendChild(del);

      li.appendChild(actions);
      li.addEventListener('click', () => onSelect(station));
      listEl.appendChild(li);
    }
  }

  function openDialog(station) {
    editingId = station ? station.id : null;
    titleEl.textContent = station ? 'Edit Station' : 'Add Station';
    nameInput.value = station ? station.name : '';
    urlInput.value = station ? station.url : '';
    dialogEl.showModal();
    nameInput.focus();
  }

  function deleteStation(station) {
    const { stations } = getState();
    if (stations.length <= 1) {
      alert('You need at least one station.');
      return;
    }
    if (!confirm(`Delete "${station.name}"?`)) return;
    onChange({ type: 'delete', id: station.id });
    render();
  }

  form.addEventListener('submit', (e) => {
    const name = nameInput.value.trim();
    const url = urlInput.value.trim();
    if (!name || !url) {
      e.preventDefault();
      return;
    }
    try {
      const parsed = new URL(url);
      if (!/^https?:$/.test(parsed.protocol)) throw new Error('bad-protocol');
    } catch {
      e.preventDefault();
      urlInput.setCustomValidity('Enter a valid http(s) URL');
      urlInput.reportValidity();
      urlInput.setCustomValidity('');
      return;
    }
    onChange(
      editingId
        ? { type: 'edit', id: editingId, name, url }
        : { type: 'add', name, url }
    );
    render();
  });

  addBtn.addEventListener('click', () => openDialog(null));
  cancelBtn.addEventListener('click', () => dialogEl.close());

  return { render };
}
