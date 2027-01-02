/**
 * public/js/ui/list-view.js
 * 列表视图行模板、悬停操作图标与表头排序态同步
 */

import {
  formatSize,
  formatDate,
  getFileName,
  getFileType,
  escapeHtml,
  renderFileBadge,
} from '../config.js?v=20270102_02';
import { state, dom } from '../state.js?v=20270102_02';
import { getFolderStats } from '../cache.js?v=20270102_02';
import { formatFolderMeta, syncEmptyHintCopy, isNoteMatchedByQuery } from './filter.js?v=20270102_02';

export const ROW_ACTION_ICONS = {
  preview: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`,
  download: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>`,
  star: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`,
  starFilled: `<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`,
  note: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
  share: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>`,
  rename: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>`,
  move: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/><polyline points="12 11 15 14 12 17"/><line x1="9" x2="15" y1="14" y2="14"/></svg>`,
  delete: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>`,
  more: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="5" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="19" r="1.3" fill="currentColor"/></svg>`,
};

function buildRowActionsHtml(isFolder, isStarred = false) {
  const previewLabel = isFolder ? '打开文件夹' : '预览';
  const downloadLabel = isFolder ? '打包下载文件夹 (.zip)' : '下载';
  const shareLabel = isFolder ? '分享文件夹' : '分享下载链接';
  return `
    <div class="row-actions-wrap">
      <div class="row-hover-actions">
        <button type="button" class="row-action-btn" data-item-action="preview" title="${previewLabel}" aria-label="${previewLabel}">${ROW_ACTION_ICONS.preview}</button>
        <button type="button" class="row-action-btn" data-item-action="download" title="${downloadLabel}" aria-label="${downloadLabel}">${ROW_ACTION_ICONS.download}</button>
        ${isFolder ? '' : `<button type="button" class="row-action-btn ${isStarred ? 'is-starred' : ''}" data-item-action="star" title="${isStarred ? '取消收藏' : '收藏星标'}" aria-label="${isStarred ? '取消收藏' : '收藏星标'}">${isStarred ? ROW_ACTION_ICONS.starFilled : ROW_ACTION_ICONS.star}</button>`}
        ${isFolder ? '' : `<button type="button" class="row-action-btn" data-item-action="note" title="编辑备注" aria-label="编辑备注">${ROW_ACTION_ICONS.note}</button>`}
        <button type="button" class="row-action-btn" data-item-action="share" title="${shareLabel}" aria-label="${shareLabel}">${ROW_ACTION_ICONS.share}</button>
        <button type="button" class="row-action-btn" data-item-action="rename" title="重命名" aria-label="重命名">${ROW_ACTION_ICONS.rename}</button>
        <button type="button" class="row-action-btn" data-item-action="move" title="移动" aria-label="移动">${ROW_ACTION_ICONS.move}</button>
        <button type="button" class="row-action-btn is-danger" data-item-action="delete" title="删除" aria-label="删除">${ROW_ACTION_ICONS.delete}</button>
      </div>
      <button type="button" class="btn-row-more" data-item-action="sheet" aria-label="更多操作" title="更多操作">
        ${ROW_ACTION_ICONS.more}
      </button>
    </div>`;
}

