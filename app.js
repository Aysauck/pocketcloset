import { getAll, putRecord, deleteRecord, exportBackupJSON, importBackupJSON } from './db.js';

const APP_VERSION = 'v11';
const BG_REMOVAL_ESM_URL = 'https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.5.5/+esm';

let items = [];
let outfits = [];
let tripOutfitIds = new Set(JSON.parse(localStorage.getItem('tripOutfitIds') || '[]'));
let packedItemIds = new Set(JSON.parse(localStorage.getItem('packedItemIds') || '[]'));
let removeBgModulePromise = null;

const SLOTS = ['outerwear', 'top', 'bottom', 'shoes'];
const state = {
  indices: { outerwear: 0, top: 0, bottom: 0, shoes: 0 },
  locked: { outerwear: false, top: false, bottom: false, shoes: false },
  pendingDataUrl: null,
  originalPreparedDataUrl: null,
  isProcessingBg: false
};

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch(console.error);
}
if (navigator.storage?.persist) {
  navigator.storage.persist().catch(() => {});
}

function setHidden(elOrId, hidden) {
  const el = typeof elOrId === 'string' ? document.getElementById(elOrId) : elOrId;
  if (!el) return;
  if (el.classList && typeof el.classList.toggle === 'function') {
    el.classList.toggle('hidden', Boolean(hidden));
  } else {
    el.style.display = hidden ? 'none' : '';
  }
}

function setStatusText(message, show = true) {
  const statusEl = document.getElementById('processing-status');
  if (!statusEl) return;
  statusEl.textContent = message;
  setHidden(statusEl, !show);
}

function updateModalActionStates() {
  const saveBtn = document.getElementById('btn-save-item');
  const removeBgBtn = document.getElementById('btn-remove-bg');
  const keepOrigBtn = document.getElementById('btn-keep-original');

  if (saveBtn) {
    saveBtn.disabled = !state.pendingDataUrl || state.isProcessingBg;
  }
  if (removeBgBtn) {
    removeBgBtn.disabled = !state.originalPreparedDataUrl || state.isProcessingBg;
  }
  if (keepOrigBtn) {
    const canRevert = Boolean(
      state.originalPreparedDataUrl &&
      state.pendingDataUrl &&
      state.pendingDataUrl !== state.originalPreparedDataUrl &&
      !state.isProcessingBg
    );
    keepOrigBtn.disabled = !canRevert;
  }
}

function showVersionBadge() {
  const heading = document.querySelector('.topbar h1');
  if (heading && !String(heading.textContent || '').includes(APP_VERSION)) {
    heading.textContent = `PocketCloset ${APP_VERSION}`;
  }
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('Failed to read image file'));
    reader.readAsDataURL(file);
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not decode selected image'));
    img.src = src;
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('Could not read processed image'));
    reader.readAsDataURL(blob);
  });
}

function hasAlphaTransparency(img) {
  const sampleSize = 96;
  const scale = Math.min(1, sampleSize / Math.max(img.width || 1, img.height || 1));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.width * scale));
  canvas.height = Math.max(1, Math.round(img.height * scale));
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  let transparentPixels = 0;
  const totalPixels = canvas.width * canvas.height;

  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 245) transparentPixels += 1;
  }

  return transparentPixels / Math.max(1, totalPixels) > 0.02;
}

async function resizeDataUrlToPng(dataUrl, maxDim = 600) {
  const img = await loadImage(dataUrl);
  const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.width * scale));
  canvas.height = Math.max(1, Math.round(img.height * scale));
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}

async function prepareClothingImage(file, maxDim = 600) {
  const rawUrl = await readFileAsDataUrl(file);
  const img = await loadImage(rawUrl);

  const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.width * scale));
  canvas.height = Math.max(1, Math.round(img.height * scale));
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  const alreadyTransparent = file.type === 'image/png' && hasAlphaTransparency(img);
  const dataUrl = file.type === 'image/png'
    ? canvas.toDataURL('image/png')
    : canvas.toDataURL('image/jpeg', 0.82);

  return { dataUrl, alreadyTransparent };
}

async function getRemoveBackgroundFn() {
  if (!removeBgModulePromise) {
    removeBgModulePromise = import(BG_REMOVAL_ESM_URL);
  }
  const mod = await removeBgModulePromise;
  const fn = mod.removeBackground || mod.default;
  if (typeof fn !== 'function') {
    throw new Error('Background removal library did not export removeBackground');
  }
  return fn;
}

