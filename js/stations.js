// Station dropdown rendering + add/edit/delete dialog. Edit/delete act on the
// station currently selected in the dropdown.

export function createStationUI({
  selectEl,
  editBtn,
  deleteBtn,
  dialogEl,
  addBtn,
  onSelect,
  onChange,
  getState,
}) {
  const form = dialogEl.querySelector('#station-form');
  const titleEl = dialogEl.querySelector('#dialog-title');
  const nameInput = dialogEl.querySelector('#station-name');
  const urlInput = dialogEl.querySelector('#station-url');
  const cancelBtn = dialogEl.querySelector('#dialog-cancel');

  let editingId = null; // null = adding

  function render() {
    const { stations, lastStationId } = getState();
    selectEl.innerHTML = '';
    for (const station of stations) {
      selectEl.appendChild(new Option(station.name, station.id));
    }
    selectEl.value = lastStationId;
    deleteBtn.disabled = stations.length <= 1;
  }

  function selected() {
    const { stations } = getState();
    return stations.find((s) => s.id === selectEl.value) || stations[0];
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

  selectEl.addEventListener('change', () => onSelect(selected()));
  editBtn.addEventListener('click', () => openDialog(selected()));
  deleteBtn.addEventListener('click', () => deleteStation(selected()));
  addBtn.addEventListener('click', () => openDialog(null));
  cancelBtn.addEventListener('click', () => dialogEl.close());

  return { render };
}
