import { request } from '../core/api.js';
import { icon } from '../core/icons.js';
import { confirmDialog, copyText, errorView, loadingView, openOverlay, promptText, showToast } from '../core/ui.js';
import { defaultDraftFileName, escapeHtml, formatDate, formatExpiryLabel, formatSize, utf8ByteLength } from '../core/utils.js';

const DEFAULT_LIMITS = { maxBytes: 256 * 1024, maxCount: 50 };
const AUTO_SAVE_DELAY_MS = 800;

function formatByteCounter(bytes, maxBytes) {
  const used = bytes > 0 ? formatSize(bytes) : '0 B';
  return `${used} / ${formatSize(maxBytes)}`;
}

function draftDisplayTitle(draft) {
  if (draft.title && draft.title.trim()) return draft.title.trim();
  if (draft.preview && draft.preview.trim()) return draft.preview.trim().slice(0, 32);
  return '无标题草稿';
}

export function openDraftsCenter({ folderId = null, mode = 'list', onSavedToDrive = null } = {}) {
  let limits = { ...DEFAULT_LIMITS };
  let view = mode === 'new' ? 'editor' : 'list';
  let activeDraft = null;
  let saveTimer = null;
  let saveInFlight = null;
  let queuedSave = null;
  let closed = false;

  const panel = openOverlay({
    title: '临时草稿',
    content: '<div class="draft-shell" data-draft-shell></div>',
    variant: 'full',
    onClose: () => {
      closed = true;
      window.clearTimeout(saveTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      panel.overlay.removeEventListener('keydown', onEditorKeydown);
      window.removeEventListener('popstate', onPopState);
      if (window.history.state?.draftOverlay) window.history.back();
      if (activeDraft && !activeDraft.conflictLatest && hasPendingChanges()) {
        saveNow().catch(() => {});
      }
    },
  });

  const overlayBody = panel.overlay.querySelector('.overlay-body');
  const headerTitle = panel.overlay.querySelector('.overlay-header h2');
  const shell = panel.overlay.querySelector('[data-draft-shell]');
  overlayBody.classList.add('draft-overlay-body');

  const overlayState = { ...(window.history.state || {}), draftOverlay: true };
  window.history.pushState(overlayState, '', window.location.href);
  const onPopState = () => panel.close();
  window.addEventListener('popstate', onPopState, { once: true });

  function hasPendingChanges() {
    if (!activeDraft) return false;
    return activeDraft.title !== activeDraft.savedTitle
      || activeDraft.content !== activeDraft.savedContent
      || activeDraft.expiryDirty;
  }

  function setStatus(text, tone = '') {
    const node = shell.querySelector('[data-save-state]');
    if (!node) return;
    node.textContent = text;
    node.className = `draft-save-state${tone ? ` is-${tone}` : ''}`;
  }

  function updateByteCounter() {
    const node = shell.querySelector('[data-byte-counter]');
    if (!node || !activeDraft) return;
    const bytes = utf8ByteLength(activeDraft.content);
    node.textContent = formatByteCounter(bytes, limits.maxBytes);
    node.classList.toggle('is-over', bytes > limits.maxBytes);
  }

  function renderConflictBar() {
    const bar = shell.querySelector('[data-conflict-bar]');
    if (!bar || !activeDraft) return;
    bar.classList.toggle('hidden', !activeDraft.conflictLatest);
  }

  async function executeSave({ force = false, ensureExists = false } = {}) {
    if (!activeDraft) return true;
    const title = activeDraft.title.replace(/[\r\n\x00-\x1f\x7f]/g, ' ').trim();
    const content = activeDraft.content;
    const bytes = utf8ByteLength(content);
    if (bytes > limits.maxBytes) {
      setStatus(`超过 ${formatSize(limits.maxBytes)} 上限`, 'error');
      return false;
    }

    if (!activeDraft.id) {
      if (!ensureExists && !title && !content) {
        setStatus('待输入');
        return true;
      }
      setStatus('正在保存...');
      const payload = { title, content, expiresIn: activeDraft.pendingExpiry };
      const data = await request('/drive/drafts', { method: 'POST', body: payload });
      activeDraft.id = data.draft.id;
      activeDraft.version = data.draft.version;
      activeDraft.expiresAt = data.draft.expiresAt;
      activeDraft.savedTitle = data.draft.title;
      activeDraft.savedContent = data.draft.content;
      activeDraft.expiryDirty = false;
      activeDraft.conflictLatest = null;
      syncExpirySelect();
      setStatus(hasPendingChanges() ? '未保存' : '已保存', hasPendingChanges() ? 'dirty' : 'saved');
      return true;
    }

    if (!force && !hasPendingChanges()) {
      setStatus('已保存', 'saved');
      return true;
    }

    setStatus('正在保存...');
    const payload = {
      title,
      content,
      expectedVersion: activeDraft.version,
      ...(activeDraft.expiryDirty ? { expiresIn: activeDraft.pendingExpiry } : {}),
      ...(force ? { force: true } : {}),
    };
    try {
      const data = await request(`/drive/drafts/${activeDraft.id}`, { method: 'PUT', body: payload });
      activeDraft.version = data.draft.version;
      activeDraft.expiresAt = data.draft.expiresAt;
      activeDraft.savedTitle = data.draft.title;
      activeDraft.savedContent = content;
      activeDraft.expiryDirty = false;
      activeDraft.conflictLatest = null;
      syncExpirySelect();
      renderConflictBar();
      setStatus(hasPendingChanges() ? '未保存' : '已保存', hasPendingChanges() ? 'dirty' : 'saved');
      return true;
    } catch (error) {
      if (error?.status === 409 && error?.data?.code === 'DRAFT_VERSION_CONFLICT') {
        activeDraft.conflictLatest = error.data.latest || null;
        renderConflictBar();
        setStatus('版本冲突', 'error');
        return false;
      }
      setStatus(error.message || '保存失败', 'error');
      throw error;
    }
  }

  function saveNow(options = {}) {
    window.clearTimeout(saveTimer);
    saveTimer = null;
    if (!activeDraft) return Promise.resolve(true);

    if (saveInFlight) {
      queuedSave = {
        force: Boolean(queuedSave?.force || options.force),
        ensureExists: Boolean(queuedSave?.ensureExists || options.ensureExists),
      };
      return saveInFlight;
    }

    const runSaveLoop = async (initialOptions) => {
      let currentOptions = initialOptions;
      let ok = true;
      while (currentOptions) {
        ok = await executeSave(currentOptions);
        if (!ok) {
          queuedSave = null;
          break;
        }
        currentOptions = queuedSave;
        queuedSave = null;
      }
      return ok;
    };

    saveInFlight = runSaveLoop(options).finally(() => {
      saveInFlight = null;
    });
    return saveInFlight;
  }

  function scheduleAutoSave() {
    window.clearTimeout(saveTimer);
    if (!activeDraft || activeDraft.conflictLatest) return;
    if (utf8ByteLength(activeDraft.content) > limits.maxBytes) {
      setStatus(`超过 ${formatSize(limits.maxBytes)} 上限`, 'error');
      return;
    }
    setStatus('未保存', 'dirty');
    saveTimer = window.setTimeout(() => {
      saveNow().catch(() => {});
    }, AUTO_SAVE_DELAY_MS);
  }

  function syncExpirySelect() {
    const select = shell.querySelector('[data-draft-expiry]');
    if (!select || !activeDraft) return;
    const keepOption = select.querySelector('option[value="__keep__"]');
    if (activeDraft.id && !activeDraft.expiryDirty && activeDraft.expiresAt) {
      keepOption.textContent = `保留：${formatExpiryLabel(activeDraft.expiresAt)}`;
      keepOption.hidden = false;
      select.value = '__keep__';
    } else if (activeDraft.id && !activeDraft.expiryDirty && activeDraft.expiresAt === null) {
      keepOption.hidden = true;
      select.value = '';
    } else {
      keepOption.hidden = true;
      select.value = activeDraft.pendingExpiry ?? '7';
    }
  }

  function onVisibilityChange() {
    if (document.visibilityState === 'hidden' && view === 'editor' && activeDraft && !activeDraft.conflictLatest && hasPendingChanges()) {
      saveNow().catch(() => {});
    }
  }

  function onEditorKeydown(event) {
    if (view !== 'editor') return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      saveNow({ ensureExists: true }).then((ok) => {
        if (ok) showToast('草稿已保存');
      }).catch((error) => showToast(error.message || '保存失败', 'error'));
    }
  }

  document.addEventListener('visibilitychange', onVisibilityChange);
  panel.overlay.addEventListener('keydown', onEditorKeydown);

  async function deleteDraft(draftId, returnToList = false) {
    const accepted = await confirmDialog({
      title: '删除草稿',
      message: '草稿删除后不可恢复，确定删除吗？',
      confirmLabel: '删除',
      danger: true,
    });
    if (!accepted) return;
    try {
      await request(`/drive/drafts/${draftId}`, { method: 'DELETE' });
      showToast('草稿已删除');
      if (returnToList) activeDraft = null;
      await showList();
    } catch (error) {
      showToast(error.message || '删除失败', 'error');
    }
  }

  async function saveDraftToDrive() {
    if (!activeDraft) return;
    if (activeDraft.conflictLatest) {
      showToast('请先解决当前草稿的版本冲突', 'error');
      return;
    }
    let ok = false;
    try {
      ok = await saveNow({ ensureExists: true });
    } catch (error) {
      showToast(error.message || '保存失败', 'error');
      return;
    }
    if (!ok || !activeDraft.id) return;
    const suggested = defaultDraftFileName(activeDraft.title);
    const fileName = await promptText({
      title: '存为网盘文件',
      label: '文件名（将存入当前目录）',
      value: suggested,
      submitLabel: '保存文件',
    });
    if (!fileName) return;
    try {
      const result = await request(`/drive/drafts/${activeDraft.id}/save-to-drive`, {
        method: 'POST',
        body: { folderId, name: fileName, deleteDraft: false },
      });
      showToast(result.file?.duplicate ? '内容已存在于当前目录' : '已存为网盘文件');
      if (typeof onSavedToDrive === 'function') onSavedToDrive();
    } catch (error) {
      showToast(error.message || '保存失败', 'error');
    }
  }

  function renderEditor(draft = null) {
    view = 'editor';
    headerTitle.textContent = draft ? '编辑草稿' : '新建草稿';
    activeDraft = draft
      ? {
          id: draft.id,
          title: draft.title || '',
          content: draft.content || '',
          savedTitle: draft.title || '',
          savedContent: draft.content || '',
          version: draft.version,
          expiresAt: draft.expiresAt,
          pendingExpiry: draft.expiresAt === null ? '' : '7',
          expiryDirty: false,
          conflictLatest: null,
        }
      : {
          id: null,
          title: '',
          content: '',
          savedTitle: '',
          savedContent: '',
          version: null,
          expiresAt: null,
          pendingExpiry: '7',
          expiryDirty: false,
          conflictLatest: null,
        };

    shell.innerHTML = `
      <div class="draft-editor-topbar">
        <button type="button" class="text-button draft-back-btn" data-back-list>${icon('back')}<span>全部草稿</span></button>
        <span class="draft-save-state is-saved" data-save-state>${activeDraft.id ? '已保存' : '待输入'}</span>
        <div class="draft-editor-actions">
          <button type="button" class="icon-button" data-copy-draft aria-label="复制全文" title="复制全文">${icon('copy')}</button>
          <button type="button" class="text-button" data-save-drive>存为文件</button>
          ${activeDraft.id ? `<button type="button" class="icon-button danger-icon" data-delete-current aria-label="删除草稿" title="删除草稿">${icon('trash')}</button>` : ''}
        </div>
      </div>
      <div class="draft-meta-row">
        <input class="draft-title-input" data-draft-title maxlength="120" value="${escapeHtml(activeDraft.title)}" placeholder="标题（可选，用于区分多条草稿）" aria-label="草稿标题">
        <select class="draft-expiry-select" data-draft-expiry aria-label="草稿保留时长">
          <option value="__keep__" hidden></option>
          <option value="1">保留 1 天</option>
          <option value="7">保留 7 天</option>
          <option value="30">保留 30 天</option>
          <option value="">永久保留</option>
        </select>
      </div>
      <div class="draft-conflict-bar hidden" data-conflict-bar>
        <span>其他设备已更新此草稿</span>
        <div class="draft-conflict-actions">
          <button type="button" class="secondary-button" data-conflict-pull>加载最新</button>
          <button type="button" class="primary-button" data-conflict-overwrite>覆盖保存</button>
        </div>
      </div>
      <textarea class="draft-textarea" data-draft-content placeholder="输入或粘贴要跨设备同步的文本、链接、代码片段...">${escapeHtml(activeDraft.content)}</textarea>
      <div class="draft-footer-bar">
        <span data-byte-counter></span>
        <button type="button" class="text-button" data-save-now>立即保存</button>
      </div>`;

    const titleInput = shell.querySelector('[data-draft-title]');
    const contentArea = shell.querySelector('[data-draft-content]');
    const expirySelect = shell.querySelector('[data-draft-expiry]');

    syncExpirySelect();
    updateByteCounter();

    titleInput.addEventListener('input', () => {
      activeDraft.title = titleInput.value;
      scheduleAutoSave();
    });

    contentArea.addEventListener('input', () => {
      activeDraft.content = contentArea.value;
      updateByteCounter();
      scheduleAutoSave();
    });

    expirySelect.addEventListener('change', () => {
      if (expirySelect.value === '__keep__') return;
      activeDraft.pendingExpiry = expirySelect.value;
      activeDraft.expiryDirty = true;
      saveNow().catch((error) => showToast(error.message || '更新有效期失败', 'error'));
    });

    shell.querySelector('[data-back-list]').addEventListener('click', async () => {
      if (activeDraft && hasPendingChanges()) {
        if (activeDraft.conflictLatest) {
          const discard = await confirmDialog({
            title: '存在未解决冲突',
            message: '当前修改尚未同步，确定放弃修改并返回列表吗？',
            confirmLabel: '放弃并返回',
            danger: true,
          });
          if (!discard) return;
        } else {
          try {
            const ok = await saveNow();
            if (!ok) {
              const discard = await confirmDialog({
                title: '内容尚未保存',
                message: '当前内容暂未同步到服务端，确定放弃未保存修改并返回列表吗？',
                confirmLabel: '放弃并返回',
                danger: true,
              });
              if (!discard) return;
            }
          } catch {
            showToast('保存失败，请检查网络或重试', 'error');
            return;
          }
        }
      }
      activeDraft = null;
      await showList();
    });

    shell.querySelector('[data-copy-draft]').addEventListener('click', async () => {
      if (!activeDraft.content) {
        showToast('草稿内容为空', 'info');
        return;
      }
      await copyText(activeDraft.content);
      showToast('已复制全文');
    });

    shell.querySelector('[data-save-drive]').addEventListener('click', saveDraftToDrive);

    shell.querySelector('[data-delete-current]')?.addEventListener('click', () => {
      if (activeDraft?.id) deleteDraft(activeDraft.id, true);
    });

    shell.querySelector('[data-save-now]').addEventListener('click', () => {
      saveNow({ ensureExists: true }).then((ok) => {
        if (ok) showToast('草稿已保存');
      }).catch((error) => showToast(error.message || '保存失败', 'error'));
    });

    shell.querySelector('[data-conflict-pull]').addEventListener('click', () => {
      if (!activeDraft?.conflictLatest) return;
      renderEditor(activeDraft.conflictLatest);
      showToast('已加载最新草稿');
    });

    shell.querySelector('[data-conflict-overwrite]').addEventListener('click', () => {
      if (!activeDraft) return;
      saveNow({ force: true, ensureExists: true }).then((ok) => {
        if (ok) showToast('已覆盖保存');
      }).catch((error) => showToast(error.message || '覆盖失败', 'error'));
    });

    window.setTimeout(() => {
      if (!closed && contentArea.isConnected) contentArea.focus();
    }, 0);
  }

  async function openDraftById(draftId) {
    shell.innerHTML = loadingView('正在打开草稿');
    try {
      const data = await request(`/drive/drafts/${draftId}`);
      if (closed || !shell.isConnected) return;
      renderEditor(data.draft);
    } catch (error) {
      if (closed || !shell.isConnected) return;
      showToast(error.message || '加载草稿失败', 'error');
      await showList();
    }
  }

  async function showList() {
    view = 'list';
    headerTitle.textContent = '临时草稿';
    shell.innerHTML = loadingView('正在加载草稿');
    try {
      const data = await request('/drive/drafts');
      if (closed || !shell.isConnected) return;
      if (data.limits) limits = { ...DEFAULT_LIMITS, ...data.limits };
      const items = data.items || [];
      const countText = `${items.length} / ${limits.maxCount} 条 · 自动同步，过期自动清理`;
      const rowsHtml = items.length
        ? `<div class="draft-list">${items.map((item) => {
            const expiryText = formatExpiryLabel(item.expiresAt);
            const sizeText = item.byteSize > 0 ? formatSize(item.byteSize) : '空';
            return `
              <article class="draft-row" data-draft-id="${item.id}">
                <button type="button" class="draft-row-main" data-open-draft="${item.id}">
                  <span class="file-symbol draft-symbol">${icon('note')}</span>
                  <span class="drive-text">
                    <strong>${escapeHtml(draftDisplayTitle(item))}</strong>
                    <small>${escapeHtml(item.preview || '（空白草稿）')}</small>
                    <small class="draft-row-meta">${formatDate(item.updatedAt)} · ${sizeText} · ${escapeHtml(expiryText)}</small>
                  </span>
                </button>
                <button type="button" class="icon-button danger-icon" data-delete-draft="${item.id}" aria-label="删除草稿">${icon('trash')}</button>
              </article>`;
          }).join('')}</div>`
        : `<div class="empty-drive">${icon('note')}<h2>还没有临时草稿</h2><p>用于手机与电脑之间临时传文本、链接或代码片段</p><button type="button" class="primary-button" data-empty-new>新建草稿</button></div>`;

      shell.innerHTML = `
        <div class="draft-list-bar">
          <span>${escapeHtml(countText)}</span>
          <button type="button" class="primary-button draft-new-button" data-new-draft>新建草稿</button>
        </div>
        <div class="draft-list-scroll">${rowsHtml}</div>`;

      shell.querySelector('[data-new-draft]').addEventListener('click', () => renderEditor(null));
      shell.querySelector('[data-empty-new]')?.addEventListener('click', () => renderEditor(null));
      shell.querySelectorAll('[data-open-draft]').forEach((button) => {
        button.addEventListener('click', () => openDraftById(button.dataset.openDraft));
      });
      shell.querySelectorAll('[data-delete-draft]').forEach((button) => {
        button.addEventListener('click', () => deleteDraft(button.dataset.deleteDraft, false));
      });
    } catch (error) {
      if (closed || !shell.isConnected) return;
      shell.innerHTML = errorView(error.message || '加载草稿失败');
    }
  }

  if (mode === 'new') {
    request('/drive/drafts').then((data) => {
      if (data?.limits) limits = { ...DEFAULT_LIMITS, ...data.limits };
    }).catch(() => {});
    renderEditor(null);
  } else {
    showList();
  }
}