async function runBackgroundRemoval(sourceDataUrl) {
  state.isProcessingBg = true;
  updateModalActionStates();
  setStatusText('Loading AI cutout model (first run may download ~40–80 MB)...', true);

  try {
    const removeBg = await getRemoveBackgroundFn();
    const cutoutBlob = await removeBg(sourceDataUrl, {
      model: 'isnet_quint8',
      output: { format: 'image/png', quality: 0.9 },
      progress: (key, current, total) => {
        if (total > 0) {
          const pct = Math.min(100, Math.round((current / total) * 100));
          setStatusText(`Preparing AI cutout (${key}): ${pct}%`, true);
        }
      }
    });

    const cutoutUrl = await blobToDataUrl(cutoutBlob);
    const resizedPng = await resizeDataUrlToPng(cutoutUrl, 600);
    state.pendingDataUrl = resizedPng;

    const previewImg = document.getElementById('item-preview-img');
    if (previewImg) previewImg.src = state.pendingDataUrl;

    setStatusText('Background removed — PNG cutout ready!', true);
  } catch (err) {
    console.error('Background removal failed:', err);
    setStatusText(`Auto BG removal skipped (${err?.message || 'error'}). Original photo kept.`, true);
  } finally {
    state.isProcessingBg = false;
    updateModalActionStates();
  }
}

function getFilteredSlotItems(slot) {
  const vibe = document.getElementById('shuffle-vibe-filter')?.value || 'all';
  return items.filter((it) => it.category === slot && (vibe === 'all' || it.vibe === vibe));
}

function renderShuffleDeck() {
  const showOuterwear = Boolean(document.getElementById('toggle-outerwear')?.checked);
  const outerwearSlot = document.getElementById('slot-outerwear');
  const outerwearCaption = document.getElementById('name-outerwear');

  if (outerwearSlot) {
    outerwearSlot.style.display = showOuterwear ? 'flex' : 'none';
  }
  if (outerwearCaption) {
    outerwearCaption.style.display = showOuterwear ? 'inline' : 'none';
  }

  for (const slot of SLOTS) {
    const pool = getFilteredSlotItems(slot);
    const previewEl = document.getElementById(`preview-${slot}`);
    const nameEl = document.getElementById(`name-${slot}`);
    const layerEl = document.getElementById(`slot-${slot}`);

    if (layerEl && layerEl.classList) {
      layerEl.classList.toggle('locked', Boolean(state.locked[slot]));
    }

    if (!pool.length) {
      if (previewEl) {
        previewEl.innerHTML = `<span class="empty-slot-pill">No ${slot}</span>`;
      }
      if (nameEl) {
        nameEl.textContent = slot === 'outerwear' ? '' : `No ${slot}`;
      }
      continue;
    }

    state.indices[slot] = ((state.indices[slot] % pool.length) + pool.length) % pool.length;
    const current = pool[state.indices[slot]];
    if (previewEl) {
      previewEl.innerHTML = `<img src="${current.image}" alt="${current.name}" />`;
    }
    if (nameEl) {
      nameEl.textContent = slot === 'outerwear'
        ? `${current.name} (${current.wears || 0}×) · `
        : `${current.name} (${current.wears || 0}×)`;
    }
  }
}

function stepSlot(slot, dir) {
  state.indices[slot] += dir;
  renderShuffleDeck();
}

function shuffleUnlocked() {
  for (const slot of SLOTS) {
    if (state.locked[slot]) continue;
    const pool = getFilteredSlotItems(slot);
    if (pool.length > 1) {
      let nextIdx;
      do {
        nextIdx = Math.floor(Math.random() * pool.length);
      } while (nextIdx === state.indices[slot]);
      state.indices[slot] = nextIdx;
    }
  }
  renderShuffleDeck();
}

function getCurrentOutfitItems() {
  const showOuterwear = Boolean(document.getElementById('toggle-outerwear')?.checked);
  const activeSlots = showOuterwear ? SLOTS : ['top', 'bottom', 'shoes'];
  const selected = [];
  for (const slot of activeSlots) {
    const pool = getFilteredSlotItems(slot);
    if (pool.length) selected.push(pool[state.indices[slot]]);
  }
  return selected;
}

