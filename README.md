# PocketCloset

An offline-first mobile Progressive Web App (PWA) for outfit shuffling, flat-lay collage styling, closet management, saved outfits, and trip packing lists—built to run on GitHub Pages with local browser storage (IndexedDB).

## Features

- **Shuffle Fit Studio:** Cycle or lock individual clothing slots (`Top`, `Bottom`, `Shoes`, plus optional `Layers` and `Accs` slots), filter by vibe (`Casual`, `Smart Casual`, `Work`, `Gym / Active`, `Date Night`), and shuffle unlocked pieces.
- **Flat-Lay Collage Board:** Displays garments in a clean studio layout with automatic transparent-margin trimming and responsive scaling for core and layered outfits.
- **Closet Management:** Add clothing pieces with photo previews, optional client-side background removal (`@imgly/background-removal`), category/vibe tags, wear counts, and category filtering.
- **Saved Outfits & Trip Pack:** Save complete looks, toggle outfits into your trip selection, and auto-generate a deduplicated checklist in the **Pack** tab.
- **Offline Storage & JSON Backup:** Persists wardrobe items and outfits locally via IndexedDB and supports exporting/restoring full JSON backups.

## Project Structure

- `index.html` — App layout, modals, and bottom navigation
- `style.css` — Studio theme, flat-lay collage sizing, and responsive mobile styles
- `app.js` — Outfit shuffling, background removal/trimming, closet/outfit/packing logic, and UI state
- `db.js` — IndexedDB helpers and JSON backup/restore utilities
- `manifest.json` — PWA metadata and icons
- `sw.js` — Service worker for offline caching

## Deployment on GitHub Pages

1. Push `index.html`, `style.css`, `app.js`, `db.js`, `manifest.json`, and `sw.js` to your repository branch.
2. Open **Settings → Pages** in GitHub and select your deploy branch and root folder (`/ (root)`).
3. Visit your published `https://aysauck.github.io/pocketcloset/` URL on mobile or desktop.
