import {
  createBucket,
  deleteBucket,
  getBucket,
  getMe,
  listBuckets,
  logout,
  exchangeOAuth,
  signInWithBackupKey,
  registerKeyAccount,
  resetBackupKey,
  getProviders,
  startOAuth,
  unlinkOAuth,
  updateBucket,
} from "../api/endpoints.js";
import { ApiError } from "../api/client.js";
import { createBucketDocument, validateBucketDocument } from "../bucket/model.js";
import { activeSiteContext, captureForUrl } from "../cookies/capture.js";
import { replaceCookiesForUrl } from "../cookies/apply.js";
import { captureSiteStorage, replaceSiteStorage } from "../site-data/storage.js";
import {
  clearBucketKey,
  clearKeyring,
  createAndUnlockBucket,
  encryptUnlockedBucket,
  hasVaultPassword,
  lockVault,
  unlockVault,
  unlockBucket,
  unlockBucketWithPassword,
} from "../crypto/keyring.js";
import { createBucketId } from "../shared/id.js";
import { clearSession, getSettings, saveSession } from "../store/settings.js";
import { missingOrigins, requireOrigins, restoreOrigins, siteOrigins } from "../shared/permissions.js";

function isStorageLimitError(error) {
  return error instanceof Error && /^(localStorage|sessionStorage) (is too large|has too many entries)$/.test(error.message);
}

const DIRECTORY_BUCKET_ID = "vaultindex";
let directoryMutation = Promise.resolve();

function emptyDirectory() {
  return { v: 1, type: "bucket-index", buckets: {} };
}

function directoryEntry(document) {
  return { name: document.name, updatedAt: document.updatedAt, sites: Array.isArray(document.sites) ? document.sites : [] };
}

function validateDirectory(value) {
  if (!value || typeof value !== "object" || value.v !== 1 || value.type !== "bucket-index" || !value.buckets || typeof value.buckets !== "object" || Array.isArray(value.buckets)) throw new Error("Invalid encrypted bucket directory");
  return value;
}

async function loadDirectory(settings) {
  try {
    const bucket = await getBucket(settings.serverUrl, settings.token, DIRECTORY_BUCKET_ID);
    return validateDirectory(await unlockBucket(DIRECTORY_BUCKET_ID, bucket.envelope));
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
    const directory = emptyDirectory();
    await createBucket(settings.serverUrl, settings.token, DIRECTORY_BUCKET_ID, await createAndUnlockBucket(DIRECTORY_BUCKET_ID, directory));
    return directory;
  }
}

function withDirectoryLock(operation) {
  const result = directoryMutation.then(operation, operation);
  directoryMutation = result.catch(() => undefined);
  return result;
}

async function saveDirectory(settings, directory) {
  await updateBucket(settings.serverUrl, settings.token, DIRECTORY_BUCKET_ID, await encryptUnlockedBucket(DIRECTORY_BUCKET_ID, directory));
}

async function addDirectoryEntry(settings, document) {
  await withDirectoryLock(async () => {
    const directory = await loadDirectory(settings);
    directory.buckets[document.bucketId] = directoryEntry(document);
    await saveDirectory(settings, directory);
  });
}

async function removeDirectoryEntry(settings, id) {
  await withDirectoryLock(async () => {
    const directory = await loadDirectory(settings);
    delete directory.buckets[id];
    await saveDirectory(settings, directory);
  });
}

async function hydrateDirectory(settings, summaries) {
  return await withDirectoryLock(async () => {
    const directory = await loadDirectory(settings);
    if (Object.keys(directory.buckets).length > 0 || summaries.length === 0) return directory;
    for (const summary of summaries) {
      try {
        const bucket = await getBucket(settings.serverUrl, settings.token, summary.id);
        const document = validateBucketDocument(await unlockBucket(summary.id, bucket.envelope), summary.id);
        directory.buckets[summary.id] = directoryEntry(document);
      } catch {
        // Older individually-password-protected buckets remain unnamed until migrated on open.
      }
    }
    await saveDirectory(settings, directory);
    return directory;
  });
}

