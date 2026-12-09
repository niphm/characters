(() => {
  'use strict';

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const loginPanel = document.getElementById('loginPanel');
  const loginForm = document.getElementById('loginForm');
  const loginButton = document.getElementById('loginButton');
  const status = document.getElementById('status');
  const viewer = document.getElementById('viewer');
  const frame = document.getElementById('characterFrame');
  const choiceDialog = document.getElementById('choiceDialog');
  const useNewApp = document.getElementById('useNewApp');
  const stayHere = document.getElementById('stayHere');
  const choiceStatus = document.getElementById('choiceStatus');
  let unlockedBundle = null;
  let activeBlobUrl = null;
  let activePage = null;

  // Oar Else Crew, the new app (repo niphm/saltmarsh), is on this same site. Its logins use the same
  // usernames and passwords as this vault, so the popup's "New" button signs the player in there and leaves
  // the session under NEW_APP.handoffKey; the new app reads that once, signs in with it and offers to
  // bring this tracker's saved data over. The key is a publishable key, meant to be in the browser.
  const NEW_APP = {
    path: '../saltmarsh/',
    supabaseUrl: 'https://srrsipmhznzxrrpkfgfk.supabase.co',
    supabaseKey: 'sb_publishable_RHhZjAsKiuCNEcnMI5_YoA_xgy2EKbc',
    emailDomain: 'players.invalid',
    handoffKey: 'turnwise.v2.handoff'
  };
  // The login just used, held in memory only until the player picks an app.
  let pendingLogin = null;

  // Wrong usernames and wrong passwords deliberately share one message.
  const MESSAGES = {
    credentials: 'Invalid username or password.',
    network: 'Couldn’t reach the vault. Check your connection and try again.',
    server: 'The vault site returned an error. Try again in a moment.',
    missing: 'Your character file is missing from the site. It may need to be republished.',
    damaged: 'Your character file couldn’t be opened. It may be mid-update; reload and try again.',
    unsupported: 'This browser can’t unlock the vault. Use a current browser over https.'
  };

  class VaultError extends Error {
    constructor(reason) {
      super(MESSAGES[reason]);
      this.reason = reason;
    }
  }

  const fromBase64 = value => Uint8Array.from(atob(value), char => char.charCodeAt(0));

  function normalizeUsername(value) {
    return value.trim().toLowerCase().normalize('NFKC');
  }

  async function sha256Hex(value) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
    return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  async function derivePasswordKey(password, kdf) {
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      encoder.encode(password),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        hash: kdf.hash,
        salt: fromBase64(kdf.salt),
        iterations: kdf.iterations
      },
      keyMaterial,
      {name: 'AES-GCM', length: 256},
      false,
      ['decrypt']
    );
  }

  async function decryptJson(key, encrypted, additionalData) {
    const plaintext = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: fromBase64(encrypted.iv),
        additionalData: encoder.encode(additionalData),
        tagLength: 128
      },
      key,
      fromBase64(encrypted.ciphertext)
    );
    return JSON.parse(decoder.decode(plaintext));
  }

  // 'no-cache' revalidates with the server, so unchanged vault files come back as a quick 304.
  async function fetchJson(url, notFoundReason) {
    let response;
    try {
      response = await fetch(url, {cache: 'no-cache'});
    } catch {
      throw new VaultError('network');
    }
    if (response.status === 404) throw new VaultError(notFoundReason);
    if (!response.ok) throw new VaultError('server');
    try {
      return await response.json();
    } catch {
      throw new VaultError('server');
    }
  }

  async function unlock(username, password) {
    if (!globalThis.crypto?.subtle) throw new VaultError('unsupported');
    const normalized = normalizeUsername(username);
    const userId = await sha256Hex(normalized);
    const userRecord = await fetchJson(`vault/users/${userId}.json`, 'credentials');
    let characterKey;
    try {
      const passwordKey = await derivePasswordKey(password, userRecord.kdf);
      const wrapAad = `tidewick-vault:user:${normalized}:${userRecord.characterId}:v1`;
      const wrapped = await decryptJson(passwordKey, userRecord.wrap, wrapAad);
      characterKey = await crypto.subtle.importKey(
        'raw',
        fromBase64(wrapped.key),
        {name: 'AES-GCM'},
        false,
        ['decrypt']
      );
    } catch {
      throw new VaultError('credentials');
    }

    const characterRecord = await fetchJson(`vault/characters/${userRecord.characterId}.json`, 'missing');
    const characterAad = `tidewick-vault:character:${userRecord.characterId}:v1`;
    try {
      return await decryptJson(characterKey, characterRecord.encrypted, characterAad);
    } catch {
      throw new VaultError('damaged');
    }
  }

  // Pages are swapped with location.replace so the frame never builds its own history of
  // revoked blob URLs (Back used to show a blank frame). Top-level history entries drive Back instead.
  function showPage(pageName, {addHistory = false} = {}) {
    if (!unlockedBundle?.pages?.[pageName]) return;
    const previousUrl = activeBlobUrl;
    activeBlobUrl = URL.createObjectURL(new Blob([unlockedBundle.pages[pageName].html], {type: 'text/html'}));
    try {
      frame.contentWindow.location.replace(activeBlobUrl);
    } catch {
      frame.src = activeBlobUrl;
    }
    if (previousUrl) URL.revokeObjectURL(previousUrl);
    if (addHistory && pageName !== activePage) history.pushState({vaultPage: pageName}, '');
    activePage = pageName;
  }

  function lockVault() {
    unlockedBundle = null;
    pendingLogin = null;
    if (choiceDialog.open) choiceDialog.close();
    activePage = null;
    try {
      frame.contentWindow.location.replace('about:blank');
    } catch {}
    if (activeBlobUrl) URL.revokeObjectURL(activeBlobUrl);
    activeBlobUrl = null;
    viewer.hidden = true;
    loginPanel.hidden = false;
  }

  // Asks the browser not to clear this site's saved character data under storage pressure.
  async function requestPersistentStorage() {
    try {
      if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
    } catch {}
  }

  // After unlocking: stay in this tracker ("Stay here"), or move to Oar Else Crew ("New").
  function offerNewApp(username, password) {
    if (typeof choiceDialog.showModal !== 'function') return;
    pendingLogin = {username: normalizeUsername(username), password};
    choiceStatus.textContent = '';
    useNewApp.disabled = false;
    stayHere.disabled = false;
    choiceDialog.showModal();
  }

  // Signs in to Oar Else Crew with the vault login. If that fails (say the passwords differ), the new
  // app still opens, asks the player to sign in, then offers their saved data.
  async function signInToNewApp(login) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(`${NEW_APP.supabaseUrl}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: {apikey: NEW_APP.supabaseKey, 'Content-Type': 'application/json'},
        body: JSON.stringify({email: `${login.username}@${NEW_APP.emailDomain}`, password: login.password}),
        signal: controller.signal
      });
      if (!response.ok) return null;
      const session = await response.json();
      return session.access_token && session.refresh_token ? session : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  useNewApp.addEventListener('click', async () => {
    const login = pendingLogin;
    pendingLogin = null;
    useNewApp.disabled = true;
    stayHere.disabled = true;
    choiceStatus.textContent = 'Opening the new app…';
    const handoff = {from: 'old', at: Date.now()};
    const session = login ? await signInToNewApp(login) : null;
    if (session) {
      handoff.access_token = session.access_token;
      handoff.refresh_token = session.refresh_token;
    }
    try {
      localStorage.setItem(NEW_APP.handoffKey, JSON.stringify(handoff));
    } catch {}
    location.assign(NEW_APP.path);
  });
  stayHere.addEventListener('click', () => choiceDialog.close());
  // Closing by any route (Stay here, Escape) forgets the login.
  choiceDialog.addEventListener('close', () => {
    pendingLogin = null;
  });

  loginForm.addEventListener('submit', async event => {
    event.preventDefault();
    loginButton.disabled = true;
    status.textContent = 'Unlocking…';
    const username = document.getElementById('username').value;
    const password = document.getElementById('password').value;
    try {
      unlockedBundle = await unlock(username, password);
      loginPanel.hidden = true;
      viewer.hidden = false;
      status.textContent = '';
      const entry = unlockedBundle.entry || 'tracker';
      history.replaceState({vaultPage: entry}, '');
      showPage(entry);
      requestPersistentStorage();
      offerNewApp(username, password);
    } catch (error) {
      status.textContent = error instanceof VaultError ? error.message : MESSAGES.credentials;
    } finally {
      loginButton.disabled = false;
      document.getElementById('password').value = '';
    }
  });

  window.addEventListener('message', event => {
    if (event.source !== frame.contentWindow) return;
    if (event.data?.type === 'vault:navigate') showPage(event.data.page, {addHistory: true});
  });
  window.addEventListener('popstate', event => {
    if (unlockedBundle && event.state?.vaultPage) showPage(event.state.vaultPage);
  });
  // Leaving the page drops the decrypted character from memory; a page restored from the
  // back/forward cache therefore comes back locked rather than half-unlocked.
  window.addEventListener('pagehide', lockVault);
})();
