const BRIDGE_ENDPOINT = 'http://127.0.0.1:17321/plugin-bridge';
const HEARTBEAT_ALARM = 'mindful_bridge_heartbeat';
const HEARTBEAT_MINUTES = 0.5;
const PLUGIN_ID = 'official-browser-bridge';
const PLUGIN_NAME = 'Kewu 浏览器桥接插件';
const PROTOCOL_VERSION = '1.1';
const CONTROL_VERSION = 1;
const PLUGIN_COMPATIBILITY = [
  {
    pluginVersion: '1.1.1', compatibleKewuToolboxVersions: '>=2.5.1 <3.0.0',
    protocolVersion: PROTOCOL_VERSION,
    notes: 'Requires persistent per-instance browser collection control. Unsupported desktops never receive tab data.',
  },
  {
    pluginVersion: '1.1.0', compatibleKewuToolboxVersions: '>=2.5.0 <2.5.1',
    protocolVersion: PROTOCOL_VERSION,
    notes: 'Requires desktop pairing, loopback endpoint and token authentication.',
  },
  {
    pluginVersion: '1.0.4',
    compatibleKewuToolboxVersions: '>=1.0.2 <2.0.0',
    protocolVersion: '1.0',
    notes: 'Same bridge behavior as 1.0.3. Repacked with KewuToolbox v1.0.4 release assets only.',
  },
  {
    pluginVersion: '1.0.3',
    compatibleKewuToolboxVersions: '>=1.0.2 <2.0.0',
    protocolVersion: '1.0',
    notes: 'Compatible with the unified plugin bridge and rule matching protocol.',
  },
  {
    pluginVersion: '1.0.2',
    compatibleKewuToolboxVersions: '>=1.0.2 <2.0.0',
    protocolVersion: '1.0',
    notes: 'Compatible with whitelist/blacklist matching and focusedClassificationKeys.',
  },
];

let pushQueued = false;
let pushRunning = false;
let pushPending = false;
let installationIdPromise;
let pausedUntil = 0;
let lastBridgeStatus;

async function getBridgeRequestOptions() {
  const config = await chrome.storage.local.get(['kewuBridgeToken', 'kewuBridgeEndpoint']);
  if (!/^[a-f0-9]{64}$/i.test(config.kewuBridgeToken || '')) throw new Error('pairing_required');
  const endpoint = new URL(config.kewuBridgeEndpoint || BRIDGE_ENDPOINT);
  if (endpoint.protocol !== 'http:' || !['127.0.0.1','localhost'].includes(endpoint.hostname) || endpoint.pathname !== '/plugin-bridge') throw new Error('invalid_bridge_endpoint');
  return {endpoint:endpoint.toString(), headers:{'Content-Type':'application/json', Authorization:`Bearer ${config.kewuBridgeToken}`}};
}

function getInstallationId() {
  if (!installationIdPromise) {
    installationIdPromise = (async () => {
      const key = 'kewuBridgeInstallationId';
      const stored = await chrome.storage.local.get(key);
      if (typeof stored[key] === 'string' && stored[key]) {
        return stored[key];
      }
      const id = crypto.randomUUID();
      await chrome.storage.local.set({ [key]: id });
      return id;
    })().catch(error => {
      installationIdPromise = undefined;
      throw error;
    });
  }
  return installationIdPromise;
}

function detectBrowser() {
  const ua = navigator.userAgent || '';
  if (ua.includes('Edg/')) {
    return 'edge';
  }
  if (ua.includes('Brave/')) {
    return 'brave';
  }
  if (ua.includes('OPR/')) {
    return 'opera';
  }
  if (ua.includes('Vivaldi/')) {
    return 'vivaldi';
  }
  return 'chrome';
}

function browserIdToProcessName(browserId) {
  switch (browserId) {
    case 'edge':
      return 'msedge.exe';
    case 'brave':
      return 'brave.exe';
    case 'firefox':
      return 'firefox.exe';
    case 'opera':
      return 'opera.exe';
    case 'vivaldi':
      return 'vivaldi.exe';
    case 'chrome':
    default:
      return 'chrome.exe';
  }
}

async function getPluginMeta() {
  const manifest = chrome.runtime.getManifest();
  return {
    id: `${PLUGIN_ID}-${detectBrowser()}-${await getInstallationId()}`,
    name: PLUGIN_NAME,
    version: manifest.version,
    minAppVersion: '2.5.1',
    browserId: detectBrowser(),
    extensionId: chrome.runtime.id,
    homepageUrl: manifest.homepage_url || undefined,
    isOfficial: true,
    compatibility: PLUGIN_COMPATIBILITY,
  };
}

async function saveBridgeStatus(state, detail) {
  if (lastBridgeStatus?.state === state && lastBridgeStatus?.detail === detail) return;
  await chrome.storage.local.set({
    kewuBridgeStatus: { state, detail, updatedAt: new Date().toISOString() },
  });
  lastBridgeStatus = { state, detail };
}