function errorMessage(error) {
  return error instanceof Error ? error.message : "Unexpected error";
}

async function requireSession() {
  const settings = await getSettings();
  if (!settings.serverUrl || !settings.token) {
    throw new Error("Sign in first");
  }
  return settings;
}

async function saveOpenDocument(settings, document) {
  const envelope = await encryptUnlockedBucket(document.bucketId, document);
  const result = await updateBucket(settings.serverUrl, settings.token, document.bucketId, envelope);
  return { bucket: result, document };
}

async function signIn(serverUrl, provider, mode = "login") {
  const redirectUri = chrome.identity.getRedirectURL();
  const settings = await getSettings();
  const started = await startOAuth(serverUrl, provider, mode, redirectUri, mode === "link" ? settings.token : undefined);
  const resultUrl = await chrome.identity.launchWebAuthFlow({ url: started.authorizeUrl, interactive: true });
  const result = new URL(resultUrl);
  const error = result.searchParams.get("error");
  if (error) {
    const messages = { provider_already_linked: "这个第三方账号已绑定到其他账户，不能重复绑定或合并。", provider_type_already_linked: "当前账户已绑定这个登录提供商，请先解绑后再更换。", provider_denied: "你取消了第三方授权。", provider_exchange_failed: "第三方验证失败，请稍后重新授权。" };
    throw new Error(messages[error] ?? `第三方登录失败：${error}`);
  }
  if (mode === "link") {
    if (result.searchParams.get("linked") !== "1") throw new Error("未收到绑定成功确认，请重试。");
    return { linked: true };
  }
  const code = result.searchParams.get("code");
  if (!code) throw new Error("OAuth sign-in did not return an exchange code");
  const response = await exchangeOAuth(serverUrl, code);
  await saveSession({ serverUrl, displayName: response.user.displayName, token: response.token });
  await clearKeyring();
  return response;
}

async function signInWithKey(serverUrl, key) {
  if (typeof key !== "string" || !key.trim()) throw new Error("Backup key is required");
  const response = await signInWithBackupKey(serverUrl, key.trim());
  await saveSession({ serverUrl, displayName: response.user.displayName, token: response.token });
  await clearKeyring();
  return response;
}

async function currentSite() {
  const context = await activeSiteContext();
  if (context.hostname === "github.com") {
    try {
      const [result] = await chrome.scripting.executeScript({
        target: { tabId: context.tabId },
        func: () => document.querySelector('meta[name="user-login"]')?.getAttribute("content") || "",
      });
      if (typeof result?.result === "string" && result.result) context.accountName = result.result;
    } catch {
      // The generic site flow remains available when a page blocks script injection.
    }
  }
  return context;
}

async function openBucket(settings, id, legacyPassword) {
  const bucket = await getBucket(settings.serverUrl, settings.token, id);
  let plaintext;
  try {
    plaintext = await unlockBucket(id, bucket.envelope);
  } catch (error) {
    if (typeof legacyPassword !== "string" || !legacyPassword) throw error;
    plaintext = await unlockBucketWithPassword(id, legacyPassword, bucket.envelope);
    const migrated = validateBucketDocument(plaintext, id);
    await createAndUnlockBucket(id, migrated);
    await updateBucket(settings.serverUrl, settings.token, id, await encryptUnlockedBucket(id, migrated));
    plaintext = migrated;
  }
  const document = validateBucketDocument(plaintext, id);
  return { bucket, document };
}

async function requestedSite(message) {
  const site = await currentSite();
  if (site.tabId !== message.tabId || site.url !== message.url) {
    throw new Error("当前网页已改变，请重新打开扩展后重试。");
  }
  await requireOrigins(siteOrigins(site.url));
  return site;
}

