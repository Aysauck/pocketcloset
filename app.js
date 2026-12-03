import { getAll, putRecord, deleteRecord, exportBackupJSON, importBackupJSON } from './db.js';

let items = [];
let outfits = [];
let tripOutfitIds = new Set(JSON.parse(localStorage.getItem('tripOutfitIds') || '[]'));
let packedItemIds = new Set(JSON.parse(localStorage.getItem('packedItemIds') || '[]'));

const SLOTS = ['outerwear', 'top', 'bottom', 'shoes'];
const state = {
  indices: { outerwear: 0, top: 0, bottom: 0, shoes: 0 },
  locked: { outerwear: false, top: false, bottom: false, shoes: false },
  pendingDataUrl: null
};

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(console.error);
}
if (navigator.storage?.persist) {
  navigator.storage.persist().catch(() => {});
}

// --- IMAGE PROCESSING: Resize -> AI Background Removal -> Auto-Trim -> WebP ---
function resizeImageToBlob(file, maxDim = 800) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => resolve(blob), 'image/png');
    };
    img.src = URL.createObjectURL(file);
  });
}

function trimTransparentBoundsAndCompress(blob) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const w = img.width;
      const h = img.height;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);

      const { data } = ctx.getImageData(0, 0, w, h);
      let minX = w, minY = h, maxX = 0, maxY = 0;
      let hasOpaque = false;

      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const alpha = data[(y * w + x) * 4 + 3];
          if (alpha > 20) {
            hasOpaque = true;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }

      if (!hasOpaque) {
        resolve(canvas.toDataURL('image/webp', 0.85));
        return;
      }

      const pad = 12;
      const cropX = Math.max(0, minX - pad);
      const cropY = Math.max(0, minY - pad);
      const cropW = Math.min(w - cropX, maxX - minX + pad * 2);
      const cropH = Math.min(h - cropY, maxY - minY + pad * 2);

      const trimmed = document.createElement('canvas');
      trimmed.width = cropW;
      trimmed.height = cropH;
      trimmed.getContext('2d').drawImage(canvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
      resolve(trimmed.toDataURL('image/webp', 0.85));
    };
    img.src = URL.createObjectURL(blob);
  });
}

async function processUploadedPhoto(file, removeBg) {
  const statusEl = document.getElementById('processing-status');
  statusEl.classList.remove('hidden');
  statusEl.textContent = 'Resizing photo...';

  const resizedBlob = await resizeImageToBlob(file, 760);

  if (!removeBg) {
    statusEl.classList.add('hidden');
    return await trimTransparentBoundsAndCompress(resizedBlob);
  }

  try {
    statusEl.textContent = 'Removing background (downloads model on 1st use)...';
    const { removeBackground } = await import('https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.4.5/+esm');
    const cutoutBlob = await removeBackground(resizedBlob, { model: 'small' });
    statusEl.textContent = 'Trimming edges...';
    const finalDataUrl = await trimTransparentBoundsAndCompress(cutoutBlob);
    statusEl.classList.add('hidden');
    return finalDataUrl;
  } catch (err) {
    console.warn('Background removal fallback triggered:', err);
    statusEl.textContent = 'AI cutout unavailable offline—saved original photo.';
    setTimeout(() => statusEl.classList.add('hidden'), 2500);
    return await trimTransparentBoundsAndCompress(resizedBlob);
  }
}

// --- SHUFFLE & RENDERING ---
function getFilteredSlotItems(slot) {
  const vibe = document.getElementById('shuffle-vibe-filter').value;
  return items.filter((it) => it.category === slot && (vibe === 'all' || it.vibe === vibe));
}

function renderShuffleDeck() {
  const showOuterwear = document.getElementById('toggle-outerwear').checked;
  document.getElementById('slot-outerwear').style.display = showOuterwear ? 'block' : 'none';

  for (const slot of SLOTS) {
    const pool = getFilteredSlotItems(slot);
    const previewEl = document.getElementById(`preview-${slot}`);
    const nameEl = document.getElementById(`name-${slot}`);
    const cardEl = document.getElementById(`slot-${slot}`);
    cardEl.classList.toggle('locked', state.locked[slot]);

    if (!pool.length) {
      previewEl.innerHTML = `No ${slot}s match filter`;
      nameEl.textContent = '—';
      continue;
    }

    state.indices[slot] = ((state.indices[slot] % pool.length) + pool.length) % pool.length;
    const current = pool[state.indices[slot]];
    previewEl.innerHTML = `<img src="${current.image}" alt="${current.name}" />`;
    nameEl.textContent = `${current.name} (${current.wears || 0}×)`;
  }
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
  const showOuterwear = document.getElementById('toggle-outerwear').checked;
  const activeSlots = showOuterwear ? SLOTS : ['top', 'bottom', 'shoes'];
  const selected = [];
  for (const slot of activeSlots) {
    const pool = getFilteredSlotItems(slot);
    if (pool.length) selected.push(pool[state.indices[slot]]);
  }
  return selected;
}

function renderCloset() {
  const cat = document.getElementById('closet-category-filter').value;
  const grid = document.getElementById('closet-grid');
  const filtered = items.filter((it) => cat === 'all' || it.category === cat);

  grid.innerHTML = filtered.length
    ? filtered.map((it) => `
      <div class="closet-item">
        <button class="delete-item-btn" data-del-item="${it.id}">✕</button>
        <img src="${it.image}" alt="${it.name}" />
        <div class="item-title">${it.name}</div>
        <div class="item-meta">${it.category} · ${it.vibe} · ${it.wears || 0} wears</div>
      </div>
    `).join('')
    : `<p class="section-hint">No items yet. Tap "+ Add Piece" to start!</p>`;
}

