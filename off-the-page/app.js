"use strict";

const page = document.getElementById("page");
const feedback = document.getElementById("feedback");
const pinImages = ["736x", "originals", "474x", "236x"];
const originalPinImages = ["originals", "736x", "474x", "236x"];
const views = ["review", "gallery", "queue", "catalogue", "daydream"];
const items = new Map();
const pieceDrafts = new WeakMap();
const unavailableLinks = new Set();
const pinOrder = [];
const gridBatch = 96;
const minGridPhotoSize = 88;
const maxGridPhotoSize = 304;
const escape = value => String(value ?? "").replace(/[&<>"']/g, char => (
  {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[char]
));
const savedView = localStorage.getItem("outfitBook.view");
let view = {week:"queue", daydreamer:"daydream"}[savedView] ?? (views.includes(savedView) ? savedView : "review");
let selected = null;
let reviewId = Number(localStorage.getItem("outfitBook.reviewId")) || null;
let grid = false;
const previousGridPhotoSize = localStorage.getItem("outfitBook.compactGrid") === "false" ? 176 : 104;
let gridPhotoSize = Math.max(minGridPhotoSize, Math.min(maxGridPhotoSize,
  Number(localStorage.getItem("outfitBook.gridPhotoSize")) || previousGridPhotoSize));
let gridFilter = "all";
let gridCursor = 0;
let gridObserver;
const reviewSizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(fitReviewPhoto) : null;
let catalogues = [];
let activeCatalogue = null;
let catalogueForm = null;
let catalogueMoveId = null;
let galleryFolder = "keep";
let galleryCatalogueFilter = "all";
let search = "";
let selectingItems = false;
let galleryFiling = false;
const selectedOutfits = new Set();
let canUndo = false;
let canUndoCatalogue = false;
let busy = false;
let feedbackTimer;
let gridDrag = null;

function nameOf(item) {
  return item.name || (item.pin_id ? "Pinterest outfit" : item.has_review_photo ? "Imported outfit" : item.note.slice(0, 85)) || "Outfit idea";
}

function isReviewOutfit(item) {
  return Boolean(item?.pin_id || item?.has_review_photo);
}

function button(label, action, className = "", ariaLabel = "") {
  return '<button type="button" class="' + className + '" data-action="' + escape(action)
    + '"' + (ariaLabel ? ' aria-label="' + escape(ariaLabel) + '"' : "") + ">"
    + escape(label) + "</button>";
}

function toggleButton(label, action, pressed) {
  return '<button type="button" data-action="' + escape(action) + '" aria-pressed="' + pressed + '">' + escape(label) + '</button>';
}

function gridZoomControl() {
  return '<label class="grid-zoom">Photo size <input id="grid-zoom" type="range" min="' + minGridPhotoSize
    + '" max="' + maxGridPhotoSize + '" step="4" value="' + gridPhotoSize + '"></label>';
}

function header(title, controls = "", meta = "") {
  return '<header class="heading"><div><h1>' + escape(title) + "</h1>"
    + (meta ? '<p class="meta">' + escape(meta) + "</p>" : "") + "</div>" + controls + "</header>";
}

function outfitCount(count) {
  return count.toLocaleString() + (count === 1 ? " outfit" : " outfits");
}

function setReviewId(id) {
  reviewId = id;
  if (id) localStorage.setItem("outfitBook.reviewId", String(id));
  else localStorage.removeItem("outfitBook.reviewId");
  const state = history.state?.outfitPage;
  if (state?.view === "review" && state.selected === null) {
    history.replaceState({outfitPage:{...state, reviewId}}, "");
  }
}

function notify(message, error = false) {
  clearTimeout(feedbackTimer);
  feedback.textContent = message;
  if (message && !error) feedbackTimer = setTimeout(() => { feedback.textContent = ""; }, 2500);
}

function pinImage(key, size) {
  return "https://i.pinimg.com/" + size + "/" + key.slice(0, 2) + "/" + key.slice(2, 4) + "/"
    + key.slice(4, 6) + "/" + key + ".jpg";
}

function image(item, { own = false, thumb = false, eager = false } = {}) {
  const variants = thumb ? pinImages : originalPinImages;
  const imageSrc = own ? "/api/photo/" + item.id + "?v=" + item.photo_version
    : item.has_review_photo ? "/api/review-photo/" + item.id
    : item.image_key ? pinImage(item.image_key, variants[0]) : "";
  const alt = own ? "My outfit photo" : nameOf(item);
  const pinterestAttrs = !own && item.image_key
    ? ' data-pin-key="' + item.image_key + '" data-variant="0"' + (thumb ? "" : " data-full-photo") : "";
  const fallback = '<span class="image-missing' + (thumb ? " thumb" : "") + '"' + (imageSrc ? " hidden" : "") + ">Photo unavailable</span>";
  if (!imageSrc) return fallback;
  return '<img class="image' + (thumb ? " thumb" : "") + '" alt="' + escape(alt)
    + '" src="' + escape(imageSrc) + '"' + pinterestAttrs
    + (eager ? ' fetchpriority="high"' : ' loading="lazy"') + ' decoding="async">' + fallback;
}

function styledImage(item, thumb = false) {
  return '<img class="image' + (thumb ? ' thumb' : '') + '" src="/api/styled-preview/' + item.id
    + '" alt="Outfit on a mannequin" loading="lazy" decoding="async">';
}

function styledPreviewNeedsUpdate(item) {
  const included = new Set(item.styled_photo_ids);
  const current = new Set(item.links.map(link => link.photo_id).filter(Boolean));
  return current.size !== included.size || [...current].some(id => !included.has(id));
}

function imageButton(item, action) {
  const piecePhotos = !isReviewOutfit(item) ? savedPiecePhotos(item) : [];
  const useCollage = piecePhotos.length && (!item.photo_version || view === "daydream" || view === "catalogue");
  const visual = item.has_styled_preview ? styledImage(item, true)
    : useCollage ? collage(piecePhotos)
    : item.photo_version && action !== "jump" ? image(item, {own:true, thumb:true})
    : isReviewOutfit(item) ? image(item, {thumb:true})
      : '<span class="idea">' + escape(item.note || nameOf(item)) + "</span>";
  return '<button type="button" class="picture-open" data-action="' + action + ":" + item.id
    + '" aria-label="' + escape((action === "jump" ? "Review " : action === "select-outfit" ? "Select " : "Open ") + nameOf(item))
    + '"' + (action === "select-outfit" ? ' aria-pressed="' + selectedOutfits.has(item.id) + '"' : "") + ">" + visual + "</button>";
}

function tile(item, controls = "", action = "open") {
  const star = view === "gallery" && action === "open" ? galleryStar(item) : "";
  return '<article class="tile">' + imageButton(item, action)
    + star
    + (item.has_styled_preview && styledPreviewNeedsUpdate(item) ? '<p class="meta">Preview needs update</p>' : "")
    + (controls ? '<div class="actions">' + controls + "</div>" : "") + "</article>";
}

function tiles(list, controls = () => "", action = "open") {
  const zoom = view === "gallery" || view === "catalogue" ? " zoom-grid" : "";
  const selection = action === "select-outfit" ? " is-selecting" : "";
  return list.length ? '<div class="grid' + zoom + selection + '">' + list.map(item => tile(item, controls(item), action)).join("") + "</div>"
    : '<p class="meta">No outfits here yet.</p>';
}

function pins() {
  return pinOrder.map(id => items.get(id));
}

function pending() {
  return pins().filter(item => item.status === "pending");
}

function current(remaining = pending()) {
  const focus = items.get(reviewId);
  if (isReviewOutfit(focus) && (gridFilter === "all" || focus.status === "pending")) return focus;
  return remaining[0];
}

function pinLink(item) {
  return item.pin_id ? '<a target="_blank" rel="noopener noreferrer" href="https://www.pinterest.com/pin/'
    + item.pin_id + '/">Original Pin</a>' : "";
}

function renderReview() {
  const remaining = pending();
  const item = current(remaining);
  const tools = '<div class="actions" aria-label="Review layout">' + toggleButton("Individual", "single", !grid)
    + toggleButton("Grid", "grid", grid)
    + (!grid && history.state?.outfitPage?.hasBack ? button("Back", "back", "quiet") : "")
    + (canUndo ? button("Undo", "undo") : "") + "</div>";
  const total = pinOrder.length;
  const position = Math.min(total, total - remaining.length + 1);
  const pendingIndex = grid ? 0 : remaining.indexOf(item);
  const progress = gridFilter === "pending"
    ? (remaining.length ? pendingIndex + 1 : 0) + "/" + remaining.length
    : position + "/" + total;
  const heading = header("Review", tools, progress);
  if (grid) {
    gridCursor = 0;
    const filters = '<div class="folders" aria-label="Pin filter">' +
      toggleButton("All outfits (" + total.toLocaleString() + ")", "grid-filter:all", gridFilter === "all")
      + toggleButton("Unreviewed (" + remaining.length.toLocaleString() + ")", "grid-filter:pending", gridFilter === "pending")
      + gridZoomControl() + "</div>";
    const tools = selectingItems ? selectionToolbar(
      button("Pass", "review-bulk:pass") + button("Maybe", "review-bulk:maybe")
      + button("Keep", "review-bulk:keep", "primary") + button("Done", "select-mode", "quiet")
    ) : reviewGridItems().length ? '<div class="actions selection-tools">'
      + button("Select", "select-mode") + button("Select all", "select-all") + "</div>" : "";
    const classes = "grid review-grid zoom-grid" + (selectingItems ? " is-selecting" : "");
    return heading + filters + tools + '<div id="pin-grid" class="' + classes + '"></div><div id="grid-more"></div>';
  }
  if (!item) return heading + "<p>Review complete.</p>";
  const reviewOrder = gridFilter === "pending" ? remaining.map(candidate => candidate.id) : pinOrder;
  const index = reviewOrder.indexOf(item.id);
  const previous = index > 0 ? '<div class="actions photo-nav">'
    + button("Previous", "browse:" + reviewOrder[index - 1], "quiet") + "</div>" : "";
  return heading + '<div class="review"><div class="review-visual"><figure>' + image(item, {eager:true})
    + '</figure><div class="photo-source">' + pinLink(item) + '</div></div><div class="review-panel">'
    + '<div class="review-prompt"><p>Look good, feel good?</p>'
    + button(item.note ? "Edit note" : "Note", "open:" + item.id, "quiet review-note") + "</div>"
    + '<div class="actions">'
    + reviewButton("Pass", "pass") + reviewButton("Maybe", "maybe") + reviewButton("Keep", "keep") + "</div>"
    + previous + "</div></div>";
}

function reviewGridItems() {
  return gridFilter === "all" ? pins() : pending();
}

function loadGridBatch(batchSize = gridBatch) {
  const content = document.getElementById("pin-grid");
  const more = document.getElementById("grid-more");
  if (!content || !more) return;
  gridObserver?.disconnect();
  const list = reviewGridItems();
  if (!list.length) {
    more.textContent = gridFilter === "all" ? "No outfits." : "No unreviewed outfits.";
    return;
  }
  const next = list.slice(gridCursor, gridCursor + batchSize);
  const action = selectingItems ? "select-outfit" : "jump";
  content.insertAdjacentHTML("beforeend", next.map(pin => tile(pin, "", action)).join(""));
  gridCursor += next.length;
  more.innerHTML = gridCursor < list.length ? button("Show more outfits", "grid-more") : "";
  if (gridCursor < list.length && "IntersectionObserver" in window) {
    gridObserver = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) loadGridBatch();
    }, {rootMargin:"480px"});
    gridObserver.observe(more);
  }
}