function renderCloset() {
  const cat = document.getElementById('closet-category-filter')?.value || 'all';
  const grid = document.getElementById('closet-grid');
  if (!grid) return;
  const filtered = items.filter((it) => cat === 'all' || it.category === cat);

  grid.innerHTML = filtered.length
    ? filtered.map((it) => `
      <div class="closet-item">
        <button type="button" class="delete-item-btn" data-del-item="${it.id}" aria-label="Delete ${it.name}">✕</button>
        <img src="${it.image}" alt="${it.name}" />
        <div class="item-title">${it.name}</div>
        <div class="item-meta">${it.category} · ${it.wears || 0}×</div>
      </div>
    `).join('')
    : `<p class="section-hint">No pieces yet. Tap "+ Add Piece" to start your studio closet.</p>`;
}

function renderOutfits() {
  const list = document.getElementById('outfits-list');
  if (!list) return;
  if (!outfits.length) {
    list.innerHTML = `<p class="section-hint">No saved outfits yet. Shuffle a fit and tap "♥ Save".</p>`;
    return;
  }

  list.innerHTML = outfits.map((o) => {
    const pieceObjs = o.itemIds.map((id) => items.find((i) => i.id === id)).filter(Boolean);
    const isTrip = tripOutfitIds.has(o.id);
    return `
      <div class="outfit-card ${isTrip ? 'selected-for-trip' : ''}" data-toggle-trip="${o.id}">
        <div class="outfit-thumbs">
          ${pieceObjs.map((p) => `<img src="${p.image}" alt="${p.name}" />`).join('')}
        </div>
        <div class="outfit-footer">
          <span>
            ${isTrip ? '<span class="trip-badge">✓ Trip</span>' : ''}
            ${pieceObjs.map((p) => p.name).join(' + ')}
          </span>
          <button type="button" class="icon-btn" data-del-outfit="${o.id}">Delete</button>
        </div>
      </div>
    `;
  }).join('');
}

function renderPackingList() {
  const ul = document.getElementById('packing-list');
  const summary = document.getElementById('pack-summary');
  if (!ul || !summary) return;
  const uniqueIds = new Set();

  for (const outfitId of tripOutfitIds) {
    const outfit = outfits.find((o) => o.id === outfitId);
    if (outfit) outfit.itemIds.forEach((id) => uniqueIds.add(id));
  }

  const packPieces = [...uniqueIds].map((id) => items.find((i) => i.id === id)).filter(Boolean);

  if (!packPieces.length) {
    summary.textContent = 'Select saved outfits in the Outfits tab to auto-build a deduplicated packing list.';
    ul.innerHTML = '';
    return;
  }

  summary.textContent = `${tripOutfitIds.size} outfits selected → ${packPieces.length} unique pieces to pack.`;
  ul.innerHTML = packPieces.map((p) => {
    const checked = packedItemIds.has(p.id);
    return `
      <li class="pack-row ${checked ? 'checked' : ''}" data-toggle-pack="${p.id}">
        <input type="checkbox" ${checked ? 'checked' : ''} />
        <img src="${p.image}" alt="${p.name}" />
        <div>
          <strong>${p.name}</strong>
          <div class="item-meta">${p.category}</div>
        </div>
      </li>
    `;
  }).join('');
}

function attachSwipeGestures() {
  document.querySelectorAll('.garment-layer').forEach((layer) => {
    let startX = 0;
    let startY = 0;

    layer.addEventListener('touchstart', (e) => {
      const touch = e.changedTouches?.[0];
      if (!touch) return;
      startX = touch.clientX;
      startY = touch.clientY;
    }, { passive: true });

    layer.addEventListener('touchend', (e) => {
      const touch = e.changedTouches?.[0];
      if (!touch) return;
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      if (Math.abs(dx) > 36 && Math.abs(dx) > Math.abs(dy)) {
        const slot = layer.dataset.slot;
        if (slot) stepSlot(slot, dx < 0 ? 1 : -1);
      }
    }, { passive: true });
  });
}

