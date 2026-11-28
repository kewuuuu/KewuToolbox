const BRIDGE_ENDPOINT = 'http://127.0.0.1:17321/plugin-bridge';
const HEARTBEAT_ALARM = 'mindful_bridge_heartbeat';
const HEARTBEAT_MINUTES = 0.5;
const PLUGIN_ID = 'official-browser-bridge';
const PLUGIN_NAME = 'Kewu 浏览器桥接插件';
const PROTOCOL_VERSION = '1.1';
const PLUGIN_COMPATIBILITY = [
  {
    pluginVersion: '1.1.0', compatibleKewuToolboxVersions: '>=2.5.0 <3.0.0',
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
    minAppVersion: '2.5.0',
    homepageUrl: manifest.homepage_url || undefined,
    isOfficial: true,
    compatibility: PLUGIN_COMPATIBILITY,
  };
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

async function collectSnapshot() {
  const browserId = detectBrowser();
  const processName = browserIdToProcessName(browserId);
  const [allTabs, activeTabs, lastFocusedWindow] = await Promise.all([
    chrome.tabs.query({}),
    chrome.tabs.query({ active: true, lastFocusedWindow: true }),
    chrome.windows.getLastFocused(),
  ]);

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
      normalizedUrl,
      domain,
      displayName,
    });
  }

  const activeUrl = lastFocusedWindow?.focused
    ? normalizeWebUrlFromUrl(activeTabs[0]?.url)
    : null;
  const ruleMatchMap = await requestRuleMatches(
    tabItems.map(item => ({
      candidateKey: item.normalizedUrl,
      displayName: item.displayName,
      normalizedTitle: item.normalizedUrl,
      objectType: 'BrowserTab',
      processName,
      domain: item.domain || undefined,
    })),
  );

  const recordMap = new Map();
  const focusedClassificationKeys = [];
  for (const tabItem of tabItems) {
    const match = ruleMatchMap.get(tabItem.normalizedUrl) || {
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
        if (activeUrl === tabItem.normalizedUrl) {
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
    if (activeUrl === tabItem.normalizedUrl) {
      focusedClassificationKeys.push(domainKey);
    }
  }

  const uniqueFocusedClassificationKeys = [...new Set(focusedClassificationKeys)];

  return {
    protocolVersion: PROTOCOL_VERSION,
    source: 'browser-extension',
    plugin: await getPluginMeta(),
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

async function requestRuleMatches(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return new Map();
  }
  try {
    const bridge = await getBridgeRequestOptions();
    const response = await fetch(bridge.endpoint, {
      method: 'POST',
      headers: bridge.headers,
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({
        protocolVersion: PROTOCOL_VERSION,
        source: 'browser-extension',
        requestType: 'match-rules',
        plugin: await getPluginMeta(),
        candidates,
      }),
    });
    if (!response.ok) {
      return new Map();
    }
    const data = await response.json();
    if (!data || data.ok !== true || !Array.isArray(data.matches)) {
      return new Map();
    }
    const map = new Map();
    for (const item of data.matches) {
      if (!item || typeof item.candidateKey !== 'string') {
        continue;
      }
      map.set(item.candidateKey, {
        whitelist: Array.isArray(item.whitelist) ? item.whitelist : [],
        blacklist: Array.isArray(item.blacklist) ? item.blacklist : [],
      });
    }
    return map;
  } catch {
    return new Map();
  }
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
      const payload = await collectSnapshot();
      const bridge = await getBridgeRequestOptions();
      const response = await fetch(bridge.endpoint, {
        method: 'POST',
        headers: bridge.headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`bridge_http_${response.status}`);
    } while (pushPending);
  } finally {
    pushRunning = false;
    if (pushPending) {
      queuePush();
    }
  }
}

function queuePush() {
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
  queuePush();
});

chrome.runtime.onStartup.addListener(() => {
  ensureHeartbeatAlarm();
  queuePush();
});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === HEARTBEAT_ALARM) {
    queuePush();
  }
});

chrome.tabs.onActivated.addListener(() => queuePush());
chrome.tabs.onRemoved.addListener(() => queuePush());
chrome.tabs.onCreated.addListener(() => queuePush());
chrome.tabs.onAttached.addListener(() => queuePush());
chrome.tabs.onDetached.addListener(() => queuePush());
chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.title || changeInfo.status === 'complete') {
    queuePush();
  }
});
chrome.windows.onFocusChanged.addListener(() => queuePush());

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== 'sync-now') {
    return false;
  }

  queuePush();
  sendResponse({ ok: true });
  return true;
});
