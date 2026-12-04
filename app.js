import { getAll, putRecord, deleteRecord, exportBackupJSON, importBackupJSON } from './db.js';

const APP_VERSION = 'v20';
const BG_REMOVAL_ESM_URL = 'https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.5.5/+esm';

const LOCK_ICON_SVG = `
  <svg class="ui-icon-sm" viewBox="0 0 24 24" aria-hidden="true">
    <rect x="5" y="11" width="14" height="9" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 8 0v4" />
  </svg>
`;

const UNLOCK_ICON_SVG = `
  <svg class="ui-icon-sm" viewBox="0 0 24 24" aria-hidden="true">
    <rect x="5" y="11" width="14" height="9" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 7.6-1.7" />
  </svg>
`;

const CLOSE_ICON_SVG = `
  <svg class="ui-icon-sm" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M6 6l12 12M18 6 6 18" />
  </svg>
`;

const PLUS_ICON_SVG = `
  <svg class="ui-icon-sm" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M12 5v14M5 12h14" />
  </svg>
`;

const PREV_ICON_SVG = `
  <svg class="ui-icon-md" viewBox="0 0 24 24" aria-hidden="true">
    <path d="m15 6-6 6 6 6" />
  </svg>
`;

const NEXT_ICON_SVG = `
  <svg class="ui-icon-md" viewBox="0 0 24 24" aria-hidden="true">
    <path d="m9 6 6 6-6 6" />
  </svg>
`;

let items = [];
let outfits = [];
let tripOutfitIds = new Set(JSON.parse(localStorage.getItem('tripOutfitIds') || '[]'));
let packedItemIds = new Set(JSON.parse(localStorage.getItem('packedItemIds') || '[]'));
let removeBgModulePromise = null;
const trimmedImageCache = new Map();

const CORE_SLOTS = ['top', 'bottom', 'shoes'];
const state = {
  layerIds: ['outerwear_1'],
  layerCounter: 1,
  accessoryIds: ['accessory_1'],
  accessoryCounter: 1,
  indices: {
    top: 0,
    bottom: 0,
    shoes: 0,
    outerwear_1: 0,
    accessory_1: 0
  },
  locked: {
    top: false,
    bottom: false,
    shoes: false,
    outerwear_1: false,
    accessory_1: false
  },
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

function trimTransparentBounds(dataUrl, alphaThreshold = 20, pad = 2) {
  if (!dataUrl || typeof dataUrl !== 'string') return Promise.resolve(dataUrl);
  if (trimmedImageCache.has(dataUrl)) {
    return Promise.resolve(trimmedImageCache.get(dataUrl));
  }

  return loadImage(dataUrl)
    .then((img) => {
      const w = img.width || 1;
      const h = img.height || 1;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);

      const { data } = ctx.getImageData(0, 0, w, h);
      let top = h;
      let left = w;
      let right = -1;
      let bottom = -1;

      for (let y = 0; y < h; y += 1) {
        const rowOffset = y * w * 4;
        for (let x = 0; x < w; x += 1) {
          const alpha = data[rowOffset + x * 4 + 3];
          if (alpha > alphaThreshold) {
            if (x < left) left = x;
            if (x > right) right = x;
            if (y < top) top = y;
            if (y > bottom) bottom = y;
          }
        }
      }

      if (right < left || bottom < top) {
        trimmedImageCache.set(dataUrl, dataUrl);
        return dataUrl;
      }

      const cropLeft = Math.max(0, left - pad);
      const cropTop = Math.max(0, top - pad);
      const cropRight = Math.min(w - 1, right + pad);
      const cropBottom = Math.min(h - 1, bottom + pad);
      const cropW = cropRight - cropLeft + 1;
      const cropH = cropBottom - cropTop + 1;

      const outCanvas = document.createElement('canvas');
      outCanvas.width = cropW;
      outCanvas.height = cropH;
      const outCtx = outCanvas.getContext('2d');
      outCtx.drawImage(img, cropLeft, cropTop, cropW, cropH, 0, 0, cropW, cropH);

      const trimmedUrl = outCanvas.toDataURL('image/png');
      trimmedImageCache.set(dataUrl, trimmedUrl);
      return trimmedUrl;
    })
    .catch(() => dataUrl);
}