function resetAddModalState() {
  const nameInput = document.getElementById('item-name');
  const photoInput = document.getElementById('item-photo-input');
  state.pendingDataUrl = null;
  state.originalPreparedDataUrl = null;
  state.isProcessingBg = false;
  if (nameInput) nameInput.value = '';
  if (photoInput) photoInput.value = '';
  setHidden('item-preview-img', true);
  setHidden('photo-placeholder', false);
  setHidden('bg-actions', true);
  setStatusText('', false);
  updateModalActionStates();
}

async function init() {
  showVersionBadge();
  attachSwipeGestures();
  try {
    items = await getAll('items');
    outfits = await getAll('outfits');
  } catch (err) {
    console.error('Failed to load database:', err);
  }
  renderShuffleDeck();
  renderCloset();
  renderOutfits();
  renderPackingList();
}

document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList?.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList?.remove('active'));
    btn.classList?.add('active');
    document.getElementById(`tab-${btn.dataset.tab}`)?.classList?.add('active');
  });
});

document.getElementById('btn-shuffle')?.addEventListener('click', shuffleUnlocked);
document.getElementById('shuffle-vibe-filter')?.addEventListener('change', renderShuffleDeck);
document.getElementById('toggle-outerwear')?.addEventListener('change', renderShuffleDeck);

document.querySelectorAll('.lock-btn').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const slot = btn.dataset.lock;
    state.locked[slot] = !state.locked[slot];
    btn.textContent = state.locked[slot] ? '🔒' : '🔓';
    renderShuffleDeck();
  });
});

document.querySelectorAll('.step-btn').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    stepSlot(btn.dataset.step, Number(btn.dataset.dir));
  });
});

document.getElementById('btn-save-outfit')?.addEventListener('click', async () => {
  const current = getCurrentOutfitItems();
  if (current.length < 2) return alert('Add at least 2 pieces to save an outfit!');
  const outfit = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    itemIds: current.map((i) => i.id),
    createdAt: Date.now()
  };
  await putRecord('outfits', outfit);
  outfits.push(outfit);
  renderOutfits();
  alert('Outfit saved!');
});

document.getElementById('btn-wear-today')?.addEventListener('click', async () => {
  const current = getCurrentOutfitItems();
  if (!current.length) return;
  for (const piece of current) {
    piece.wears = (piece.wears || 0) + 1;
    await putRecord('items', piece);
  }
  renderShuffleDeck();
  renderCloset();
  alert('Logged wear count for today’s fit!');
});

document.getElementById('btn-open-add')?.addEventListener('click', () => {
  resetAddModalState();
  setHidden('add-modal', false);
});

document.getElementById('btn-close-add')?.addEventListener('click', () => {
  setHidden('add-modal', true);
});

document.getElementById('item-photo-input')?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  state.isProcessingBg = true;
  updateModalActionStates();
  setStatusText('Preparing photo...', true);

  try {
    const { dataUrl, alreadyTransparent } = await prepareClothingImage(file, 600);
    state.originalPreparedDataUrl = dataUrl;
    state.pendingDataUrl = dataUrl;

    const previewImg = document.getElementById('item-preview-img');
    if (previewImg) previewImg.src = state.pendingDataUrl;
    setHidden('item-preview-img', false);
    setHidden('photo-placeholder', true);
    setHidden('bg-actions', false);

    if (alreadyTransparent) {
      state.isProcessingBg = false;
      updateModalActionStates();
      setStatusText('Transparent PNG detected — kept existing cutout.', true);
      return;
    }

    await runBackgroundRemoval(dataUrl);
  } catch (err) {
    console.error('Photo processing error:', err);
    const msg = err && err.message ? err.message : String(err || 'Unknown error');
    state.isProcessingBg = false;
    updateModalActionStates();
    setStatusText(`Could not load photo: ${msg}`, true);
  }
});

document.getElementById('btn-remove-bg')?.addEventListener('click', async () => {
  if (!state.originalPreparedDataUrl || state.isProcessingBg) return;
  await runBackgroundRemoval(state.originalPreparedDataUrl);
});

document.getElementById('btn-keep-original')?.addEventListener('click', () => {
  if (!state.originalPreparedDataUrl || state.isProcessingBg) return;
  state.pendingDataUrl = state.originalPreparedDataUrl;
  const previewImg = document.getElementById('item-preview-img');
  if (previewImg) previewImg.src = state.pendingDataUrl;
  setStatusText('Reverted to original prepared photo.', true);
  updateModalActionStates();
});

