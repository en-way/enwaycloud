/**
 * public/js/ui/grid-view.js
 * 网格视图卡片渲染、缩略图回退与卡片悬停操作
 */

import {
  formatSize,
  getFileName,
  getExt,
  getFileType,
  isThumbnailSupported,
  escapeHtml,
  renderFileBadge,
} from '../config.js?v=20270102_02';
import { state, dom } from '../state.js?v=20270102_02';
import { buildMediaUrl } from '../api.js?v=20270102_02';
import { getFolderStats } from '../cache.js?v=20270102_02';
import { formatFolderMeta, syncEmptyHintCopy, isNoteMatchedByQuery } from './filter.js?v=20270102_02';
import { ROW_ACTION_ICONS } from './list-view.js?v=20270102_02';

function buildGridActionsHtml(isFolder, isStarred = false) {
  const downloadLabel = isFolder ? '打包下载文件夹 (.zip)' : '下载';
  const shareLabel = isFolder ? '分享文件夹' : '分享下载链接';
  return `
    <div class="grid-card-actions">
      <div class="grid-hover-actions">
        <button type="button" class="row-action-btn" data-item-action="download" title="${downloadLabel}" aria-label="${downloadLabel}">${ROW_ACTION_ICONS.download}</button>
        ${isFolder ? '' : `<button type="button" class="row-action-btn ${isStarred ? 'is-starred' : ''}" data-item-action="star" title="${isStarred ? '取消收藏' : '收藏星标'}" aria-label="${isStarred ? '取消收藏' : '收藏星标'}">${isStarred ? ROW_ACTION_ICONS.starFilled : ROW_ACTION_ICONS.star}</button>`}
        <button type="button" class="row-action-btn" data-item-action="share" title="${shareLabel}" aria-label="${shareLabel}">${ROW_ACTION_ICONS.share}</button>
        <button type="button" class="row-action-btn" data-item-action="sheet" title="更多操作" aria-label="更多操作">${ROW_ACTION_ICONS.more}</button>
      </div>
      <button type="button" class="grid-more-btn" data-item-action="sheet" aria-label="更多操作" title="更多操作">
        ${ROW_ACTION_ICONS.more}
      </button>
    </div>`;
}

export function renderGridView(folders, files, isFiltered, shouldAnimate, renderedItemMap) {
  dom.fileGrid.innerHTML = '';
  const isEmpty = folders.length === 0 && files.length === 0;
  syncEmptyHintCopy(dom.emptyHintGrid, isFiltered);
  dom.emptyHintGrid.hidden = !isEmpty || state.loading;

  let animIndex = 0;
  const frag = document.createDocumentFragment();

  folders.forEach(folderPrefix => {
    const name = getFileName(folderPrefix) || folderPrefix;
    const isSelected = state.selectedKeys.has(folderPrefix);
    const folderMeta = formatFolderMeta(getFolderStats(folderPrefix));
    renderedItemMap.set(folderPrefix, { isFolder: true, key: folderPrefix, file: null });

    const item = document.createElement('div');
    item.className = 'grid-item';
    item.dataset.key = folderPrefix;
    item.tabIndex = 0;
    if (isSelected) item.classList.add('card-selected');
    if (shouldAnimate && animIndex < 15) {
      item.classList.add('stagger-in');
      item.style.setProperty('--stagger-delay', `${animIndex * 15}ms`);
    }
    animIndex++;

    item.innerHTML = `
      <input type="checkbox" class="custom-checkbox grid-item-checkbox item-checkbox" data-key="${escapeHtml(folderPrefix)}" ${isSelected ? 'checked' : ''} aria-label="选择文件夹" />
      ${buildGridActionsHtml(true)}
      <div class="grid-media-box">
        <div class="grid-stage-card is-folder">
          ${renderFileBadge('folder', 'lg')}
        </div>
      </div>
      <div class="grid-item-name-row">
        <span class="grid-item-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
      </div>
      <span class="grid-item-sub">${escapeHtml(folderMeta.gridSubText)}</span>`;

    frag.appendChild(item);
  });

  files.forEach(file => {
    const name = getFileName(file.key);
    const type = getFileType(file.key);
    const isSelected = state.selectedKeys.has(file.key);
    const fMeta = state.fileMeta instanceof Map ? state.fileMeta.get(file.key) : null;
    const isStarred = Boolean(fMeta ? fMeta.starred : file.starred);
    const noteText = (fMeta && typeof fMeta.note === 'string') ? fMeta.note : String(file.note || '');
    const isNoteMatch = Boolean(noteText && (file.matchedNote || isNoteMatchedByQuery(noteText, state.searchQuery)));
    renderedItemMap.set(file.key, { isFolder: false, key: file.key, file });

    const showThumb = isThumbnailSupported(file.key, file.size);
    const rawExt = getExt(file.key);
    const extLabel = rawExt && rawExt.length <= 5 ? rawExt.toUpperCase() : '';
    const mediaHtml = showThumb
      ? `<div class="grid-thumb-wrap">
           <img class="grid-thumb" src="${escapeHtml(buildMediaUrl(file.key, file.etag || file.uploaded))}" alt="${escapeHtml(name)}" loading="lazy" decoding="async" />
           <div class="grid-thumb-fallback" hidden>
             <div class="grid-stage-card is-${type}">
               ${renderFileBadge(type, 'lg')}
               ${extLabel ? `<span class="grid-ext-pill">${escapeHtml(extLabel)}</span>` : ''}
             </div>
           </div>
         </div>`
      : `<div class="grid-stage-card is-${type}">
           ${renderFileBadge(type, 'lg')}
           ${extLabel ? `<span class="grid-ext-pill">${escapeHtml(extLabel)}</span>` : ''}
         </div>`;

    const lastSlash = file.key.lastIndexOf('/');
    const parentDir = lastSlash >= 0 ? file.key.slice(0, lastSlash + 1) : '';
    const subText = isFiltered && parentDir
      ? `${escapeHtml(parentDir)} · ${formatSize(file.size)}`
      : formatSize(file.size);

    const item = document.createElement('div');
    item.className = 'grid-item';
    item.dataset.key = file.key;
    item.tabIndex = 0;
    if (isSelected) item.classList.add('card-selected');
    if (shouldAnimate && animIndex < 15) {
      item.classList.add('stagger-in');
      item.style.setProperty('--stagger-delay', `${animIndex * 15}ms`);
    }
    animIndex++;

    item.innerHTML = `
      <input type="checkbox" class="custom-checkbox grid-item-checkbox item-checkbox" data-key="${escapeHtml(file.key)}" ${isSelected ? 'checked' : ''} aria-label="选择文件" />
      ${buildGridActionsHtml(false, isStarred)}
      <div class="grid-media-box">
        ${mediaHtml}
      </div>
      <div class="grid-item-name-row">
        <span class="grid-item-name" title="${escapeHtml(file.key)}">${escapeHtml(name)}</span>
        ${isStarred ? '<span class="file-star-dot" title="已收藏" aria-label="已收藏">★</span>' : ''}
      </div>
      <span class="grid-item-sub">${subText}</span>
      ${noteText ? `<span class="grid-item-note ${isNoteMatch ? 'is-match' : ''}" title="${escapeHtml(noteText)}">📝 ${escapeHtml(noteText)}</span>` : ''}`;

    frag.appendChild(item);
  });

  dom.fileGrid.appendChild(frag);
}