async function resizeDataUrlToPng(dataUrl, maxDim = 600) {
  const trimmed = await trimTransparentBounds(dataUrl);
  const img = await loadImage(trimmed);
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
  let dataUrl = file.type === 'image/png'
    ? canvas.toDataURL('image/png')
    : canvas.toDataURL('image/jpeg', 0.82);

  if (alreadyTransparent) {
    dataUrl = await trimTransparentBounds(dataUrl);
  }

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

    setStatusText('Background removed & trimmed — PNG cutout ready!', true);
  } catch (err) {
    console.error('Background removal failed:', err);
    setStatusText(`Auto BG removal skipped (${err?.message || 'error'}). Original photo kept.`, true);
  } finally {
    state.isProcessingBg = false;
    updateModalActionStates();
  }
}

function getFilteredCategoryItems(category) {
  const vibe = document.getElementById('shuffle-vibe-filter')?.value || 'all';
  return items.filter((it) => it.category === category && (vibe === 'all' || it.vibe === vibe));
}

function getSlotPiece(slotKey, category) {
  const pool = getFilteredCategoryItems(category);
  if (!pool.length) return null;
  state.indices[slotKey] = (((state.indices[slotKey] || 0) % pool.length) + pool.length) % pool.length;
  return pool[state.indices[slotKey]];
}

function renderPieceHtml(piece, emptyLabel) {
  if (!piece) {
    return `<span class="collage-empty">${emptyLabel}</span>`;
  }
  const cachedSrc = trimmedImageCache.get(piece.image) || piece.image;
  return `<img src="${cachedSrc}" alt="${piece.name}" data-trim-src="${piece.image}" />`;
}

async function hydrateCollageTrims(container) {
  if (!container) return;
  const imgs = [...container.querySelectorAll('img[data-trim-src]')];
  for (const imgEl of imgs) {
    const rawSrc = imgEl.dataset.trimSrc;
    if (!rawSrc || trimmedImageCache.has(rawSrc)) continue;
    const trimmed = await trimTransparentBounds(rawSrc);
    if (imgEl.isConnected && imgEl.dataset.trimSrc === rawSrc && trimmed !== rawSrc) {
      imgEl.src = trimmed;
    }
  }
}

function renderSlotRowHtml({ slotKey, roleLabel, piece, emptyLabel, canRemove = false, slotKind = '' }) {
  const isLocked = Boolean(state.locked[slotKey]);
  return `
    <div class="slot-row" data-slot-key="${slotKey}">
      <div class="slot-row-info">
        <span class="slot-role">${roleLabel}</span>
        <span class="slot-piece-name ${piece ? '' : 'empty'}">${piece ? piece.name : emptyLabel}</span>
        ${piece ? `<span class="slot-wear-count">${piece.wears || 0}×</span>` : ''}
      </div>
      <div class="slot-row-actions">
        <button type="button" class="row-mini-btn ${isLocked ? 'locked' : ''}" data-lock-key="${slotKey}" aria-label="Lock ${roleLabel}" title="Lock piece">
          ${isLocked ? LOCK_ICON_SVG : UNLOCK_ICON_SVG}
        </button>
        <button type="button" class="row-mini-btn" data-step-key="${slotKey}" data-dir="-1" aria-label="Previous ${roleLabel}" title="Previous">
          ${PREV_ICON_SVG}
        </button>
        <button type="button" class="row-mini-btn" data-step-key="${slotKey}" data-dir="1" aria-label="Next ${roleLabel}" title="Next">
          ${NEXT_ICON_SVG}
        </button>
        ${canRemove ? `
          <button type="button" class="row-mini-btn" data-remove-slot="${slotKey}" data-slot-kind="${slotKind}" aria-label="Remove ${roleLabel}" title="Remove slot">
            ${CLOSE_ICON_SVG}
          </button>
        ` : ''}
      </div>
    </div>
  `;
}