function reviewButton(label, choice) {
  return '<button type="button" data-action="' + choice + '" class="' + (choice === "keep" ? "primary" : "")
    + '">' + label + "</button>";
}

function galleryItems({folder = galleryFolder, searchText = search, filing = galleryCatalogueFilter} = {}) {
  const query = searchText.trim().toLowerCase();
  return [...items.values()].filter(item => {
    if (item.status !== folder || !(isReviewOutfit(item) || item.photo_version)) return false;
    const filingStatus = item.folders.length ? "filed" : "unfiled";
    if (filing !== "all" && filing !== filingStatus) return false;
    if (!query) return true;
    const text = [item.name, item.note, item.piece, ...item.folders].join(" ").toLowerCase();
    return query.split(/\s+/).every(word => text.includes(word));
  });
}

function renderGalleryTiles() {
  const outfits = galleryItems();
  if (!outfits.length && galleryCatalogueFilter !== "all") {
    return '<p class="meta">No ' + galleryCatalogueFilter + ' outfits here.</p>';
  }
  if (selectingItems) return tiles(outfits, () => "", "select-outfit");
  return tiles(outfits, item => item.status === "keep" && item.queue === null
    ? button("+ Queue", "queue:" + item.id, "quiet") : "");
}

function galleryStar(item) {
  const starred = inCatalogue(item, "Favorites");
  return '<button type="button" class="gallery-star" data-action="favorite:' + item.id
    + '" aria-label="' + escape("Favorite " + nameOf(item)) + '" aria-pressed="' + starred
    + '" title="' + (starred ? "Remove from Favorites" : "Add to Favorites") + '">'
    + (starred ? "★" : "☆") + "</button>";
}

function categoryCheckboxes(isChecked = () => false) {
  return catalogues.map(name => '<label class="check"><input type="checkbox" name="category" value="'
    + escape(name) + '"' + (isChecked(name) ? " checked" : "") + '><span>' + escape(name) + "</span></label>").join("");
}

function refreshSelectionToolbar() {
  const toolbar = document.getElementById("selection-tools");
  if (!toolbar) return;
  toolbar.querySelector("[role=status]").textContent = selectedOutfits.size + " selected";
  for (const control of toolbar.querySelectorAll('[data-action="gallery-add"], [data-action="catalogue-bulk-move"], [data-action="catalogue-bulk-remove"], [data-action^="review-bulk:"]')) {
    control.disabled = !selectedOutfits.size;
  }
  toolbar.querySelector('[data-action="select-all"]').disabled = !selectableOutfits().length;
  toolbar.querySelector('[data-action="select-clear"]').disabled = !selectedOutfits.size;
}