async function assertCurrentPairing(bridge) {
  const current = await getBridgeRequestOptions();
  if (current.endpoint !== bridge.endpoint || current.headers.Authorization !== bridge.headers.Authorization) {
    throw new Error('pairing_changed');
  }
}

async function requestBrowserControl(bridge, plugin) {
  const response = await fetch(bridge.endpoint, {
    method: 'POST',
    headers: bridge.headers,
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify({
      protocolVersion: PROTOCOL_VERSION,
      source: 'browser-extension',
      requestType: 'browser-control',
      plugin,
    }),
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error('pairing_required');
    if (response.status === 400 || response.status === 404) throw new Error('browser_control_unsupported');
    throw new Error(`bridge_http_${response.status}`);
  }
  const data = await response.json();
  const control = data?.control;
  if (data?.ok !== true || data.requestType !== 'browser-control' || control?.version !== CONTROL_VERSION ||
      typeof control.enabled !== 'boolean' || !Number.isSafeInteger(control.revision) || control.revision < 1) {
    throw new Error('browser_control_unsupported');
  }
  pausedUntil = control.enabled ? 0 : Date.now() + HEARTBEAT_MINUTES * 60 * 1000;
  await saveBridgeStatus(control.enabled ? 'enabled' : 'paused');
  return control;
}

async function refreshBrowserControl() {
  try {
    const bridge = await getBridgeRequestOptions();
    const plugin = await getPluginMeta();
    const control = await requestBrowserControl(bridge, plugin);
    return { bridge, plugin, control };
  } catch (error) {
    await saveBridgeStatus(error.message === 'browser_control_unsupported' ? 'unsupported' :
      error.message === 'pairing_required' ? 'pairing-required' : 'error', error.message);
    throw error;
  }
}

function normalizeDomainFromUrl(url) {
  if (!url || typeof url !== 'string') {
    return null;
  }

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
    return host || null;
  } catch {
    return null;
  }
}

function normalizeWebUrlFromUrl(url) {
  if (!url || typeof url !== 'string') {
    return null;
  }

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname.replace(/^www\./, '').replace(/\.$/, '').toLowerCase();
    if (!host) {
      return null;
    }
    let pathname = parsed.pathname || '/';
    if (!pathname.startsWith('/')) {
      pathname = `/${pathname}`;
    }
    if (pathname.length > 1 && pathname.endsWith('/')) {
      pathname = pathname.slice(0, -1);
    }
    return `${parsed.protocol}//${host}${pathname}`;
  } catch {
    return null;
  }
}

async function collectSnapshot(session) {
  const { bridge, plugin, control } = session || await refreshBrowserControl();
  // Never query tabs or their focus/title/URL until the authenticated desktop
  // explicitly supports collection control and has enabled this installation.
  if (!control.enabled) return null;
  const browserId = detectBrowser();
  const processName = browserIdToProcessName(browserId);
  const [allTabs, activeTabs, lastFocusedWindow] = await Promise.all([
    chrome.tabs.query({}),
    chrome.tabs.query({ active: true, lastFocusedWindow: true }),
    chrome.windows.getLastFocused(),
  ]);

  const activeTabId = lastFocusedWindow?.focused ? activeTabs[0]?.id : undefined;
  const tabItems = [];
  for (const tab of allTabs) {
    const normalizedUrl = normalizeWebUrlFromUrl(tab.url);
    if (!normalizedUrl) {
      continue;
    }
    const domain = normalizeDomainFromUrl(normalizedUrl || tab.url) || '';
    const displayName =
      typeof tab.title === 'string' && tab.title.trim().length > 0
        ? tab.title.trim()
        : domain || normalizedUrl;
    tabItems.push({
      candidateKey: `tab-${tab.id ?? tabItems.length}`,
      isActive: activeTabId !== undefined && tab.id === activeTabId,
      normalizedUrl,
      domain,
      displayName,
    });
  }

  const ruleMatchMap = await requestRuleMatches(
    tabItems.map(item => ({
      candidateKey: item.candidateKey,
      displayName: item.displayName,
      normalizedTitle: item.normalizedUrl,
      objectType: 'BrowserTab',
      processName,
      domain: item.domain || undefined,
    })),
    { bridge, plugin, control },
  );

  const recordMap = new Map();
  const focusedClassificationKeys = [];
  for (const tabItem of tabItems) {
    const match = ruleMatchMap.get(tabItem.candidateKey) || {
      whitelist: [],
      blacklist: [],
    };

    if (Array.isArray(match.blacklist) && match.blacklist.length > 0) {
      continue;
    }

    if (Array.isArray(match.whitelist) && match.whitelist.length > 0) {
      for (const whitelistRule of match.whitelist) {
        const ruleId = typeof whitelistRule.id === 'string' ? whitelistRule.id : '';
        if (!ruleId) {
          continue;
        }
        const key = `process-whitelist|${ruleId}`;
        if (!recordMap.has(key)) {
          const ruleName =
            typeof whitelistRule.name === 'string' && whitelistRule.name.trim().length > 0
              ? whitelistRule.name.trim()
              : `白名单规则 ${ruleId}`;
          recordMap.set(key, {
            classificationKey: key,
            displayName: ruleName,
            normalizedTitle: tabItem.normalizedUrl,
            objectType: 'BrowserTab',
            processName,
            domain: tabItem.domain || undefined,
          });
        }
        if (tabItem.isActive) {
          focusedClassificationKeys.push(key);
        }
      }
      continue;
    }

    const domainKey = tabItem.domain
      ? `plugin-browser-domain|${tabItem.domain}`
      : `plugin-browser-url|${tabItem.normalizedUrl}`;
    if (!recordMap.has(domainKey)) {
      recordMap.set(domainKey, {
        classificationKey: domainKey,
        displayName: tabItem.domain || tabItem.normalizedUrl,
        normalizedTitle: tabItem.domain || tabItem.normalizedUrl,
        objectType: 'BrowserTab',
        processName,
        domain: tabItem.domain || undefined,
      });
    }
    if (tabItem.isActive) {
      focusedClassificationKeys.push(domainKey);
    }
  }

  const uniqueFocusedClassificationKeys = [...new Set(focusedClassificationKeys)];

  return {
    protocolVersion: PROTOCOL_VERSION,
    source: 'browser-extension',
    plugin,
    controlRevision: control.revision,
    snapshot: {
      records: [...recordMap.values()],
      focusedClassificationKey: uniqueFocusedClassificationKeys[0] || null,
      focusedClassificationKeys: uniqueFocusedClassificationKeys,
      suppressRules: [
        { typePattern: 'AppWindow', processPattern: processName },
      ],
      timestamp: new Date().toISOString(),
    },
  };
}