function renderShuffleDeck() {
  const showLayers = Boolean(document.getElementById('toggle-outerwear')?.checked);
  const showAccessory = Boolean(document.getElementById('toggle-accessory')?.checked);
  const hasExtras = showLayers || showAccessory;

  if (showLayers && !state.layerIds.length) {
    state.layerCounter += 1;
    const id = `outerwear_${state.layerCounter}`;
    state.layerIds.push(id);
    state.indices[id] = 0;
    state.locked[id] = false;
  }

  if (showAccessory && !state.accessoryIds.length) {
    state.accessoryCounter += 1;
    const id = `accessory_${state.accessoryCounter}`;
    state.accessoryIds.push(id);
    state.indices[id] = 0;
    state.locked[id] = false;
  }

  const topPiece = getSlotPiece('top', 'top');
  const bottomPiece = getSlotPiece('bottom', 'bottom');
  const shoesPiece = getSlotPiece('shoes', 'shoes');

  const boardEl = document.getElementById('collage-board');
  const leftEl = document.getElementById('collage-left');
  const topEl = document.getElementById('collage-top');
  const bottomEl = document.getElementById('collage-bottom');
  const coreShoesEl = document.getElementById('collage-core-shoes');

  if (topEl) topEl.innerHTML = renderPieceHtml(topPiece, 'No top');
  if (bottomEl) bottomEl.innerHTML = renderPieceHtml(bottomPiece, 'No bottom');

  const leftSlots = [];
  if (showLayers) {
    state.layerIds.forEach((id, idx) => {
      leftSlots.push({
        slotKey: id,
        roleLabel: state.layerIds.length > 1 ? `Layer ${idx + 1}` : 'Layer',
        piece: getSlotPiece(id, 'outerwear'),
        emptyLabel: 'No outerwear',
        canRemove: true,
        slotKind: 'layer'
      });
    });
  }
  if (showAccessory) {
    state.accessoryIds.forEach((id, idx) => {
      leftSlots.push({
        slotKey: id,
        roleLabel: state.accessoryIds.length > 1 ? `Acc ${idx + 1}` : 'Acc',
        piece: getSlotPiece(id, 'accessory'),
        emptyLabel: 'No accessory',
        canRemove: true,
        slotKind: 'accessory'
      });
    });
  }

  if (!hasExtras) {
    boardEl?.classList?.add('core-only');
    boardEl?.classList?.remove('compact-left');
    setHidden(leftEl, true);
    if (leftEl) leftEl.innerHTML = '';
    setHidden(coreShoesEl, false);
    if (coreShoesEl) coreShoesEl.innerHTML = renderPieceHtml(shoesPiece, 'No shoes');
  } else {
    boardEl?.classList?.remove('core-only');
    leftSlots.push({
      slotKey: 'shoes',
      roleLabel: 'Shoes',
      piece: shoesPiece,
      emptyLabel: 'No shoes',
      canRemove: false,
      slotKind: ''
    });
    boardEl?.classList?.toggle('compact-left', leftSlots.length >= 3);
    setHidden(leftEl, false);
    if (leftEl) {
      leftEl.innerHTML = leftSlots
        .map((s) => `<div class="collage-piece collage-side">${renderPieceHtml(s.piece, s.emptyLabel)}</div>`)
        .join('');
    }
    setHidden(coreShoesEl, true);
    if (coreShoesEl) coreShoesEl.innerHTML = '';
  }

  hydrateCollageTrims(boardEl);

  const listEl = document.getElementById('slot-control-list');
  if (listEl) {
    const rows = [
      { slotKey: 'top', roleLabel: 'Top', piece: topPiece, emptyLabel: 'No top' },
      { slotKey: 'bottom', roleLabel: 'Bottom', piece: bottomPiece, emptyLabel: 'No bottom' }
    ];

    if (!hasExtras) {
      rows.push({ slotKey: 'shoes', roleLabel: 'Shoes', piece: shoesPiece, emptyLabel: 'No shoes' });
    } else {
      rows.push(...leftSlots);
    }

    const rowsHtml = rows.map((r) => renderSlotRowHtml(r));

    if (hasExtras) {
      const addBtns = [];
      if (showLayers) {
        addBtns.push(`
          <button type="button" class="pill-chip slot-add-pill" data-inline-add="layer">
            ${PLUS_ICON_SVG}
            <span>Add Layer</span>
          </button>
        `);
      }
      if (showAccessory) {
        addBtns.push(`
          <button type="button" class="pill-chip slot-add-pill" data-inline-add="accessory">
            ${PLUS_ICON_SVG}
            <span>Add Accessory</span>
          </button>
        `);
      }
      rowsHtml.push(`<div class="slot-list-add-row">${addBtns.join('')}</div>`);
    }

    listEl.innerHTML = rowsHtml.join('');
  }
}

function stepSlot(slotKey, dir) {
  state.indices[slotKey] = (state.indices[slotKey] || 0) + dir;
  renderShuffleDeck();
}