function selectableOutfits() {
  if (view === "review") return reviewGridItems();
  return view === "catalogue" && activeCatalogue ? catalogueItems(activeCatalogue) : galleryItems();
}

function selectionToolbar(actions) {
  return '<div id="selection-tools" class="actions selection-tools">'
    + button("Select all", "select-all") + button("Clear", "select-clear", "quiet")
    + '<span class="meta" role="status"></span>' + actions + "</div>"
    + '<p class="meta drag-hint">Drag across photos to select several.</p>';
}

function undoCatalogueButton() {
  return canUndoCatalogue ? button("Undo", "catalogue-undo") : "";
}

function renderGallery() {
  if (galleryFiling) {
    return header("Add to Catalogue", button("Back", "gallery-filing-back", "quiet"), selectedOutfits.size + " selected")
      + '<form id="gallery-filing-form"><fieldset><legend>Categories</legend>' + categoryCheckboxes()
      + '</fieldset><div><button type="submit" class="primary">Add selected outfits</button></div></form>';
  }
  const tools = selectingItems ? selectionToolbar(catalogues.length ? button("Add to Catalogue", "gallery-add", "primary") : "") : "";
  const keepCount = galleryItems({folder:"keep", searchText:"", filing:"all"}).length.toLocaleString();
  const maybeCount = galleryItems({folder:"maybe", searchText:"", filing:"all"}).length.toLocaleString();
  const unfiledCount = galleryItems({searchText:"", filing:"unfiled"}).length.toLocaleString();
  const filedCount = galleryItems({searchText:"", filing:"filed"}).length.toLocaleString();
  return header("Gallery", '<div class="actions">' + undoCatalogueButton()
    + gridZoomControl() + button(selectingItems ? "Done" : "Select", "select-mode") + "</div>")
    + '<div class="folders" role="group" aria-label="Gallery folders">'
    + toggleButton("Keep (" + keepCount + ")", "gallery-folder:keep", galleryFolder === "keep")
    + toggleButton("Maybe (" + maybeCount + ")", "gallery-folder:maybe", galleryFolder === "maybe") + "</div>"
    + '<div class="folders gallery-filing-filter" role="group" aria-label="Catalogue filter for ' + galleryFolder + '">'
    + toggleButton("All", "gallery-filing-filter:all", galleryCatalogueFilter === "all")
    + toggleButton("Unfiled (" + unfiledCount + ")", "gallery-filing-filter:unfiled", galleryCatalogueFilter === "unfiled")
    + toggleButton("Filed (" + filedCount + ")", "gallery-filing-filter:filed", galleryCatalogueFilter === "filed") + "</div>"
    + '<div class="search"><input id="search" type="search" aria-label="Search outfits and notes" placeholder="Search outfits and notes" value="' + escape(search) + '"></div>'
    + tools + '<div id="gallery-results">' + renderGalleryTiles() + "</div>";
}

function ordered(field) {
  return [...items.values()].filter(item => item[field] !== null).sort((a, b) => a[field] - b[field]);
}

function renderQueue() {
  const queue = ordered("queue");
  return header("Queue", "", outfitCount(queue.length)) + tiles(queue, item => {
    const index = queue.indexOf(item);
    return button("Repeat", "repeat:" + item.id)
      + button("Rework", "rework:" + item.id)
      + (index ? button("↑", "earlier:" + item.id, "icon", "Move earlier") : "")
      + (index < queue.length - 1 ? button("↓", "later:" + item.id, "icon", "Move later") : "")
      + button("×", "unqueue:" + item.id, "icon", "Remove from Queue");
  });
}

function inCatalogue(item, name) {
  return item.folders.some(label => label.toLowerCase() === name.toLowerCase());
}

function catalogueItems(name) {
  return [...items.values()].filter(item => inCatalogue(item, name));
}

function renderCatalogue() {
  if (catalogueForm) {
    const rename = catalogueForm === "rename";
    return header(rename ? "Rename category" : "New category", button("Cancel", "catalogue-cancel", "quiet"))
      + '<form id="catalogue-form">' + field("Name", "name", rename ? activeCatalogue : "", 160)
      + '<div class="actions"><button type="submit" class="primary">Save category</button></div></form>';
  }
  if (catalogueMoveId !== null) {
    const destinations = catalogueDestinations();
    const heading = catalogueMoveId === "selection" ? "Move selected outfits" : "Move outfit";
    return header(heading, button("Cancel", "catalogue-move-cancel", "quiet"))
      + '<form id="catalogue-move-form"><label>Move to<select required name="destination">'
      + '<option value="" selected disabled>Choose a category</option>'
      + destinations.map(name => '<option value="' + escape(name) + '">' + escape(name) + '</option>').join("")
      + '</select></label><div><button type="submit" class="primary">' + heading + '</button></div></form>';
  }
  if (activeCatalogue) {
    const members = catalogueItems(activeCatalogue);
    const controls = '<div class="actions">' + button("Back", "catalogue-back", "quiet") + undoCatalogueButton() + gridZoomControl()
      + (selectingItems ? "" : button("Rename", "catalogue-rename"))
      + (members.length || selectingItems ? button(selectingItems ? "Done" : "Select", "select-mode") : "") + "</div>";
    const canMove = catalogueDestinations().length > 0;
    const heading = header(activeCatalogue, controls, outfitCount(members.length));
    if (selectingItems) {
      return heading + selectionToolbar(
        (canMove ? button("Move to", "catalogue-bulk-move", "primary") : "")
        + button("Remove", "catalogue-bulk-remove")) + tiles(members, () => "", "select-outfit");
    }
    return heading + (members.length ? tiles(members, item =>
      (canMove ? button("Move", "catalogue-move:" + item.id, "quiet", "Move " + nameOf(item)) : "")
      + button("Remove", "catalogue-remove:" + item.id, "quiet", "Remove " + nameOf(item) + " from " + activeCatalogue))
      : "<p>Open any outfit and select this category to add it.</p>");
  }
  return header("Catalogue", '<div class="actions">' + undoCatalogueButton()
    + button("+ New category", "catalogue-new", "primary") + "</div>")
    + (catalogues.length ? '<div class="catalogue-index">' + catalogues.map(name =>
      button(name + " (" + catalogueItems(name).length.toLocaleString() + ")", "catalogue-open:" + name, "category")).join("") + "</div>"
      : "<p>Create a category for looks you want to group.</p>");
}

function catalogueDestinations() {
  return catalogues.filter(name => name.toLowerCase() !== activeCatalogue.toLowerCase());
}

function renderDaydream() {
  const ideas = [...items.values()].filter(item => !isReviewOutfit(item)).sort((a, b) => b.id - a.id);
  return header("Daydream", button("+ New idea", "new", "primary"), outfitCount(ideas.length)) + tiles(ideas);
}

function field(label, name, value, max) {
  return "<label>" + label + '<input name="' + name + '" value="' + escape(value) + '" maxlength="' + max + '"></label>';
}

