/* ==========================================================================
   DriveJournal — app.js
   Offline-first journal. Local storage via Dexie/IndexedDB. Optional sync
   to the user's own Google Drive (drive.file scope, file-per-entry).

   Written in plain ES2017-ish JavaScript (var/let/const, async/await,
   template literals, arrow functions) deliberately avoiding very recent
   syntax (private class fields, optional chaining/nullish coalescing,
   Array#at, structuredClone, logical-assignment operators, top-level
   await) so it keeps running on old WebKit such as iOS 15.8.7, not just
   the newest browsers.
   ========================================================================== */

(function () {
  'use strict';

  /* ------------------------------------------------------------------------
     1. CONFIGURATION — you must edit these two lines (see setup guide).
     ------------------------------------------------------------------------ */

  // From Google Cloud Console → APIs & Services → Credentials.
  var GOOGLE_CLIENT_ID = '884117238695-4nr6lbl8sgruuk46md1qek94g8fkgtea.apps.googleusercontent.com';

  // The EXACT URL this app is hosted at (no trailing index.html, include the
  // trailing slash). This must be registered as an "Authorized redirect URI"
  // (and the origin part as an "Authorized JavaScript origin") in Cloud
  // Console. Example: 'https://yourusername.github.io/drivejournal/'
  var GOOGLE_REDIRECT_URI = 'https://goldenicur.github.io/drivejournal/';

  var DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
  var OAUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
  var DRIVE_API = 'https://www.googleapis.com/drive/v3';
  var DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
  var DRIVE_FOLDER_NAME = 'DriveJournal';

  var isConfigured = function () {
    return GOOGLE_CLIENT_ID.indexOf('YOUR_CLIENT_ID') === -1 &&
      GOOGLE_REDIRECT_URI.indexOf('yourusername') === -1;
  };

  /* ------------------------------------------------------------------------
     2. SMALL HELPERS
     ------------------------------------------------------------------------ */

  function generateUUID() {
    // RFC4122 v4 UUID built from crypto.getRandomValues — supported on every
    // browser we target (including iOS 15.8.7), unlike the newer
    // crypto.randomUUID() convenience method.
    var bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = [];
    for (var i = 0; i < 16; i++) {
      hex.push(('0' + bytes[i].toString(16)).slice(-2));
    }
    return hex.slice(0, 4).join('') + '-' +
      hex.slice(4, 6).join('') + '-' +
      hex.slice(6, 8).join('') + '-' +
      hex.slice(8, 10).join('') + '-' +
      hex.slice(10, 16).join('');
  }

  function randomToken() {
    var bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.prototype.map.call(bytes, function (b) {
      return ('0' + b.toString(16)).slice(-2);
    }).join('');
  }

  function nowISO() {
    return new Date().toISOString();
  }

  function escapeHTML(str) {
    var div = document.createElement('div');
    div.textContent = str == null ? '' : str;
    return div.innerHTML;
  }

  function formatDate(iso) {
    try {
      var d = new Date(iso);
      return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) +
        ' · ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    } catch (e) {
      return iso;
    }
  }

  function formatRelative(iso) {
    if (!iso) return '';
    var diffMs = Date.now() - new Date(iso).getTime();
    var mins = Math.round(diffMs / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + ' min ago';
    var hrs = Math.round(mins / 60);
    if (hrs < 24) return hrs + ' hr ago';
    var days = Math.round(hrs / 24);
    if (days < 7) return days + ' day' + (days === 1 ? '' : 's') + ' ago';
    return formatDate(iso);
  }

  var toastTimer = null;
  function showToast(message) {
    var el = document.getElementById('toast');
    if (!el) return;
    el.textContent = message;
    el.classList.add('is-visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.classList.remove('is-visible');
    }, 3600);
  }

  /* ------------------------------------------------------------------------
     3. LOCAL STORAGE (Dexie / IndexedDB)
     ------------------------------------------------------------------------ */

  var db = new Dexie('DriveJournalDB');
  db.version(1).stores({
    // uuid is the primary key. lastModified/deleted/dirty are indexed
    // because the sync engine and list view both query on them.
    entries: 'uuid, created, lastModified, deleted, dirty'
  });

  function buildLocalRecord(content, driveFileId) {
    return {
      uuid: content.uuid,
      text: content.text || '',
      created: content.created,
      lastModified: content.lastModified,
      deleted: 0,
      dirty: 0,
      driveFileId: driveFileId || null
    };
  }

  async function createLocalEntry(text) {
    var ts = nowISO();
    var entry = {
      uuid: generateUUID(),
      text: text || '',
      created: ts,
      lastModified: ts,
      deleted: 0,
      dirty: 1,
      driveFileId: null
    };
    await db.entries.add(entry);
    return entry;
  }

  async function updateLocalEntryText(uuid, text) {
    await db.entries.update(uuid, { text: text, lastModified: nowISO(), dirty: 1 });
  }

  async function deleteLocalEntry(uuid) {
    var existing = await db.entries.get(uuid);
    if (!existing) return;
    if (!existing.driveFileId) {
      // Never made it to Drive — nothing remote to clean up, just remove it.
      await db.entries.delete(uuid);
    } else {
      // Leave a tombstone so the sync engine knows to delete the Drive file
      // (and so another device doesn't resurrect it on its next sync).
      await db.entries.update(uuid, { deleted: 1, dirty: 1, text: '', lastModified: nowISO() });
    }
    if (navigator.onLine && getValidAccessToken()) {
      syncWithDrive();
    }
  }

  async function getVisibleEntries() {
    var all = await db.entries.toArray();
    return all
      .filter(function (e) { return !e.deleted; })
      .sort(function (a, b) { return new Date(b.created) - new Date(a.created); });
  }

  /* ------------------------------------------------------------------------
     4. GOOGLE OAUTH — full-page REDIRECT flow (no popup, no backend)

     Why this approach: Google Identity Services' code client *can* do a
     true redirect, but redeeming the resulting code for an access token
     requires a server holding a client secret — impossible on a static
     GitHub Pages site. GIS's token client avoids that, but Google's own
     docs state it only supports the popup/dialog UX, which is exactly what
     breaks inside a standalone iOS PWA. So this app talks to Google's
     OAuth endpoint directly using the classic implicit grant
     (response_type=token): a plain full-page redirect that hands back an
     access token in the URL fragment — no popup window, no backend. The
     trade-off is the token isn't silently refreshable, so when it expires
     you'll tap "Sync" once to reconnect. For a personal, occasional-sync
     journal app, that's a reasonable trade for staying 100% static.
     ------------------------------------------------------------------------ */

  function startGoogleAuth(promptParam) {
    var state = randomToken();
    try { sessionStorage.setItem('dj_oauth_state', state); } catch (e) { /* ignore */ }
    var params = {
      client_id: GOOGLE_CLIENT_ID,
      redirect_uri: GOOGLE_REDIRECT_URI,
      response_type: 'token',
      scope: DRIVE_SCOPE,
      include_granted_scopes: 'true',
      state: state
    };
    if (promptParam) params.prompt = promptParam;
    var qs = Object.keys(params).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
    }).join('&');
    window.location.assign(OAUTH_ENDPOINT + '?' + qs);
  }

  function handleOAuthRedirect() {
    var hash = window.location.hash;
    if (!hash || hash.length < 2) return;
    if (hash.indexOf('access_token') === -1 && hash.indexOf('error') === -1) return;

    var params = new URLSearchParams(hash.substring(1));
    var cleanUrl = window.location.pathname + window.location.search;

    if (params.get('error')) {
      history.replaceState(null, '', cleanUrl);
      showToast('Google sign-in was cancelled.');
      return;
    }

    var token = params.get('access_token');
    var expiresIn = parseInt(params.get('expires_in'), 10) || 3600;
    var state = params.get('state');
    var expectedState = null;
    try { expectedState = sessionStorage.getItem('dj_oauth_state'); } catch (e) { /* ignore */ }
    history.replaceState(null, '', cleanUrl);

    if (!token || !expectedState || state !== expectedState) {
      showToast('Could not verify the Google sign-in response. Please try again.');
      return;
    }
    try { sessionStorage.removeItem('dj_oauth_state'); } catch (e) { /* ignore */ }

    localStorage.setItem('dj_access_token', token);
    localStorage.setItem('dj_token_expires_at', String(Date.now() + expiresIn * 1000));
    showToast('Connected to Google Drive.');
    refreshSyncUI();
    if (navigator.onLine) syncWithDrive();
  }

  function getValidAccessToken() {
    var token = localStorage.getItem('dj_access_token');
    var expiresAt = parseInt(localStorage.getItem('dj_token_expires_at') || '0', 10);
    if (!token || Date.now() > expiresAt - 30000) return null;
    return token;
  }

  function hasConnectedBefore() {
    return !!localStorage.getItem('dj_token_expires_at');
  }

  function disconnectDrive() {
    localStorage.removeItem('dj_access_token');
    localStorage.removeItem('dj_token_expires_at');
    showToast('Disconnected. Your entries are still saved on this device.');
    refreshSyncUI();
  }

  /* ------------------------------------------------------------------------
     5. GOOGLE DRIVE REST HELPERS (plain fetch — no gapi client needed)
     ------------------------------------------------------------------------ */

  function DriveAuthError(status) {
    this.status = status;
    this.message = 'Drive auth error ' + status;
  }
  DriveAuthError.prototype = Object.create(Error.prototype);

  async function driveFetch(token, url, options) {
    options = options || {};
    var headers = {};
    for (var k in (options.headers || {})) headers[k] = options.headers[k];
    headers.Authorization = 'Bearer ' + token;
    options.headers = headers;
    var res = await fetch(url, options);
    if (res.status === 401 || res.status === 403) {
      throw new DriveAuthError(res.status);
    }
    if (!res.ok) {
      var bodyText = '';
      try { bodyText = await res.text(); } catch (e) { /* ignore */ }
      var err = new Error('Drive API error ' + res.status + ': ' + bodyText);
      err.status = res.status;
      throw err;
    }
    return res;
  }

  async function ensureDriveFolder(token) {
    var cached = localStorage.getItem('dj_folder_id');
    if (cached) {
      try {
        var checkRes = await driveFetch(token, DRIVE_API + '/files/' + cached + '?fields=id,trashed');
        var checkData = await checkRes.json();
        if (checkData && !checkData.trashed) return cached;
      } catch (e) { /* fall through and re-resolve the folder */ }
    }

    var q = "name = '" + DRIVE_FOLDER_NAME + "' and mimeType = 'application/vnd.google-apps.folder' " +
      "and trashed = false and 'root' in parents";
    var listRes = await driveFetch(token, DRIVE_API + '/files?q=' + encodeURIComponent(q) +
      '&fields=' + encodeURIComponent('files(id,name)') + '&spaces=drive');
    var listData = await listRes.json();
    if (listData.files && listData.files.length > 0) {
      localStorage.setItem('dj_folder_id', listData.files[0].id);
      return listData.files[0].id;
    }

    var createRes = await driveFetch(token, DRIVE_API + '/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: DRIVE_FOLDER_NAME,
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['root']
      })
    });
    var createData = await createRes.json();
    localStorage.setItem('dj_folder_id', createData.id);
    return createData.id;
  }

  async function listDriveFiles(token, folderId) {
    var files = [];
    var pageToken = null;
    do {
      var q = "'" + folderId + "' in parents and trashed = false";
      var url = DRIVE_API + '/files?q=' + encodeURIComponent(q) +
        '&fields=' + encodeURIComponent('nextPageToken, files(id, name, properties, modifiedTime)') +
        '&pageSize=1000' + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
      var res = await driveFetch(token, url);
      var data = await res.json();
      files = files.concat(data.files || []);
      pageToken = data.nextPageToken || null;
    } while (pageToken);
    return files;
  }

  function entryJSON(entry) {
    return JSON.stringify({
      uuid: entry.uuid,
      text: entry.text,
      created: entry.created,
      lastModified: entry.lastModified
    }, null, 2);
  }

  async function createDriveFile(token, folderId, entry) {
    var metaRes = await driveFetch(token, DRIVE_API + '/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: entry.uuid + '.json',
        mimeType: 'application/json',
        parents: [folderId],
        properties: { uuid: entry.uuid, lastModified: entry.lastModified }
      })
    });
    var meta = await metaRes.json();
    await driveFetch(token, DRIVE_UPLOAD_API + '/files/' + meta.id + '?uploadType=media', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: entryJSON(entry)
    });
    return meta;
  }

  async function updateDriveFile(token, fileId, entry) {
    await driveFetch(token, DRIVE_API + '/files/' + fileId, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ properties: { uuid: entry.uuid, lastModified: entry.lastModified } })
    });
    await driveFetch(token, DRIVE_UPLOAD_API + '/files/' + fileId + '?uploadType=media', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: entryJSON(entry)
    });
  }

  async function downloadDriveFile(token, fileId) {
    var res = await driveFetch(token, DRIVE_API + '/files/' + fileId + '?alt=media');
    var text = await res.text();
    return JSON.parse(text);
  }

  async function deleteDriveFile(token, fileId) {
    try {
      await driveFetch(token, DRIVE_API + '/files/' + fileId, { method: 'DELETE' });
    } catch (e) {
      if (e.status !== 404) throw e; // already gone is fine
    }
  }

  /* ------------------------------------------------------------------------
     6. TWO-WAY RECONCILIATION SYNC

     Walks the union of local uuids and remote (Drive) uuids exactly once,
     deciding per entry: upload, download, delete-remote, restore, or
     leave alone — using lastModified as the tie-breaker ("newest wins").
     ------------------------------------------------------------------------ */

  var isSyncing = false;

  async function syncWithDrive() {
    if (isSyncing) return;
    if (!navigator.onLine) { setSyncState('offline'); return; }
    if (!isConfigured()) { setSyncState('unconfigured'); return; }
    var token = getValidAccessToken();
    if (!token) { setSyncState('disconnected'); return; }

    isSyncing = true;
    setSyncState('syncing');
    try {
      var folderId = await ensureDriveFolder(token);
      var remoteFiles = await listDriveFiles(token, folderId);

      var remoteByUuid = {};
      remoteFiles.forEach(function (f) {
        var uuid = (f.properties && f.properties.uuid) ? f.properties.uuid : f.name.replace(/\.json$/i, '');
        remoteByUuid[uuid] = f;
      });

      var localEntries = await db.entries.toArray();
      var localByUuid = {};
      localEntries.forEach(function (e) { localByUuid[e.uuid] = e; });

      var allUuids = {};
      Object.keys(localByUuid).forEach(function (u) { allUuids[u] = true; });
      Object.keys(remoteByUuid).forEach(function (u) { allUuids[u] = true; });

      var uuidList = Object.keys(allUuids);
      for (var i = 0; i < uuidList.length; i++) {
        await reconcileOne(token, folderId, uuidList[i], localByUuid[uuidList[i]], remoteByUuid[uuidList[i]]);
      }

      localStorage.setItem('dj_last_sync', String(Date.now()));
      setSyncState('synced');
    } catch (err) {
      if (err instanceof DriveAuthError) {
        localStorage.removeItem('dj_access_token');
        localStorage.removeItem('dj_token_expires_at');
        setSyncState('reconnect');
      } else {
        console.error('Sync failed:', err);
        setSyncState('error');
      }
    } finally {
      isSyncing = false;
    }
    await renderEntryList();
    await refreshSettingsModal();
  }

  async function reconcileOne(token, folderId, uuid, local, remote) {
    if (!local && !remote) return;

    // Only on this device, never seen remotely.
    if (!remote) {
      if (local.deleted) {
        await db.entries.delete(uuid); // tombstone with nothing to delete remotely
        return;
      }
      var created = await createDriveFile(token, folderId, local);
      await db.entries.update(uuid, { driveFileId: created.id, dirty: 0 });
      return;
    }

    // Only on Drive, not seen on this device yet (new, or from another device).
    if (!local) {
      var content = await downloadDriveFile(token, remote.id);
      await db.entries.put(buildLocalRecord(content, remote.id));
      return;
    }

    // Exists in both places.
    var remoteModified = (remote.properties && remote.properties.lastModified) || remote.modifiedTime;

    if (local.deleted) {
      if (remoteModified && remoteModified > local.lastModified) {
        // Edited elsewhere after this device deleted it — newest wins, so restore.
        var restored = await downloadDriveFile(token, remote.id);
        await db.entries.put(buildLocalRecord(restored, remote.id));
      } else {
        await deleteDriveFile(token, remote.id);
        await db.entries.delete(uuid);
      }
      return;
    }

    if (remoteModified && remoteModified > local.lastModified) {
      var newer = await downloadDriveFile(token, remote.id);
      await db.entries.put(buildLocalRecord(newer, remote.id));
    } else if (local.dirty) {
      await updateDriveFile(token, remote.id, local);
      await db.entries.update(uuid, { driveFileId: remote.id, dirty: 0 });
    } else if (local.driveFileId !== remote.id) {
      await db.entries.update(uuid, { driveFileId: remote.id });
    }
  }

  /* ------------------------------------------------------------------------
     7. SYNC STATUS UI
     ------------------------------------------------------------------------ */

  var syncState = 'loading';

  function setSyncState(state) {
    syncState = state;
    refreshSyncUI();
  }

  function refreshSyncUI() {
    var seal = document.getElementById('seal');
    var label = document.getElementById('sync-label');
    var banner = document.getElementById('config-banner');
    if (!seal || !label) return;

    seal.className = 'seal';
    var text = '';

    if (!isConfigured()) {
      seal.classList.add('seal--disconnected');
      text = 'Not configured';
      if (banner) banner.hidden = false;
    } else {
      if (banner) banner.hidden = true;
      if (!navigator.onLine) {
        seal.classList.add('seal--offline');
        text = 'Offline';
      } else if (syncState === 'syncing') {
        seal.classList.add('seal--syncing');
        text = 'Syncing…';
      } else if (syncState === 'error') {
        seal.classList.add('seal--error');
        text = 'Sync failed — tap to retry';
      } else if (syncState === 'reconnect') {
        seal.classList.add('seal--error');
        text = 'Reconnect Drive';
      } else if (!getValidAccessToken()) {
        seal.classList.add('seal--disconnected');
        text = hasConnectedBefore() ? 'Reconnect Drive' : 'Connect Drive';
      } else {
        seal.classList.add('seal--synced');
        var last = localStorage.getItem('dj_last_sync');
        text = last ? 'Synced ' + formatRelative(new Date(parseInt(last, 10)).toISOString()) : 'Synced';
      }
    }
    label.textContent = text;
  }

  async function refreshSettingsModal() {
    var connEl = document.getElementById('settings-connection');
    var lastEl = document.getElementById('settings-last-sync');
    var countEl = document.getElementById('settings-entry-count');
    var disconnectBtn = document.getElementById('settings-disconnect-btn');
    if (!connEl) return;

    var connected = !!getValidAccessToken();
    connEl.textContent = connected ? 'Connected' : (hasConnectedBefore() ? 'Disconnected (expired)' : 'Not connected');
    var last = localStorage.getItem('dj_last_sync');
    lastEl.textContent = last ? formatRelative(new Date(parseInt(last, 10)).toISOString()) : 'Never';
    var visible = await getVisibleEntries();
    countEl.textContent = String(visible.length);
    disconnectBtn.disabled = !hasConnectedBefore();
  }

  /* ------------------------------------------------------------------------
     8. RENDERING — entry list & editor
     ------------------------------------------------------------------------ */

  var currentEntryUuid = null;
  var searchQuery = '';

  async function renderEntryList() {
    var listEl = document.getElementById('entry-list');
    if (!listEl) return;
    var entries = await getVisibleEntries();

    if (searchQuery) {
      var q = searchQuery.toLowerCase();
      entries = entries.filter(function (e) { return (e.text || '').toLowerCase().indexOf(q) !== -1; });
    }

    if (entries.length === 0) {
      listEl.innerHTML = '';
      var empty = document.createElement('p');
      empty.className = 'empty-state';
      empty.textContent = searchQuery ? 'No entries match your search.' : "Nothing here yet. Tap + to write your first entry.";
      listEl.appendChild(empty);
      return;
    }

    var html = entries.map(function (e) {
      var preview = (e.text || '').trim();
      var previewHTML = preview
        ? escapeHTML(preview)
        : '<span class="is-empty">Empty entry</span>';
      var synced = e.driveFileId && !e.dirty ? ' is-synced' : '';
      var active = e.uuid === currentEntryUuid ? ' is-active' : '';
      return (
        '<button type="button" class="entry-card' + active + '" data-uuid="' + e.uuid + '">' +
          '<span class="entry-card-head">' +
            '<span class="entry-date">' + escapeHTML(formatDate(e.created)) + '</span>' +
            '<span class="entry-seal' + synced + '"></span>' +
          '</span>' +
          '<span class="entry-preview' + (preview ? '' : ' is-empty') + '">' + previewHTML + '</span>' +
        '</button>'
      );
    }).join('');

    listEl.innerHTML = html;
    Array.prototype.forEach.call(listEl.querySelectorAll('.entry-card'), function (card) {
      card.addEventListener('click', function () {
        openEntry(card.getAttribute('data-uuid'));
      });
    });
  }

  async function openEntry(uuid) {
    var entry = await db.entries.get(uuid);
    if (!entry) return;
    currentEntryUuid = uuid;

    document.getElementById('view-editor').classList.add('has-entry');
    document.getElementById('editor-textarea').value = entry.text || '';
    document.getElementById('editor-date').textContent = formatDate(entry.created);
    document.getElementById('editor-modified').textContent =
      entry.lastModified && entry.lastModified !== entry.created ? 'Edited ' + formatRelative(entry.lastModified) : '';
    document.getElementById('save-indicator').textContent = 'Saved';

    document.getElementById('app').classList.add('mobile-show-editor');
    history.pushState({ dj: 'editor' }, '', window.location.pathname + window.location.search);

    renderEntryList();
    var ta = document.getElementById('editor-textarea');
    if (window.innerWidth >= 900) ta.focus();
  }

  function closeEditor(skipHistory) {
    currentEntryUuid = null;
    document.getElementById('app').classList.remove('mobile-show-editor');
    document.getElementById('view-editor').classList.remove('has-entry');
    document.getElementById('editor-textarea').value = '';
    document.getElementById('editor-date').textContent = '';
    document.getElementById('editor-modified').textContent = '';
    if (!skipHistory && window.history.state && window.history.state.dj === 'editor') {
      history.back();
    }
    renderEntryList();
  }

  async function handleNewEntry() {
    var entry = await createLocalEntry('');
    await openEntry(entry.uuid);
    var ta = document.getElementById('editor-textarea');
    ta.focus();
    if (navigator.onLine && getValidAccessToken()) syncWithDrive();
  }

  async function handleDeleteEntry() {
    if (!currentEntryUuid) return;
    var uuid = currentEntryUuid;
    closeEditor();
    await deleteLocalEntry(uuid);
    showToast('Entry deleted.');
    renderEntryList();
  }

  var saveDebounce = null;
  function handleEditorInput() {
    if (!currentEntryUuid) return;
    var indicator = document.getElementById('save-indicator');
    indicator.textContent = 'Saving…';
    if (saveDebounce) clearTimeout(saveDebounce);
    saveDebounce = setTimeout(function () { flushEditorSave(); }, 600);
  }

  async function flushEditorSave() {
    if (!currentEntryUuid) return;
    var text = document.getElementById('editor-textarea').value;
    await updateLocalEntryText(currentEntryUuid, text);
    var indicator = document.getElementById('save-indicator');
    if (indicator) indicator.textContent = 'Saved';
    renderEntryList();
  }

  /* ------------------------------------------------------------------------
     9. SETTINGS MODAL
     ------------------------------------------------------------------------ */

  function openSettings() {
    refreshSettingsModal();
    document.getElementById('settings-overlay').hidden = false;
  }
  function closeSettings() {
    document.getElementById('settings-overlay').hidden = true;
  }

  /* ------------------------------------------------------------------------
     10. EVENT WIRING
     ------------------------------------------------------------------------ */

  function wireEvents() {
    document.getElementById('new-entry-btn').addEventListener('click', handleNewEntry);
    document.getElementById('back-btn').addEventListener('click', function () { closeEditor(); });
    document.getElementById('delete-btn').addEventListener('click', handleDeleteEntry);
    document.getElementById('editor-textarea').addEventListener('input', handleEditorInput);
    document.getElementById('editor-textarea').addEventListener('blur', flushEditorSave);

    document.getElementById('search-input').addEventListener('input', function (e) {
      searchQuery = e.target.value || '';
      renderEntryList();
    });

    document.getElementById('sync-btn').addEventListener('click', function () {
      if (!isConfigured()) {
        showToast('Add your Google Client ID in app.js first — see the setup guide.');
        return;
      }
      if (!navigator.onLine) { showToast('You are offline. Connect to the internet to sync.'); return; }
      var token = getValidAccessToken();
      if (!token) {
        startGoogleAuth(hasConnectedBefore() ? null : 'consent');
        return;
      }
      syncWithDrive();
    });

    document.getElementById('settings-btn').addEventListener('click', openSettings);
    document.getElementById('settings-close').addEventListener('click', closeSettings);
    document.getElementById('settings-overlay').addEventListener('click', function (e) {
      if (e.target === document.getElementById('settings-overlay')) closeSettings();
    });
    document.getElementById('settings-sync-btn').addEventListener('click', function () {
      if (!isConfigured()) { showToast('Add your Google Client ID in app.js first.'); return; }
      var token = getValidAccessToken();
      if (!token) { startGoogleAuth(hasConnectedBefore() ? null : 'consent'); return; }
      syncWithDrive();
    });
    document.getElementById('settings-disconnect-btn').addEventListener('click', function () {
      disconnectDrive();
      refreshSettingsModal();
    });

    window.addEventListener('online', function () {
      refreshSyncUI();
      if (getValidAccessToken()) syncWithDrive();
    });
    window.addEventListener('offline', refreshSyncUI);

    window.addEventListener('popstate', function () {
      if (currentEntryUuid !== null) closeEditor(true);
    });

    // Flush unsaved text if the tab/app is put in the background or closed —
    // important on iOS, where standalone PWAs can be suspended abruptly.
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') flushEditorSave();
    });
    window.addEventListener('pagehide', flushEditorSave);
  }

  /* ------------------------------------------------------------------------
     11. INIT
     ------------------------------------------------------------------------ */

  async function init() {
    handleOAuthRedirect();
    wireEvents();
    await renderEntryList();
    refreshSyncUI();

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(function (err) {
        console.warn('Service worker registration failed:', err);
      });
    }

    if (navigator.onLine && getValidAccessToken()) {
      syncWithDrive();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