document.getElementById('btn-save-item')?.addEventListener('click', async () => {
  if (!state.pendingDataUrl || state.isProcessingBg) {
    setStatusText('Please select a photo first.', true);
    return;
  }
  state.isProcessingBg = true;
  updateModalActionStates();

  try {
    const nameInput = document.getElementById('item-name');
    const name = (nameInput?.value || '').trim() || 'Untitled Piece';
    const category = document.getElementById('item-category')?.value || 'top';
    const vibe = document.getElementById('item-vibe')?.value || 'casual';

    const newItem = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      category,
      vibe,
      image: state.pendingDataUrl,
      wears: 0,
      createdAt: Date.now()
    };

    await putRecord('items', newItem);
    items.push(newItem);

    resetAddModalState();
    setHidden('add-modal', true);

    renderShuffleDeck();
    renderCloset();
  } catch (err) {
    console.error('Save item error:', err);
    const msg = err && err.message ? err.message : String(err || 'Unknown error');
    setStatusText(`Save failed: ${msg}`, true);
    state.isProcessingBg = false;
    updateModalActionStates();
  }
});

document.getElementById('closet-category-filter')?.addEventListener('change', renderCloset);

document.getElementById('closet-grid')?.addEventListener('click', async (e) => {
  const delBtn = e.target.closest('[data-del-item]');
  if (!delBtn) return;
  e.preventDefault();
  e.stopPropagation();

  const delId = delBtn.dataset.delItem;
  const targetItem = items.find((i) => String(i.id) === String(delId));
  const itemName = targetItem ? targetItem.name : 'this piece';

  if (!window.confirm(`Delete "${itemName}" from your closet?`)) return;

  try {
    await deleteRecord('items', delId);
    items = items.filter((i) => String(i.id) !== String(delId));

    for (const outfit of outfits) {
      if (outfit.itemIds.some((id) => String(id) === String(delId))) {
        outfit.itemIds = outfit.itemIds.filter((id) => String(id) !== String(delId));
        await putRecord('outfits', outfit);
      }
    }

    packedItemIds.delete(delId);
    localStorage.setItem('packedItemIds', JSON.stringify([...packedItemIds]));

    renderCloset();
    renderShuffleDeck();
    renderOutfits();
    renderPackingList();
  } catch (err) {
    console.error('Delete item failed:', err);
    alert(`Could not delete piece: ${err?.message || err}`);
  }
});

document.getElementById('outfits-list')?.addEventListener('click', async (e) => {
  const delOutfitId = e.target.dataset?.delOutfit;
  if (delOutfitId) {
    e.stopPropagation();
    await deleteRecord('outfits', delOutfitId);
    outfits = outfits.filter((o) => o.id !== delOutfitId);
    tripOutfitIds.delete(delOutfitId);
    localStorage.setItem('tripOutfitIds', JSON.stringify([...tripOutfitIds]));
    renderOutfits();
    renderPackingList();
    return;
  }

  const card = e.target.closest('[data-toggle-trip]');
  if (card) {
    const id = card.dataset.toggleTrip;
    if (tripOutfitIds.has(id)) tripOutfitIds.delete(id);
    else tripOutfitIds.add(id);
    localStorage.setItem('tripOutfitIds', JSON.stringify([...tripOutfitIds]));
    renderOutfits();
    renderPackingList();
  }
});

document.getElementById('packing-list')?.addEventListener('click', (e) => {
  const row = e.target.closest('[data-toggle-pack]');
  if (!row) return;
  const id = row.dataset.togglePack;
  if (packedItemIds.has(id)) packedItemIds.delete(id);
  else packedItemIds.add(id);
  localStorage.setItem('packedItemIds', JSON.stringify([...packedItemIds]));
  renderPackingList();
});

document.getElementById('btn-clear-pack')?.addEventListener('click', () => {
  packedItemIds.clear();
  localStorage.setItem('packedItemIds', '[]');
  renderPackingList();
});

document.getElementById('btn-export')?.addEventListener('click', async () => {
  const json = await exportBackupJSON();
  const blob = new Blob([json], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `pocketcloset-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
});

document.getElementById('import-file')?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const text = await file.text();
  await importBackupJSON(text);
  await init();
  alert('Backup restored!');
});

init();