function linkRow(link = {}) {
  const visit = link.url ? '<a class="saved-product" target="_blank" rel="noopener noreferrer" href="' +
    escape(link.url) + '">Open product</a>' : "";
  return '<div class="outfit-link" data-url="' + escape(link.url) + '" data-photo-id="' + escape(link.photo_id) + '">'
    + '<div class="piece-preview"></div><div class="piece-fields">'
    + '<label>Product link<input name="link-url" type="url" maxlength="2048" placeholder="https://…" value="' + escape(link.url) + '"></label>'
    + '<label>Item name<input name="link-label" maxlength="200" placeholder="e.g. Suede jacket" value="' + escape(link.label) + '"></label>'
    + '<div class="actions">' + button("Retry photo lookup", "find-photos", "quiet") +
    '<label class="file-link"><span>Upload item photo</span><input type="file" name="piece-photo" accept="image/*"></label>' + visit + '</div>'
    + '<p class="piece-status" role="status"></p><div class="piece-choices"></div>'
    + '<div class="actions piece-order">'
    + button("Move up", "move-piece-earlier", "quiet")
    + button("Move down", "move-piece-later", "quiet")
    + button("Remove item", "remove-link", "quiet") + "</div></div></div>";
}

function savedPiecePhotos(item) {
  return (item.links ?? []).filter(link => link.photo_id)
    .map(link => ({src:"/api/piece-photo/" + link.photo_id, label:link.label || "Outfit piece"}));
}

function collage(photos) {
  const layout = photos.length === 1 ? "one" : photos.length <= 4 ? "two" : "three";
  return '<span class="collage ' + layout + '">' + photos.map(photo =>
    '<img loading="lazy" decoding="async" src="' + escape(photo.src) + '" alt="' + escape(photo.label) + '">'
  ).join("") + "</span>";
}

function renderDetails(item) {
  const isNew = !item;
  const outfit = item || {name:"", note:"", folders:[], piece:""};
  const reviewOutfit = isReviewOutfit(outfit);
  const source = reviewOutfit ? "<figure>" + image(outfit, {eager:true}) + "<figcaption>Inspiration</figcaption></figure>" : "";
  const mirror = outfit.photo_version ? "<figure>" + image(outfit, {own:true})
    + "<figcaption>My outfit photo</figcaption></figure>" : "";
  const styled = outfit.has_styled_preview ? '<figure class="styled-preview">' + styledImage(outfit)
    + "<figcaption>" + (styledPreviewNeedsUpdate(outfit) ? "Mannequin preview needs update" : "Mannequin preview")
    + "</figcaption></figure>" : "";
  const options = item?.status === "keep" ? '<div class="actions">'
    + (item.queue === null ? button("+ Queue", "queue:" + item.id) : button("Remove from Queue", "unqueue:" + item.id))
    + "</div>" : item?.status === "maybe" ? button("Keep outfit", "keep-item:" + item.id) : "";
  const categoryChoices = catalogues.length ? categoryCheckboxes(name => inCatalogue(outfit, name))
    : "<p>Create a category in Catalogue first.</p>";
  const categories = '<details class="form-disclosure"><summary>Add to Catalogue</summary>'
    + '<div class="category-choices">' + categoryChoices + "</div></details>";
  const pieceLinks = outfit.links?.length ? outfit.links : [{}];
  const links = reviewOutfit ? "" : '<fieldset><legend>Build a collage</legend>'
    + '<p class="collage-hint">Paste a product link. Off the Page looks for an item photo and adds it to the collage.</p><div id="outfit-links">'
    + pieceLinks.map(linkRow).join("") + '</div><div class="collage-footer">'
    + button("+ Add item", "add-link", "collage-add") + "</div></fieldset>";
  const outfitPhoto = '<label>My outfit photo<input name="photo" type="file" accept="image/*"></label>'
    + (outfit.photo_version ? '<label><span><input name="removePhoto" type="checkbox"> Remove current photo</span></label>' : "");
  const backView = history.state?.outfitPage?.fromView ?? view;
  return button("Back to " + backView, "back", "detail-back")
    + header(isNew ? "Pen to Paper" : "Outfit")
    + '<div class="detail">' + (source || mirror || !reviewOutfit ? '<div class="detail-visual">' + styled + '<div id="collage-live"></div>'
      + (source || mirror ? '<div class="detail-photos">' + source + mirror + "</div>" : "") + "</div>" : "")
    + '<div class="detail-controls"><form id="details">'
    + field("Name", "name", outfit.name, 200)
    + '<label>Note<textarea name="note" maxlength="6000">' + escape(outfit.note) + "</textarea></label>"
    + links
    + (reviewOutfit ? outfitPhoto : '<details class="form-disclosure"><summary>Whole-outfit photo</summary>' + outfitPhoto + "</details>")
    + categories
    + '<div class="actions"><button type="submit" class="primary">Save outfit</button></div></form>'
    + options + (reviewOutfit ? '<div class="actions">' + (outfit.pin_id ? '<span class="meta">' + pinLink(outfit) + "</span>" : "")
      + (view === "review" ? "" : button(outfit.pin_id ? "Review pin" : "Review outfit", "review-pin:" + outfit.id, "quiet")) + "</div>" : "") + "</div></div>";
}

function fitReviewPhoto() {
  const figure = page.querySelector(".review-visual figure");
  if (!figure) return;
  const documentTop = figure.getBoundingClientRect().top + window.scrollY;
  const available = Math.min(820, Math.max(120, window.innerHeight - documentTop - 16));
  figure.style.setProperty("--review-photo-height", Math.floor(available) + "px");
}

function render(reviewGridCount = gridBatch) {
  finishGridDrag();
  page.style.setProperty("--grid-photo-size", gridPhotoSize + "px");
  gridObserver?.disconnect();
  reviewSizeObserver?.disconnect();
  for (const control of document.querySelectorAll("[data-view]")) {
    if (control.dataset.view === view) control.setAttribute("aria-current","page");
    else control.removeAttribute("aria-current");
  }
  if (selected !== null) {
    page.innerHTML = renderDetails(items.get(selected));
    refreshCollage();
    for (const row of pieceRows()) findPiecePhotos(row);
  } else {
    const screens = {review:renderReview, gallery:renderGallery, queue:renderQueue, catalogue:renderCatalogue, daydream:renderDaydream};
    page.innerHTML = screens[view]();
    refreshSelectionToolbar();
    if (view === "review" && grid) loadGridBatch(reviewGridCount);
    else if (view === "review" && page.querySelector(".review-visual")) {
      fitReviewPhoto();
      reviewSizeObserver?.observe(document.querySelector(".masthead"));
      reviewSizeObserver?.observe(page.querySelector(".heading"));
    }
  }
}

function pageSnapshot(hasBack, source = null) {
  const anchor = source?.dataset.action;
  return {
    hasBack, view, selected, reviewId, grid, gridFilter, activeCatalogue,
    galleryFolder, galleryCatalogueFilter, search, gridCursor,
    scrollY: window.scrollY, anchor, anchorTop: source?.getBoundingClientRect().top,
  };
}