async function requestRuleMatches(candidates, { bridge, plugin, control }) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return new Map();
  }
  await assertCurrentPairing(bridge);
  const response = await fetch(bridge.endpoint, {
    method: 'POST',
    headers: bridge.headers,
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify({
      protocolVersion: PROTOCOL_VERSION,
      source: 'browser-extension',
      requestType: 'match-rules',
      plugin,
      controlRevision: control.revision,
      candidates,
    }),
  });
  // Rule failures must not fall back to an unfiltered browser snapshot.
  if (!response.ok) {
    throw new Error(`bridge_http_${response.status}`);
  }
  const data = await response.json();
  if (!data || data.ok !== true || !Array.isArray(data.matches)) {
    throw new Error('invalid_rule_response');
  }
  const map = new Map();
  for (const item of data.matches) {
    if (!item || typeof item.candidateKey !== 'string' ||
        !Array.isArray(item.whitelist) || !Array.isArray(item.blacklist)) throw new Error('invalid_rule_response');
    map.set(item.candidateKey, {
      whitelist: item.whitelist,
      blacklist: item.blacklist,
    });
  }
  if (candidates.some(candidate => !map.has(candidate.candidateKey))) throw new Error('incomplete_rule_response');
  return map;
}

async function pushSnapshot() {
  if (pushRunning) {
    pushPending = true;
    return;
  }
  pushRunning = true;
  try {
    do {
      pushPending = false;
      const session = await refreshBrowserControl();
      const payload = await collectSnapshot(session);
      if (!payload) continue;
      const bridge = session.bridge;
      await assertCurrentPairing(bridge);
      const response = await fetch(bridge.endpoint, {
        method: 'POST',
        headers: bridge.headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`bridge_http_${response.status}`);
    } while (pushPending);
  } catch (error) {
    await saveBridgeStatus(error.message === 'browser_control_unsupported' ? 'unsupported' :
      error.message === 'pairing_required' ? 'pairing-required' : 'error', error.message);
    throw error;
  } finally {
    pushRunning = false;
    if (pushPending) {
      queuePush();
    }
  }
}

function queuePush(force = false) {
  if (!force && Date.now() < pausedUntil) return;
  if (pushQueued) {
    return;
  }
  pushQueued = true;
  setTimeout(() => {
    pushQueued = false;
    void pushSnapshot().catch(() => {
      // Desktop app might not be running yet.
    });
  }, 200);
}

function ensureHeartbeatAlarm() {
  chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: HEARTBEAT_MINUTES });
}

chrome.runtime.onInstalled.addListener(() => {
  ensureHeartbeatAlarm();
  queuePush(true);
});

chrome.runtime.onStartup.addListener(() => {
  ensureHeartbeatAlarm();
  queuePush(true);
});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === HEARTBEAT_ALARM) {
    queuePush(true);
  }
});

chrome.tabs.onActivated.addListener(() => queuePush());
chrome.tabs.onRemoved.addListener(() => queuePush());
chrome.tabs.onCreated.addListener(() => queuePush());
chrome.tabs.onAttached.addListener(() => queuePush());
chrome.tabs.onDetached.addListener(() => queuePush());
chrome.tabs.onUpdated.addListener(() => queuePush());
chrome.windows.onFocusChanged.addListener(() => queuePush());

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'get-control-status') {
    void refreshBrowserControl().then(({ control }) => sendResponse({ ok: true, ...control }))
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === 'sync-now') {
    queuePush(true);
    sendResponse({ ok: true });
    return true;
  }
  return false;
});