function shuffleUnlocked() {
  const showLayers = Boolean(document.getElementById('toggle-outerwear')?.checked);
  const showAccessory = Boolean(document.getElementById('toggle-accessory')?.checked);

  const activeSlots = [
    ...CORE_SLOTS.map((s) => ({ slotKey: s, category: s })),
    ...(showLayers ? state.layerIds.map((id) => ({ slotKey: id, category: 'outerwear' })) : []),
    ...(showAccessory ? state.accessoryIds.map((id) => ({ slotKey: id, category: 'accessory' })) : [])
  ];

  for (const { slotKey, category } of activeSlots) {
    if (state.locked[slotKey]) continue;
    const pool = getFilteredCategoryItems(category);
    if (pool.length > 1) {
      let nextIdx;
      do {
        nextIdx = Math.floor(Math.random() * pool.length);
      } while (nextIdx === state.indices[slotKey]);
      state.indices[slotKey] = nextIdx;
    }
  }
  renderShuffleDeck();
}

function getCurrentOutfitItems() {
  const showLayers = Boolean(document.getElementById('toggle-outerwear')?.checked);
  const showAccessory = Boolean(document.getElementById('toggle-accessory')?.checked);
  const selected = [];

  for (const slot of CORE_SLOTS) {
    const piece = getSlotPiece(slot, slot);
    if (piece) selected.push(piece);
  }

  if (showLayers) {
    for (const layerKey of state.layerIds) {
      const piece = getSlotPiece(layerKey, 'outerwear');
      if (piece) selected.push(piece);
    }
  }

  if (showAccessory) {
    for (const accKey of state.accessoryIds) {
      const piece = getSlotPiece(accKey, 'accessory');
      if (piece) selected.push(piece);
    }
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
        <button type="button" class="delete-item-btn" data-del-item="${it.id}" aria-label="Delete ${it.name}">${CLOSE_ICON_SVG}</button>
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
    list.innerHTML = `<p class="section-hint">No saved outfits yet. Shuffle a fit and tap "Save".</p>`;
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
            ${isTrip ? '<span class="trip-badge">Trip</span>' : ''}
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
document.getElementById('toggle-accessory')?.addEventListener('change', renderShuffleDeck);

document.getElementById('slot-control-list')?.addEventListener('click', (e) => {
  const inlineAddBtn = e.target.closest('[data-inline-add]');
  if (inlineAddBtn) {
    e.preventDefault();
    e.stopPropagation();
    const kind = inlineAddBtn.dataset.inlineAdd;
    if (kind === 'accessory') {
      state.accessoryCounter += 1;
      const newKey = `accessory_${state.accessoryCounter}`;
      state.accessoryIds.push(newKey);
      state.indices[newKey] = state.accessoryIds.length - 1;
      state.locked[newKey] = false;
    } else {
      state.layerCounter += 1;
      const newKey = `outerwear_${state.layerCounter}`;
      state.layerIds.push(newKey);
      state.indices[newKey] = state.layerIds.length - 1;
      state.locked[newKey] = false;
    }
    renderShuffleDeck();
    return;
  }

  const removeBtn = e.target.closest('[data-remove-slot]');
  if (removeBtn) {
    e.preventDefault();
    e.stopPropagation();
    const slotKey = removeBtn.dataset.removeSlot;
    const kind = removeBtn.dataset.slotKind;

    if (kind === 'accessory') {
      state.accessoryIds = state.accessoryIds.filter((id) => id !== slotKey);
      if (!state.accessoryIds.length) {
        const accToggle = document.getElementById('toggle-accessory');
        if (accToggle) accToggle.checked = false;
      }
    } else {
      state.layerIds = state.layerIds.filter((id) => id !== slotKey);
      if (!state.layerIds.length) {
        const layerToggle = document.getElementById('toggle-outerwear');
        if (layerToggle) layerToggle.checked = false;
      }
    }

    delete state.indices[slotKey];
    delete state.locked[slotKey];
    renderShuffleDeck();
    return;
  }

  const lockBtn = e.target.closest('[data-lock-key]');
  if (lockBtn) {
    e.preventDefault();
    e.stopPropagation();
    const slotKey = lockBtn.dataset.lockKey;
    state.locked[slotKey] = !state.locked[slotKey];
    renderShuffleDeck();
    return;
  }

  const stepBtn = e.target.closest('[data-step-key]');
  if (stepBtn) {
    e.preventDefault();
    e.stopPropagation();
    stepSlot(stepBtn.dataset.stepKey, Number(stepBtn.dataset.dir));
  }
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
      setStatusText('Transparent PNG detected & trimmed.', true);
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
