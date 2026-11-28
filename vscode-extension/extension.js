const http = require('node:http');
const path = require('node:path');
const vscode = require('vscode');

const PROTOCOL_VERSION = '1.1';
const BRIDGE_ENDPOINT = 'http://127.0.0.1:17321/plugin-bridge';
const HEARTBEAT_INTERVAL_MS = 1000;
const REQUEST_TIMEOUT_MS = 1500;
let bridgeToken = '';

function getBridgeEndpoint() {
  const configured = vscode.workspace.getConfiguration?.('kewuToolbox')?.get('bridgeEndpoint', BRIDGE_ENDPOINT) || BRIDGE_ENDPOINT;
  const endpoint = new URL(configured);
  if (endpoint.protocol !== 'http:' || !['127.0.0.1','localhost'].includes(endpoint.hostname) || endpoint.pathname !== '/plugin-bridge') throw new Error('invalid_bridge_endpoint');
  return endpoint.toString();
}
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
    notes: 'Compatible with workspace-level VS Code process replacement.',
  },
];

function normalizeFsPath(input) {
  if (typeof input !== 'string') {
    return '';
  }
  const normalized = input.trim().replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function toNonEmptyString(value, fallback = '') {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function getWorkspaceName() {
  const fromWorkspace = toNonEmptyString(vscode.workspace.name);
  if (fromWorkspace) {
    return fromWorkspace;
  }

  const workspaceFile = vscode.workspace.workspaceFile;
  if (workspaceFile && workspaceFile.scheme === 'file') {
    const basename = path.basename(workspaceFile.fsPath, path.extname(workspaceFile.fsPath));
    if (basename) {
      return basename;
    }
  }

  const folders = Array.isArray(vscode.workspace.workspaceFolders)
    ? vscode.workspace.workspaceFolders
    : [];
  if (folders.length === 1) {
    return toNonEmptyString(folders[0].name, '未命名工作区');
  }
  if (folders.length > 1) {
    return `${folders.length}个文件夹工作区`;
  }
  return '未打开工作区';
}

function getWorkspaceIdentity() {
  const workspaceFile = vscode.workspace.workspaceFile;
  if (workspaceFile && workspaceFile.scheme === 'file') {
    const normalizedPath = normalizeFsPath(workspaceFile.fsPath);
    if (normalizedPath) {
      return `workspace-file:${normalizedPath}`;
    }
  }
  if (workspaceFile && workspaceFile.scheme !== 'file') {
    return `workspace-uri:${workspaceFile.toString()}`;
  }

  const folders = Array.isArray(vscode.workspace.workspaceFolders)
    ? vscode.workspace.workspaceFolders
    : [];
  const folderKeys = folders
    .filter(folder => folder && folder.uri)
    .map(folder => folder.uri.scheme === 'file'
      ? normalizeFsPath(folder.uri.fsPath)
      : folder.uri.toString())
    .filter(Boolean)
    .sort();
  if (folderKeys.length > 0) {
    return `workspace-folders:${folderKeys.join('|')}`;
  }

  return 'workspace-empty';
}

function getVsCodeProcessName() {
  const fromExecPath = path.basename(process.execPath || '').trim().toLowerCase();
  if (fromExecPath) {
    return fromExecPath;
  }
  return 'code.exe';
}

function getPluginMeta(context, instanceSuffix) {
  const version = toNonEmptyString(context?.extension?.packageJSON?.version, '0.0.0');
  return {
    id: `official-vscode-workspace-bridge-${instanceSuffix}`,
    name: 'Kewu VSCode 工作区桥接插件',
    version,
    minAppVersion: '2.5.0',
    homepageUrl: 'https://github.com/kewuuuu/KewuToolbox',
    isOfficial: true,
    compatibility: PLUGIN_COMPATIBILITY,
  };
}

function postJson(urlString, payload, timeoutMs = REQUEST_TIMEOUT_MS) {
  if (!/^[a-f0-9]{64}$/i.test(bridgeToken)) return Promise.reject(new Error('pairing_required'));
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload ?? {});
    const target = new URL(urlString);
    const request = http.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        path: target.pathname,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Authorization: `Bearer ${bridgeToken}`,
        },
      },
      response => {
        let raw = '';
        response.setEncoding('utf8');
        response.on('data', chunk => {
          raw += chunk;
        });
        response.on('end', () => {
          const statusCode = response.statusCode || 0;
          if (statusCode < 200 || statusCode >= 300) {
            reject(new Error(`http_${statusCode}`));
            return;
          }
          if (!raw.trim()) {
            resolve(null);
            return;
          }
          try {
            resolve(JSON.parse(raw));
          } catch {
            resolve(null);
          }
        });
      },
    );

    request.on('timeout', () => {
      request.destroy(new Error('timeout'));
    });
    request.on('error', error => {
      reject(error);
    });
    request.write(body);
    request.end();
  });
}

async function requestRuleMatch(pluginMeta, candidate) {
  try {
    const data = await postJson(getBridgeEndpoint(), {
      protocolVersion: PROTOCOL_VERSION,
      source: 'vscode-plugin',
      requestType: 'match-rules',
      plugin: pluginMeta,
      candidates: [candidate],
    });
    if (!data || data.ok !== true || !Array.isArray(data.matches)) {
      return { whitelist: [], blacklist: [] };
    }
    const matched = data.matches.find(
      item => item && item.candidateKey === candidate.candidateKey,
    );
    if (!matched) {
      return { whitelist: [], blacklist: [] };
    }
    return {
      whitelist: Array.isArray(matched.whitelist) ? matched.whitelist : [],
      blacklist: Array.isArray(matched.blacklist) ? matched.blacklist : [],
    };
  } catch {
    return { whitelist: [], blacklist: [] };
  }
}