async function handleMessage(message) {
  switch (message.action) {
    case "auth:providers":
      return await getProviders(message.serverUrl);

    case "auth:oauth":
      return await signIn(message.serverUrl, message.provider);

    case "auth:backup-key":
      return await signInWithKey(message.serverUrl, message.key);

    case "auth:key:register": {
      const response = await registerKeyAccount(message.serverUrl);
      await saveSession({ serverUrl: message.serverUrl, displayName: response.user.displayName, token: response.token });
      await clearKeyring();
      return { key: response.key };
    }

    case "auth:backup-key:reset": {
      const settings = await requireSession();
      return await resetBackupKey(settings.serverUrl, settings.token);
    }

    case "auth:link": {
      const settings = await requireSession();
      return await signIn(settings.serverUrl, message.provider, "link");
    }

    case "auth:unlink": {
      const settings = await requireSession();
      return await unlinkOAuth(settings.serverUrl, settings.token, message.provider);
    }

    case "auth:logout": {
      const settings = await getSettings();
      try {
        if (settings.serverUrl && settings.token) {
          await logout(settings.serverUrl, settings.token);
        }
      } finally {
        await clearSession();
        await clearKeyring();
      }
      return null;
    }

    case "auth:status": {
      const settings = await requireSession();
      return await getMe(settings.serverUrl, settings.token);
    }

    case "auth:session:clear":
      await clearSession();
      await clearKeyring();
      return null;

    case "vault:status":
      return { unlocked: await hasVaultPassword() };

    case "vault:unlock":
      await unlockVault(message.password);
      return { unlocked: true };

    case "vault:lock":
      await lockVault();
      return { unlocked: false };

    case "vault:reset": {
      if (message.confirmation !== "DELETE") throw new Error("Reset confirmation is required");
      const settings = await requireSession();
      const response = await listBuckets(settings.serverUrl, settings.token);
      for (const bucket of response.buckets) {
        await deleteBucket(settings.serverUrl, settings.token, bucket.id);
        clearBucketKey(bucket.id);
      }
      await lockVault();
      return { deleted: response.buckets.length };
    }

    case "site:context":
      return await currentSite();

    case "bucket:list": {
      const settings = await requireSession();
      const response = await listBuckets(settings.serverUrl, settings.token);
      const buckets = response.buckets.filter((bucket) => bucket.id !== DIRECTORY_BUCKET_ID);
      if (!await hasVaultPassword()) return { buckets };
      const directory = await hydrateDirectory(settings, buckets);
      return { buckets: buckets.map((bucket) => ({ ...bucket, name: directory.buckets[bucket.id]?.name ?? bucket.id })) };
    }

    case "site:buckets": {
      const settings = await requireSession();
      const site = await currentSite();
      if (!await hasVaultPassword()) return { site, buckets: [], locked: true };
      const response = await listBuckets(settings.serverUrl, settings.token);
      const buckets = response.buckets.filter((bucket) => bucket.id !== DIRECTORY_BUCKET_ID);
      const directory = await hydrateDirectory(settings, buckets);
      return { site, locked: false, buckets: buckets.filter((bucket) => directory.buckets[bucket.id]?.sites?.includes(site.hostname)).map((bucket) => ({ ...bucket, ...directory.buckets[bucket.id] })) };
    }

    case "site:save-current": {
      const settings = await requireSession();
      const site = await requestedSite(message);
      const id = createBucketId();
      const name = typeof message.name === "string" && message.name.trim() ? message.name.trim() : site.accountName ? `${site.hostname} · ${site.accountName}` : site.hostname;
      const cookies = await captureForUrl(site.url, site.tabId);
      let siteStorage;
      let storageSkipped = false;
      try {
        siteStorage = await captureSiteStorage(site.tabId, site.url);
      } catch (error) {
        if (!isStorageLimitError(error)) throw error;
        storageSkipped = true;
      }
      const document = createBucketDocument(id, name, cookies, [site.hostname], siteStorage);
      const envelope = await createAndUnlockBucket(id, document);
      const bucket = await createBucket(settings.serverUrl, settings.token, id, envelope);
      await addDirectoryEntry(settings, document);
      return { bucket, document, site, storageSkipped };
    }

    case "site:switch": {
      const settings = await requireSession();
      const site = await requestedSite(message);
      const { document } = await openBucket(settings, message.id, message.legacyPassword);
      if (!document.sites.includes(site.hostname)) throw new Error("This account is not saved for the current website");
      // Imported/older buckets can contain additional hosts. Check all grants
      // before clearing any current cookies; never silently restore a subset.
      const permissionRequired = await missingOrigins(restoreOrigins(site.url, document.cookies));
      if (permissionRequired.length) return { permissionRequired };
      const applied = await replaceCookiesForUrl(site.url, document.cookies);
      await replaceSiteStorage(site.tabId, site.url, document.siteStorage);
      await chrome.tabs.reload(site.tabId);
      return { applied, document, site };
    }

    case "bucket:create": {
      const settings = await requireSession();
      const id = createBucketId();
      const document = createBucketDocument(id, message.name);
      const envelope = await createAndUnlockBucket(id, document);
      try {
        const bucket = await createBucket(settings.serverUrl, settings.token, id, envelope);
        await addDirectoryEntry(settings, document);
        return { bucket, document };
      } catch (error) {
        clearBucketKey(id);
        throw error;
      }
    }

    case "bucket:open": {
      const settings = await requireSession();
      return await openBucket(settings, message.id, message.legacyPassword);
    }

    case "bucket:rename": {
      const settings = await requireSession();
      if (typeof message.name !== "string" || !message.name.trim()) throw new Error("Bucket name is required");
      const { document } = await openBucket(settings, message.id, message.legacyPassword);
      const renamed = { ...document, name: message.name.trim(), updatedAt: new Date().toISOString() };
      const result = await saveOpenDocument(settings, renamed);
      await addDirectoryEntry(settings, renamed);
      return result;
    }

    case "bucket:delete": {
      const settings = await requireSession();
      await deleteBucket(settings.serverUrl, settings.token, message.id);
      if (await hasVaultPassword()) {
        await removeDirectoryEntry(settings, message.id);
      }
      clearBucketKey(message.id);
      return null;
    }

    case "bucket:export": {
      const settings = await requireSession();
      const { document } = await openBucket(settings, message.id);
      return {
        content: JSON.stringify({
          format: "cookie-share-next-plaintext",
          version: 1,
          exportedAt: new Date().toISOString(),
          bucket: {
            name: document.name,
            cookies: document.cookies,
            sites: document.sites,
            ...(document.siteStorage ? { siteStorage: document.siteStorage } : {}),
          },
        }, null, 2),
        filename: `${document.name.replace(/[^a-z0-9._-]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 64) || message.id}.cookie-share.json`,
      };
    }

    case "bucket:import": {
      const settings = await requireSession();
      if (typeof message.content !== "string") {
        throw new Error("Select a bucket file first");
      }
      let parsed;
      try {
        parsed = JSON.parse(message.content);
      } catch {
        throw new Error("Invalid bucket file");
      }
      if (parsed?.format !== "cookie-share-next-plaintext" || parsed.version !== 1 || !parsed.bucket || typeof parsed.bucket !== "object" || Array.isArray(parsed.bucket)) {
        throw new Error("Invalid Cookie Share plaintext export");
      }
      const source = parsed.bucket;
      if (typeof source.name !== "string" || !Array.isArray(source.cookies)) {
        throw new Error("Invalid Cookie Share plaintext export");
      }

      const id = createBucketId();
      const document = createBucketDocument(
        id,
        typeof message.name === "string" && message.name.trim() ? message.name : source.name,
        source.cookies,
        Array.isArray(source.sites) && source.sites.length ? source.sites : source.cookies.map((cookie) => cookie.domain.replace(/^\./, "")),
        source.siteStorage,
      );
      const envelope = await createAndUnlockBucket(id, document);
      try {
        const bucket = await createBucket(settings.serverUrl, settings.token, id, envelope);
        await addDirectoryEntry(settings, document);
        return { bucket, document };
      } catch (error) {
        clearBucketKey(id);
        throw error;
      }
    }

    default:
      throw new Error("Unknown extension action");
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) {
    sendResponse({ ok: false, error: "Unauthorized extension sender" });
    return false;
  }
  handleMessage(message)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) => sendResponse({ ok: false, error: errorMessage(error), status: error instanceof ApiError ? error.status : undefined, retryAfter: error instanceof ApiError ? error.body?.retryAfter : undefined }));
  return true;
});