export function renderListView(folders, files, isFiltered, shouldAnimate, renderedItemMap) {
  dom.fileTbody.innerHTML = '';
  const isEmpty = folders.length === 0 && files.length === 0;
  syncEmptyHintCopy(dom.emptyHint, isFiltered);
  dom.emptyHint.hidden = !isEmpty || state.loading;

  let animIndex = 0;
  const frag = document.createDocumentFragment();

  folders.forEach(folderPrefix => {
    const name = getFileName(folderPrefix) || folderPrefix;
    const isSelected = state.selectedKeys.has(folderPrefix);
    const folderMeta = formatFolderMeta(getFolderStats(folderPrefix));
    renderedItemMap.set(folderPrefix, { isFolder: true, key: folderPrefix, file: null });

    const tr = document.createElement('tr');
    tr.dataset.key = folderPrefix;
    tr.tabIndex = 0;
    if (isSelected) tr.classList.add('row-selected');
    if (shouldAnimate && animIndex < 15) {
      tr.classList.add('stagger-in');
      tr.style.setProperty('--stagger-delay', `${animIndex * 15}ms`);
    }
    animIndex++;

    tr.innerHTML = `
      <td class="col-checkbox">
        <input type="checkbox" class="custom-checkbox item-checkbox" data-key="${escapeHtml(folderPrefix)}" ${isSelected ? 'checked' : ''} aria-label="选择文件夹" />
      </td>
      <td class="col-name">
        <div class="file-name-cell">
          ${renderFileBadge('folder', 'md')}
          <div class="file-name-info">
            <div class="file-name-row">
              <span class="file-name-text folder" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
            </div>
            <span class="file-meta-sub">${escapeHtml(folderMeta.listSubText)}</span>
          </div>
        </div>
      </td>
      <td class="col-size">${escapeHtml(folderMeta.sizeText)}</td>
      <td class="col-date">${escapeHtml(folderMeta.dateText)}</td>
      <td class="col-actions">${buildRowActionsHtml(true)}</td>`;

    frag.appendChild(tr);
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

    const formattedSize = formatSize(file.size);
    const formattedDate = formatDate(file.uploaded);
    const lastSlash = file.key.lastIndexOf('/');
    const parentDir = lastSlash >= 0 ? file.key.slice(0, lastSlash + 1) : '';
    const subParts = [];
    if (isFiltered && parentDir) subParts.push(escapeHtml(parentDir));
    subParts.push(formattedSize, formattedDate);
    const subLine = subParts.join(' · ');

    const tr = document.createElement('tr');
    tr.dataset.key = file.key;
    tr.tabIndex = 0;
    if (isSelected) tr.classList.add('row-selected');
    if (shouldAnimate && animIndex < 15) {
      tr.classList.add('stagger-in');
      tr.style.setProperty('--stagger-delay', `${animIndex * 15}ms`);
    }
    animIndex++;

    tr.innerHTML = `
      <td class="col-checkbox">
        <input type="checkbox" class="custom-checkbox item-checkbox" data-key="${escapeHtml(file.key)}" ${isSelected ? 'checked' : ''} aria-label="选择文件" />
      </td>
      <td class="col-name">
        <div class="file-name-cell">
          ${renderFileBadge(type, 'md')}
          <div class="file-name-info">
            <div class="file-name-row">
              <span class="file-name-text" title="${escapeHtml(file.key)}">${escapeHtml(name)}</span>
              ${isStarred ? '<span class="file-star-dot" title="已收藏" aria-label="已收藏">★</span>' : ''}
            </div>
            ${noteText ? `<span class="file-note-chip ${isNoteMatch ? 'is-match' : ''}" title="${escapeHtml(noteText)}">📝 ${escapeHtml(noteText)}</span>` : ''}
            <span class="file-meta-sub">${subLine}</span>
          </div>
        </div>
      </td>
      <td class="col-size">${formattedSize}</td>
      <td class="col-date">${formattedDate}</td>
      <td class="col-actions">${buildRowActionsHtml(false, isStarred)}</td>`;

    frag.appendChild(tr);
  });

  dom.fileTbody.appendChild(frag);

  document.querySelectorAll('.file-table th[data-sort]').forEach(th => {
    th.classList.remove('sorted-asc', 'sorted-desc');
    const icon = th.querySelector('.sort-icon');
    if (th.dataset.sort === state.sortKey) {
      const isAsc = state.sortDir === 'asc';
      th.classList.add(isAsc ? 'sorted-asc' : 'sorted-desc');
      th.setAttribute('aria-sort', isAsc ? 'ascending' : 'descending');
      if (icon) icon.textContent = isAsc ? '↑' : '↓';
    } else {
      th.setAttribute('aria-sort', 'none');
      if (icon) icon.textContent = '↕';
    }
  });
}