function pageAddress(fragment = "") {
  return location.pathname + location.search + fragment;
}

function restoreLinkedPage() {
  const [, kind, id] = /^#(outfit|review)-(\d+)$/.exec(location.hash) ?? [];
  const item = items.get(Number(id));
  if (location.hash === "#new-outfit") {
    view = "daydream";
    selected = "new";
  } else if (kind === "outfit" && item) {
    view = isReviewOutfit(item) ? "gallery" : "daydream";
    if (isReviewOutfit(item)) galleryFolder = item.status === "maybe" ? "maybe" : "keep";
    selected = item.id;
  } else if (kind === "review" && isReviewOutfit(item)) {
    view = "review";
    grid = false;
    reviewId = item.id;
  }
  render();
}

function restorePage(state) {
  if (!views.includes(state?.view)) return false;
  ({
    view, selected, reviewId, grid, gridFilter, activeCatalogue,
    galleryFolder, galleryCatalogueFilter, search,
  } = state);
  if (selected !== "new" && !items.has(selected)) selected = null;
  catalogueForm = null;
  catalogueMoveId = null;
  selectingItems = false;
  galleryFiling = false;
  selectedOutfits.clear();
  localStorage.setItem("outfitBook.view", view);
  render(Math.max(gridBatch, state.gridCursor));
  const anchor = state.anchor && page.querySelector('[data-action="' + CSS.escape(state.anchor) + '"]');
  window.scrollTo(0, anchor ? window.scrollY + anchor.getBoundingClientRect().top - state.anchorTop : state.scrollY);
  anchor?.focus?.({preventScroll:true});
  return true;
}

function returnToPreviousPage() {
  if (history.state?.outfitPage?.hasBack) {
    history.back();
    return;
  }
  selected = null;
  history.replaceState({outfitPage:{...pageSnapshot(false), scrollY:0}}, "", pageAddress());
  render();
  window.scrollTo(0, 0);
}