function renderOutfits() {
  const list = document.getElementById('outfits-list');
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
          <span>${pieceObjs.map((p) => p.name).join(' + ')}</span>
          <button class="icon-btn" data-del-outfit="${o.id}">Delete</button>
        </div>
      </div>
    `;
  }).join('');
}

function renderPackingList() {
  const ul = document.getElementById('packing-list');
  const summary = document.getElementById('pack-summary');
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

// --- EVENT WIRING ---
async function init() {
  items = await getAll('items');
  outfits = await getAll('outfits');
  renderShuffleDeck();
  renderCloset();
  renderOutfits();
  renderPackingList();
}

document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
  });
});

document.getElementById('btn-shuffle').addEventListener('click', shuffleUnlocked);
document.getElementById('shuffle-vibe-filter').addEventListener('change', renderShuffleDeck);
document.getElementById('toggle-outerwear').addEventListener('change', renderShuffleDeck);

document.querySelectorAll('.lock-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const slot = btn.dataset.lock;
    state.locked[slot] = !state.locked[slot];
    btn.textContent = state.locked[slot] ? '🔒' : '🔓';
    renderShuffleDeck();
  });
});

document.querySelectorAll('.step-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const slot = btn.dataset.step;
    state.indices[slot] += Number(btn.dataset.dir);
    renderShuffleDeck();
  });
});

document.getElementById('btn-save-outfit').addEventListener('click', async () => {
  const current = getCurrentOutfitItems();
  if (current.length < 2) return alert('Add at least 2 pieces to save an outfit!');
  const outfit = {
    id: crypto.randomUUID(),
    itemIds: current.map((i) => i.id),
    createdAt: Date.now()
  };
  await putRecord('outfits', outfit);
  outfits.push(outfit);
  renderOutfits();
  alert('Outfit saved!');
});

document.getElementById('btn-wear-today').addEventListener('click', async () => {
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

const addModal = document.getElementById('add-modal');
document.getElementById('btn-open-add').addEventListener('click', () => addModal.classList.remove('hidden'));
document.getElementById('btn-close-add').addEventListener('click', () => addModal.classList.add('hidden'));

document.getElementById('item-photo-input').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const saveBtn = document.getElementById('btn-save-item');
  saveBtn.disabled = true;

  const removeBg = document.getElementById('auto-remove-bg').checked;
  state.pendingDataUrl = await processUploadedPhoto(file, removeBg);

  const previewImg = document.getElementById('item-preview-img');
  previewImg.src = state.pendingDataUrl;
  previewImg.classList.remove('hidden');
  document.getElementById('photo-placeholder').classList.add('hidden');
  saveBtn.disabled = false;
});

document.getElementById('btn-save-item').addEventListener('click', async () => {
  if (!state.pendingDataUrl) return;
  const name = document.getElementById('item-name').value.trim() || 'Untitled Piece';
  const category = document.getElementById('item-category').value;
  const vibe = document.getElementById('item-vibe').value;

  const newItem = {
    id: crypto.randomUUID(),
    name,
    category,
    vibe,
    image: state.pendingDataUrl,
    wears: 0,
    createdAt: Date.now()
  };

  await putRecord('items', newItem);
  items.push(newItem);

  state.pendingDataUrl = null;
  document.getElementById('item-name').value = '';
  document.getElementById('item-photo-input').value = '';
  document.getElementById('item-preview-img').classList.add('hidden');
  document.getElementById('photo-placeholder').classList.remove('hidden');
  document.getElementById('btn-save-item').disabled = true;
  addModal.classList.add('hidden');

  renderShuffleDeck();
  renderCloset();
});

document.getElementById('closet-category-filter').addEventListener('change', renderCloset);

document.getElementById('closet-grid').addEventListener('click', async (e) => {
  const delId = e.target.dataset.delItem;
  if (!delId) return;
  await deleteRecord('items', delId);
  items = items.filter((i) => i.id !== delId);
  renderCloset();
  renderShuffleDeck();
  renderOutfits();
  renderPackingList();
});

document.getElementById('outfits-list').addEventListener('click', async (e) => {
  const delOutfitId = e.target.dataset.delOutfit;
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

document.getElementById('packing-list').addEventListener('click', (e) => {
  const row = e.target.closest('[data-toggle-pack]');
  if (!row) return;
  const id = row.dataset.togglePack;
  if (packedItemIds.has(id)) packedItemIds.delete(id);
  else packedItemIds.add(id);
  localStorage.setItem('packedItemIds', JSON.stringify([...packedItemIds]));
  renderPackingList();
});

document.getElementById('btn-clear-pack').addEventListener('click', () => {
  packedItemIds.clear();
  localStorage.setItem('packedItemIds', '[]');
  renderPackingList();
});

document.getElementById('btn-export').addEventListener('click', async () => {
  const json = await exportBackupJSON();
  const blob = new Blob([json], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `pocketcloset-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
});

document.getElementById('import-file').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const text = await file.text();
  await importBackupJSON(text);
  await init();
  alert('Backup restored!');
});

init();