async function buildSnapshot(pluginMeta) {
  const workspaceName = getWorkspaceName();
  const workspaceIdentity = getWorkspaceIdentity();
  const processName = getVsCodeProcessName();
  const workspaceDisplayName = `${workspaceName} - Visual Studio Code`;
  const workspaceKey = `plugin-vscode-workspace|${workspaceIdentity}`;
  const focused = Boolean(vscode.window.state.focused);

  const candidate = {
    candidateKey: workspaceKey,
    displayName: workspaceDisplayName,
    normalizedTitle: workspaceDisplayName,
    objectType: 'AppWindow',
    processName,
  };

  const matchedRules = await requestRuleMatch(pluginMeta, candidate);
  const hasBlacklist = Array.isArray(matchedRules.blacklist) && matchedRules.blacklist.length > 0;
  const whitelistRules = Array.isArray(matchedRules.whitelist) ? matchedRules.whitelist : [];

  let records = [];
  let focusedClassificationKeys = [];

  if (!hasBlacklist && whitelistRules.length > 0) {
    records = whitelistRules
      .filter(rule => rule && typeof rule.id === 'string' && rule.id)
      .map(rule => {
        const fallbackName =
          toNonEmptyString(rule.namePattern) ||
          toNonEmptyString(rule.typePattern) ||
          toNonEmptyString(rule.processPattern) ||
          rule.id;
        return {
          classificationKey: `process-whitelist|${rule.id}`,
          displayName: toNonEmptyString(rule.name, fallbackName),
          normalizedTitle: workspaceDisplayName,
          objectType: 'AppWindow',
          processName,
        };
      });

    if (focused && records.length > 0) {
      focusedClassificationKeys = records.map(record => record.classificationKey);
    }
  } else if (!hasBlacklist) {
    records = [
      {
        classificationKey: workspaceKey,
        displayName: workspaceDisplayName,
        normalizedTitle: workspaceDisplayName,
        objectType: 'AppWindow',
        processName,
      },
    ];

    if (focused) {
      focusedClassificationKeys = [workspaceKey];
    }
  }

  const uniqueFocusedClassificationKeys = [...new Set(focusedClassificationKeys)];

  return {
    protocolVersion: PROTOCOL_VERSION,
    source: 'vscode-plugin',
    plugin: pluginMeta,
    snapshot: {
      timestamp: new Date().toISOString(),
      focusedClassificationKey: uniqueFocusedClassificationKeys[0] || null,
      focusedClassificationKeys: uniqueFocusedClassificationKeys,
      suppressRules: [
        {
          typePattern: 'AppWindow',
          processPattern: processName,
        },
      ],
      records,
    },
  };
}

function createScheduler(context) {
  const instanceSuffix = `${process.pid}-${Date.now().toString(36)}`;
  const pluginMeta = getPluginMeta(context, instanceSuffix);
  let running = false;
  let pending = false;
  let disposed = false;

  const run = async () => {
    if (disposed) {
      return;
    }
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      const payload = await buildSnapshot(pluginMeta);
      if (!disposed) {
        await postJson(getBridgeEndpoint(), payload);
      }
    } catch {
      // Bridge unavailable or transient errors are ignored.
    } finally {
      running = false;
      if (pending && !disposed) {
        pending = false;
        void run();
      }
    }
  };

  return { run, dispose: () => { disposed = true; pending = false; } };
}

async function activate(context) {
  const scheduler = createScheduler(context);
  bridgeToken = await context.secrets.get('kewuToolbox.bridgeToken') || '';

  context.subscriptions.push(vscode.commands.registerCommand('kewuToolboxVscodeBridge.pair', async () => {
    const endpoint = await vscode.window.showInputBox({title:'KewuToolbox 配对',prompt:'粘贴桌面端设置中显示的 /plugin-bridge 地址',value:getBridgeEndpoint(),ignoreFocusOut:true});
    if (endpoint === undefined) return;
    const url = new URL(endpoint);
    if (url.protocol !== 'http:' || !['127.0.0.1','localhost'].includes(url.hostname) || url.pathname !== '/plugin-bridge') {
      await vscode.window.showErrorMessage('请输入本机 /plugin-bridge 地址'); return;
    }
    const token = await vscode.window.showInputBox({title:'KewuToolbox 配对',prompt:'粘贴桌面端配对密钥',password:true,ignoreFocusOut:true});
    if (token === undefined) return;
    if (!/^[a-f0-9]{64}$/i.test(token.trim())) { await vscode.window.showErrorMessage('配对密钥格式无效'); return; }
    await context.secrets.store('kewuToolbox.bridgeToken',token.trim());
    await vscode.workspace.getConfiguration('kewuToolbox').update('bridgeEndpoint',url.toString(),vscode.ConfigurationTarget.Global);
    bridgeToken = token.trim();
    await scheduler.run();
    await vscode.window.showInformationMessage('配对配置已保存');
  }));

  context.subscriptions.push(
    vscode.commands.registerCommand('kewuToolboxVscodeBridge.forceSync', () => scheduler.run()),
  );
  context.subscriptions.push(vscode.window.onDidChangeWindowState(() => scheduler.run()));
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => scheduler.run()));
  context.subscriptions.push(
    vscode.window.onDidChangeVisibleTextEditors(() => scheduler.run()),
  );

  const timer = setInterval(() => {
    void scheduler.run();
  }, HEARTBEAT_INTERVAL_MS);
  context.subscriptions.push(
    new vscode.Disposable(() => {
      clearInterval(timer);
      scheduler.dispose();
    }),
  );

  void scheduler.run();
}

function deactivate() {}

module.exports = {
  activate,
  deactivate,
};