async function change(payload) {
  const response = await fetch("/api/change", {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Couldn’t save. Try again.");
  for (const item of result.items) items.set(item.id, item);
  canUndo = result.canUndo;
  canUndoCatalogue = result.canUndoCatalogue ?? canUndoCatalogue;
  catalogues = result.catalogues ?? catalogues;
  return result.items;
}

function pieceRows() {
  return [...page.querySelectorAll("#outfit-links .outfit-link")];
}

function draftFor(row) {
  if (!pieceDrafts.has(row)) {
    const id = Number(row.dataset.photoId) || null;
    const url = row.dataset.url;
    pieceDrafts.set(row, {url, id, photo:"", tried:id || unavailableLinks.has(url) ? url : ""});
  }
  return pieceDrafts.get(row);
}

function piecePhoto(row) {
  const draft = draftFor(row);
  const src = draft.photo ? "data:image/jpeg;base64," + draft.photo : draft.id ? "/api/piece-photo/" + draft.id : "";
  return src ? {src, label:row.querySelector('[name="link-label"]').value.trim() || "Outfit piece"} : null;
}

function refreshCollage() {
  const preview = document.getElementById("collage-live");
  if (!preview) return;
  const photos = [];
  const rows = pieceRows();
  for (const [index, row] of rows.entries()) {
    const photo = piecePhoto(row);
    const place = row.querySelector(".piece-preview");
    place.innerHTML = photo ? '<img src="' + escape(photo.src) + '" alt="' + escape(photo.label) + '">' : "";
    if (photo) photos.push(photo);
    updatePieceActions(row, index, rows.length, photo);
  }
  preview.innerHTML = photos.length ? '<figure>' + collage(photos) + "<figcaption>Outfit collage</figcaption></figure>"
    + button("Download collage", "download-collage", "quiet") : "";
}

function updatePieceActions(row, index, total, photo = piecePhoto(row)) {
  const url = row.querySelector('[name="link-url"]').value.trim();
  const name = row.querySelector('[name="link-label"]').value.trim();
  const find = row.querySelector('[data-action="find-photos"]');
  find.hidden = !url || (!photo && !unavailableLinks.has(url));
  find.textContent = photo ? "Choose another photo" : "Retry photo lookup";
  row.querySelector('[data-action="move-piece-earlier"]').hidden = index === 0;
  row.querySelector('[data-action="move-piece-later"]').hidden = index === total - 1;
  row.querySelector('[data-action="remove-link"]').hidden = total === 1 && !(url || name || photo);
  const savedProduct = row.querySelector(".saved-product");
  if (savedProduct) savedProduct.hidden = url !== row.dataset.url;
}

function linkURLChanged(row) {
  const draft = draftFor(row);
  const url = row.querySelector('[name="link-url"]').value.trim();
  if (url !== draft.url) {
    draft.request?.controller.abort();
    Object.assign(draft, {url, id:null, photo:"", tried:"", request:null, choices:[]});
    row.querySelector(".piece-choices").replaceChildren();
    row.querySelector(".piece-status").textContent = "";
    refreshCollage();
  }
  return draft;
}

async function remoteImage(url, signal) {
  const response = await fetch("/api/link-image", {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({url}), signal
  });
  if (!response.ok) return "";
  return encodePhoto(await response.blob(), 760).catch(() => "");
}

function findPiecePhotos(row, choose = false) {
  const draft = linkURLChanged(row);
  const status = row.querySelector(".piece-status");
  if (!draft.url || !row.querySelector('[name="link-url"]').validity.valid) {
    if (choose) status.textContent = "Paste a full web link first.";
    return;
  }
  if (!choose && draft.request) return draft.request.promise;
  if (!choose && (draft.tried === draft.url || draft.photo || draft.id)) return;
  draft.request?.controller.abort();
  const url = draft.url;
  const controller = new AbortController();
  const request = {controller};
  const timer = setTimeout(() => controller.abort(), 9000);
  draft.request = request;
  draft.tried = url;
  status.textContent = "Looking for photos…";
  request.promise = (async () => {
    try {
      const response = await fetch("/api/link-preview", {
        method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({url}), signal:controller.signal
      });
      if (!response.ok) throw new Error();
      const data = await response.json();
      let photos;
      if (choose) {
        photos = (await Promise.all(data.images.map(candidate => remoteImage(candidate, controller.signal).catch(() => "")))).filter(Boolean);
      } else {
        photos = [];
        for (const candidate of data.images) {
          const photo = await remoteImage(candidate, controller.signal);
          if (photo) { photos.push(photo); break; }
        }
      }
      if (!photos.length) throw new Error();
      if (draft.request !== request || !row.isConnected) return;
      unavailableLinks.delete(url);
      if (!draft.photo && !draft.id) draft.photo = photos[0];
      draft.choices = choose && photos.length > 1 ? photos : [];
      row.querySelector(".piece-choices").innerHTML = draft.choices.map((photo, index) =>
        '<button type="button" class="piece-choice" aria-label="Use photo ' + (index + 1) + '" data-action="piece-choice:' + index +
        '"><img alt="" src="data:image/jpeg;base64,' + photo + '"></button>'
      ).join("");
      if (choose && photos.length === 1) draft.photo = photos[0];
      status.textContent = draft.choices.length ? "Choose a photo." : "Photo added.";
      refreshCollage();
    } catch {
      if (draft.request === request && row.isConnected) {
        unavailableLinks.add(url);
        status.textContent = "Couldn’t find a photo here. You can upload a screenshot of the item.";
        refreshCollage();
      }
    } finally {
      clearTimeout(timer);
      if (draft.request === request) draft.request = null;
    }
  })();
  return request.promise;
}

async function downloadCollage() {
  const photos = pieceRows().map(piecePhoto).filter(Boolean);
  if (!photos.length) return;
  const columns = Math.min(photos.length, photos.length > 4 ? 3 : 2);
  const cell = 400;
  const inset = 12;
  const canvas = document.createElement("canvas");
  canvas.width = columns * cell;
  canvas.height = Math.ceil(photos.length / columns) * cell;
  const context = canvas.getContext("2d");
  context.fillStyle = "#d4edf8";
  context.fillRect(0, 0, canvas.width, canvas.height);
  const images = await Promise.all(photos.map(async photo => {
    const image = new Image();
    image.src = photo.src;
    await image.decode();
    return image;
  }));
  for (const [index, image] of images.entries()) {
    const x = (index % columns) * cell;
    const y = Math.floor(index / columns) * cell;
    const scale = Math.min((cell - inset * 2) / image.naturalWidth, (cell - inset * 2) / image.naturalHeight);
    const width = image.naturalWidth * scale;
    const height = image.naturalHeight * scale;
    context.fillStyle = "#fff";
    context.fillRect(x + 4, y + 4, cell - 8, cell - 8);
    context.drawImage(image, x + (cell - width) / 2, y + (cell - height) / 2, width, height);
  }
  const link = document.createElement("a");
  link.href = canvas.toDataURL("image/jpeg", .9);
  link.download = "outfit-collage.jpg";
  document.body.append(link);
  link.click();
  link.remove();
}

async function run(task) {
  if (busy) return;
  busy = true;
  page.setAttribute("aria-busy", "true");
  try {
    await task();
  } catch (error) {
    notify(error.message || "Couldn’t save. Try again.", true);
  } finally {
    busy = false;
    page.removeAttribute("aria-busy");
  }
}

function review(choice, item = current()) {
  if (!item) return;
  run(async () => {
    await change({action:"review", id:item.id, choice});
    if (view === "review") {
      const index = pinOrder.indexOf(item.id);
      const after = pinOrder.slice(index + 1).map(id => items.get(id));
      const next = after.find(candidate => candidate.status === "pending") || pending()[0];
      setReviewId(next?.id);
    }
    if (selected !== null && choice !== "keep") selected = null;
    render();
    if (view === "review") {
      const target = page.querySelector('[data-action="' + choice + '"]') || page.querySelector('[data-action="undo"]');
      target?.focus({preventScroll:true});
      if (!grid) window.scrollTo(0, 0);
    }
    notify({keep:"Kept", pass:"Passed", maybe:"Saved to Maybe"}[choice]);
  });
}

function revisePlan(action, id) {
  run(async () => {
    const remove = action.startsWith("un");
    await change({action:remove ? action.slice(2) : action, id, enabled:!remove});
    render();
    notify({repeat:"Moved to Catalogue / Repeat", rework:"Moved to Catalogue / Rework"}[action] || "Saved");
  });
}

function updateGridDrag(event) {
  const {startX, startY, box, grid: container, hits} = gridDrag;
  const x = Math.min(startX, event.clientX);
  const y = Math.min(startY, event.clientY);
  const right = Math.max(startX, event.clientX);
  const bottom = Math.max(startY, event.clientY);
  Object.assign(box.style, {left:x + "px", top:y + "px", width:(right - x) + "px", height:(bottom - y) + "px"});
  const next = new Set();
  for (const tile of container.children) {
    if (!tile.classList.contains("tile")) continue;
    const area = tile.getBoundingClientRect();
    if (area.left >= right || area.right <= x || area.top >= bottom || area.bottom <= y) continue;
    const photo = tile.querySelector('[data-action^="select-outfit:"]');
    if (photo) next.add(photo);
  }
  for (const photo of hits) if (!next.has(photo)) photo.classList.remove("box-hit");
  for (const photo of next) photo.classList.add("box-hit");
  gridDrag.hits = next;
}

function finishGridDrag(commit = false) {
  if (!gridDrag) return;
  const {box, hits} = gridDrag;
  gridDrag = null;
  box?.remove();
  for (const photo of hits) {
    photo.classList.remove("box-hit");
    if (commit) {
      selectedOutfits.add(Number(photo.dataset.action.split(":")[1]));
      photo.setAttribute("aria-pressed", "true");
    }
  }
  if (commit) refreshSelectionToolbar();
}

page.addEventListener("pointerdown", event => {
  if (busy || event.pointerType !== "mouse" || event.button !== 0) return;
  const container = event.target.closest(".grid.is-selecting");
  if (!container) return;
  finishGridDrag();
  gridDrag = {id:event.pointerId, grid:container, startX:event.clientX, startY:event.clientY, box:null, hits:new Set()};
});

page.addEventListener("dragstart", event => {
  if (event.target.closest(".grid.is-selecting")) event.preventDefault();
});

document.addEventListener("pointermove", event => {
  if (gridDrag?.id !== event.pointerId) return;
  if (!event.buttons) {
    finishGridDrag();
    return;
  }
  if (!gridDrag.box) {
    if (Math.hypot(event.clientX - gridDrag.startX, event.clientY - gridDrag.startY) < 5) return;
    const box = document.createElement("div");
    box.className = "selection-box";
    box.setAttribute("aria-hidden", "true");
    gridDrag.grid.setPointerCapture(event.pointerId);
    gridDrag.grid.append(box);
    gridDrag.box = box;
  }
  updateGridDrag(event);
});

document.addEventListener("pointerup", event => {
  if (gridDrag?.id !== event.pointerId) return;
  if (gridDrag.box) updateGridDrag(event);
  finishGridDrag(Boolean(gridDrag.box));
});

document.addEventListener("pointercancel", event => {
  if (gridDrag?.id === event.pointerId) finishGridDrag();
});
window.addEventListener("blur", () => finishGridDrag());

document.addEventListener("click", event => {
  const target = event.target.closest("button");
  if (!target || busy) return;
  if (target.dataset.view) {
    view = target.dataset.view;
    localStorage.setItem("outfitBook.view", view);
    selected = null;
    catalogueForm = null;
    catalogueMoveId = null;
    activeCatalogue = null;
    selectingItems = false;
    galleryFiling = false;
    selectedOutfits.clear();
    history.replaceState({outfitPage:{...pageSnapshot(false), scrollY:0}}, "", pageAddress());
    render();
    window.scrollTo(0, 0);
    return;
  }
  const [action, ...rest] = (target.dataset.action || "").split(":");
  const value = rest.join(":");
  const id = Number(value);
  const opensPage = ["open", "new", "jump", "review-pin"].includes(action);
  const previousPage = history.state?.outfitPage;
  const fromView = view;
  if (opensPage) history.replaceState({
    outfitPage:{...pageSnapshot(Boolean(previousPage?.hasBack), target), fromView:previousPage?.fromView},
  }, "");
  switch (action) {
    case "select-mode":
      selectingItems = !selectingItems;
      selectedOutfits.clear();
      break;
    case "select-outfit":
      if (selectedOutfits.has(id)) selectedOutfits.delete(id);
      else selectedOutfits.add(id);
      target.setAttribute("aria-pressed", String(selectedOutfits.has(id)));
      refreshSelectionToolbar();
      return;
    case "select-all": case "select-clear":
      if (!selectingItems && action === "select-all") {
        selectingItems = true;
        for (const item of selectableOutfits()) selectedOutfits.add(item.id);
        render();
        page.querySelector('[data-action="select-all"]')?.focus();
        return;
      }
      selectedOutfits.clear();
      if (action === "select-all") for (const item of selectableOutfits()) selectedOutfits.add(item.id);
      for (const control of page.querySelectorAll('[data-action^="select-outfit:"]')) {
        control.setAttribute("aria-pressed", String(action === "select-all"));
      }
      refreshSelectionToolbar();
      return;
    case "gallery-add": galleryFiling = true; break;
    case "gallery-filing-back": galleryFiling = false; break;
    case "gallery-folder":
      if (galleryFolder === value) return;
      galleryFolder = value;
      selectedOutfits.clear();
      break;
    case "gallery-filing-filter":
      if (galleryCatalogueFilter === value) return;
      galleryCatalogueFilter = value;
      selectedOutfits.clear();
      break;
    case "favorite":
      run(async () => {
        const enabled = !inCatalogue(items.get(id), "Favorites");
        await change({action:"favorite", id, enabled});
        render();
        const control = page.querySelector('[data-action="favorite:' + id + '"]')
          || page.querySelector('.gallery-filing-filter [aria-pressed="true"]');
        control?.focus({preventScroll:true});
        notify(enabled ? "Added to Favorites" : "Removed from Favorites");
      });
      return;
    case "keep": case "pass": case "maybe": review(action); return;
    case "keep-item": review("keep", items.get(id)); return;
    case "review-bulk":
      run(async () => {
        const changed = await change({action:"review-bulk", ids:[...selectedOutfits], choice:value});
        selectedOutfits.clear();
        selectingItems = false;
        setReviewId(pending()[0]?.id);
        render();
        const label = {keep:"Kept", maybe:"Marked Maybe:", pass:"Passed"}[value];
        notify(changed.length ? label + " " + changed.length + (changed.length === 1 ? " pin" : " pins")
          : "Those pins already have that decision.");
      });
      return;
    case "queue": case "unqueue": case "earlier": case "later": case "repeat": case "rework":
      revisePlan(action, id); return;
    case "undo":
      run(async () => {
        const restored = await change({action:"undo"});
        const item = restored.find(pin => pin.status === "pending");
        if (item) setReviewId(item.id);
        selectedOutfits.clear();
        render();
        notify("Undone");
      });
      return;
    case "single":
      grid = false;
      selectingItems = false;
      selectedOutfits.clear();
      break;
    case "grid": grid = true; break;
    case "grid-filter":
      if (gridFilter !== value) selectedOutfits.clear();
      gridFilter = value;
      break;
    case "grid-more": loadGridBatch(); return;
    case "jump": reviewId = id; grid = false; break;
    case "browse": setReviewId(id); break;
    case "review-pin":
      view = "review";
      localStorage.setItem("outfitBook.view", view);
      selected = null;
      reviewId = id;
      grid = false;
      gridFilter = "all";
      selectingItems = false;
      selectedOutfits.clear();
      break;
    case "open": selected = id; break;
    case "new": selected = "new"; break;
    case "back": returnToPreviousPage(); return;
    case "catalogue-new": catalogueForm = "new"; break;
    case "catalogue-rename": catalogueForm = "rename"; break;
    case "catalogue-cancel": catalogueForm = null; break;
    case "catalogue-open": case "catalogue-back":
      activeCatalogue = action === "catalogue-open" ? value : null;
      selectingItems = false;
      selectedOutfits.clear();
      break;
    case "catalogue-undo":
      run(async () => {
        await change({action:"catalogue-undo"});
        selectedOutfits.clear();
        render();
        notify("Catalogue change undone");
      });
      return;
    case "catalogue-move": catalogueMoveId = id; break;
    case "catalogue-bulk-move": catalogueMoveId = "selection"; break;
    case "catalogue-move-cancel": catalogueMoveId = null; break;
    case "catalogue-bulk-remove":
      run(async () => {
        await change({action:"catalogue-bulk-remove", ids:[...selectedOutfits], from:activeCatalogue});
        selectedOutfits.clear();
        render();
        notify("Removed from " + activeCatalogue);
      });
      return;
    case "catalogue-remove":
      run(async () => {
        await change({action:"catalogue-remove", id, from:activeCatalogue});
        render();
        notify("Removed from " + activeCatalogue);
      });
      return;
    case "add-link": {
      const list = document.getElementById("outfit-links");
      list.insertAdjacentHTML("beforeend", linkRow());
      refreshCollage();
      list.lastElementChild.querySelector('[name="link-url"]').focus();
      return;
    }
    case "find-photos": findPiecePhotos(target.closest(".outfit-link"), true); return;
    case "piece-choice": {
      const row = target.closest(".outfit-link");
      const draft = draftFor(row);
      draft.photo = draft.choices[id];
      row.querySelector(".piece-status").textContent = "Photo selected.";
      refreshCollage();
      return;
    }
    case "move-piece-earlier": case "move-piece-later": {
      const row = target.closest(".outfit-link");
      if (action === "move-piece-earlier") row.previousElementSibling?.before(row);
      else row.nextElementSibling?.after(row);
      target.focus();
      refreshCollage();
      return;
    }
    case "remove-link": {
      const row = target.closest(".outfit-link");
      draftFor(row).request?.controller.abort();
      row.remove();
      refreshCollage();
      page.querySelector('[data-action="add-link"]').focus();
      return;
    }
    case "download-collage":
      downloadCollage().catch(() => notify("Couldn’t download that collage.", true));
      return;
    default: return;
  }
  if (opensPage) {
    const fragment = action === "new" ? "#new-outfit" : action === "open" ? "#outfit-" + id : "#review-" + id;
    history.pushState({outfitPage:{...pageSnapshot(true), fromView, scrollY:0, gridCursor:0}}, "", pageAddress(fragment));
  }
  render();
  if (["open","jump","browse","review-pin","new"].includes(action)) window.scrollTo(0, 0);
  if (action === "new" || (action === "open" && view === "review")) page.querySelector("textarea")?.focus();
  if (action === "jump") page.querySelector('[data-action="keep"]')?.focus();
  if (action === "catalogue-new" || action === "catalogue-rename") page.querySelector("input")?.focus();
  if (action === "catalogue-move" || action === "catalogue-bulk-move") page.querySelector("select")?.focus();
  if (["grid","single","grid-filter","gallery-folder","gallery-filing-filter"].includes(action)) {
    page.querySelector('[data-action="' + target.dataset.action + '"]')?.focus();
  }
});

document.addEventListener("input", event => {
  if (event.target.id === "grid-zoom") {
    finishGridDrag();
    gridPhotoSize = event.target.valueAsNumber;
    page.style.setProperty("--grid-photo-size", gridPhotoSize + "px");
    localStorage.setItem("outfitBook.gridPhotoSize", String(gridPhotoSize));
  } else if (event.target.id === "search") {
    search = event.target.value;
    if (selectingItems) {
      const matching = new Set(galleryItems().map(item => item.id));
      for (const id of selectedOutfits) if (!matching.has(id)) selectedOutfits.delete(id);
    }
    document.getElementById("gallery-results").innerHTML = renderGalleryTiles();
    refreshSelectionToolbar();
  } else if (["link-url","link-label"].includes(event.target.name)) {
    const rows = pieceRows();
    const row = event.target.closest(".outfit-link");
    updatePieceActions(row, rows.indexOf(row), rows.length);
    if (event.target.name === "link-url" && event.inputType === "insertFromPaste") findPiecePhotos(row);
  }
});

document.addEventListener("change", async event => {
  const {target} = event;
  if (target.name === "link-url") {
    findPiecePhotos(target.closest(".outfit-link"));
  } else if (target.name === "piece-photo" && target.files?.[0]) {
    const row = target.closest(".outfit-link");
    const draft = linkURLChanged(row);
    const status = row.querySelector(".piece-status");
    draft.request?.controller.abort();
    draft.request = null;
    status.textContent = "Adding photo…";
    const upload = encodePhoto(target.files[0], 760);
    draft.upload = upload;
    try {
      const photo = await upload;
      if (draft.upload !== upload || !row.isConnected) return;
      draft.photo = photo;
      status.textContent = "Photo added.";
      refreshCollage();
    } catch (error) {
      if (draft.upload === upload) status.textContent = error.message;
    } finally {
      if (draft.upload === upload) draft.upload = null;
    }
  }
});

document.addEventListener("keydown", event => {
  if (event.repeat || busy || view !== "review" || grid || selected !== null
      || event.target.closest?.("input,textarea,select,[contenteditable]")) return;
  const choice = {ArrowLeft:"pass", ArrowDown:"maybe", ArrowRight:"keep"}[event.key];
  if (choice && current()) {
    event.preventDefault();
    review(choice);
  }
});

document.addEventListener("error", event => {
  const img = event.target;
  if (!(img instanceof HTMLImageElement) || !img.classList.contains("image")) return;
  const next = Number(img.dataset.variant) + 1;
  const variants = img.hasAttribute("data-full-photo") ? originalPinImages : pinImages;
  if (img.dataset.pinKey && variants[next]) {
    img.dataset.variant = next;
    img.src = pinImage(img.dataset.pinKey, variants[next]);
  } else {
    img.hidden = true;
    img.nextElementSibling.hidden = false;
  }
}, true);

async function encodePhoto(file, maximum = 1600) {
  const url = URL.createObjectURL(file);
  const photo = new Image();
  try {
    photo.src = url;
    await photo.decode();
    const ratio = Math.min(1, maximum / Math.max(photo.naturalWidth, photo.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(photo.naturalWidth * ratio));
    canvas.height = Math.max(1, Math.round(photo.naturalHeight * ratio));
    const context = canvas.getContext("2d", {alpha:false});
    context.drawImage(photo, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", .88).split(",")[1];
  } catch {
    throw new Error("Couldn’t read that photo. Try a JPEG or PNG.");
  } finally {
    URL.revokeObjectURL(url);
  }
}

document.addEventListener("submit", event => {
  if (!["details","catalogue-form","catalogue-move-form","gallery-filing-form"].includes(event.target.id)) return;
  event.preventDefault();
  const form = event.target;
  run(async () => {
    const data = new FormData(form);
    if (form.id === "gallery-filing-form") {
      const ids = [...selectedOutfits];
      await change({action:"catalogue-bulk-add", ids, categories:data.getAll("category")});
      galleryFiling = false;
      selectingItems = false;
      selectedOutfits.clear();
      render();
      notify("Saved categories for " + ids.length + (ids.length === 1 ? " outfit" : " outfits"));
      return;
    }
    if (form.id === "catalogue-move-form") {
      const destination = data.get("destination");
      const bulk = catalogueMoveId === "selection";
      await change({action:bulk ? "catalogue-bulk-move" : "catalogue-move", id:bulk ? undefined : catalogueMoveId,
        ids:bulk ? [...selectedOutfits] : undefined, from:activeCatalogue, destination});
      catalogueMoveId = null;
      selectedOutfits.clear();
      render();
      notify("Moved to " + destination);
      return;
    }
    if (form.id === "catalogue-form") {
      const name = data.get("name").trim();
      await change({action:catalogueForm === "rename" ? "catalogue-rename" : "catalogue-new", name, previous:activeCatalogue});
      activeCatalogue = name;
      catalogueForm = null;
      render();
      notify("Category saved");
      return;
    }
    const payload = {name:data.get("name"), note:data.get("note"), folders:data.getAll("category")};
    payload.action = selected === "new" ? "new" : "save";
    if (payload.action === "save") payload.id = selected;
    if (form.querySelector("#outfit-links")) {
      const rows = pieceRows();
      if (rows.length) {
        notify("Saving outfit…", true);
        await Promise.all(rows.map(row => draftFor(row).upload || findPiecePhotos(row)));
      }
      payload.links = rows.map(row => {
        const draft = draftFor(row);
        return {url:draft.url, label:row.querySelector('[name="link-label"]').value.trim(), photo_id:draft.id, photo:draft.photo};
      });
    }
    const file = data.get("photo");
    if (file?.size) payload.photo = await encodePhoto(file);
    payload.removePhoto = data.has("removePhoto");
    await change(payload);
    returnToPreviousPage();
    notify("Outfit saved");
  });
});

async function start() {
  if (location.protocol === "file:") return;
  page.innerHTML = "<p>Opening Off the Page…</p>";
  try {
    const response = await fetch("/api/state");
    if (!response.ok) throw new Error();
    const library = await response.json();
    for (const item of library.items) {
      items.set(item.id, item);
      if (isReviewOutfit(item)) pinOrder.push(item.id);
    }
    canUndo = library.canUndo;
    canUndoCatalogue = library.canUndoCatalogue ?? false;
    catalogues = library.catalogues ?? [];
    document.querySelector(".masthead nav").hidden = false;
    history.scrollRestoration = "manual";
    if (!restorePage(history.state?.outfitPage)) restoreLinkedPage();
  } catch {
    page.innerHTML = "<p>Couldn’t load the library. Reload Off the Page and try again.</p>";
  }
}

window.addEventListener("resize", fitReviewPhoto);
window.addEventListener("popstate", event => restorePage(event.state?.outfitPage));
start();
