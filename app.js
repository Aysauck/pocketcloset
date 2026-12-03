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

    // Clean up deleted item ID from any saved outfits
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
