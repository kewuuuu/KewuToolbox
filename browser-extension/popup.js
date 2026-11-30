const statusEl = document.getElementById('status');
const tokenEl = document.getElementById('token');
const endpointEl = document.getElementById('endpoint');
function validatePairing() {
  const token = tokenEl.value.trim();
  const endpoint = new URL(endpointEl.value.trim());
  if (!/^[a-f0-9]{64}$/i.test(token)) throw new Error('请输入桌面端显示的完整配对密钥');
  if (endpoint.protocol !== 'http:' || !['127.0.0.1','localhost'].includes(endpoint.hostname) || endpoint.pathname !== '/plugin-bridge') throw new Error('接口必须是本机 /plugin-bridge 地址');
  return {token,endpoint};
}
async function refreshStatus() {
  try {
    validatePairing();
    const response = await chrome.runtime.sendMessage({ type: 'get-control-status' });
    if (!response?.ok) throw new Error(response?.error || 'bridge_unavailable');
    showStatus(response.enabled ? 'enabled' : 'paused');
  } catch (error) {
    showStatus('error', error.message);
  }
}

function showStatus(state, detail) {
  const errors = {
    browser_control_unsupported: '桌面端不支持采集开关，请升级至 2.5.1 或更新版本；未读取网页信息',
    pairing_required: '尚未配对或密钥无效，请从桌面端重新复制',
    pairing_changed: '配对地址已变化，请再次同步',
    invalid_bridge_endpoint: '接口必须是本机 /plugin-bridge 地址',
  };
  statusEl.textContent = state === 'enabled' ? '已连接，网页采集已启用' :
    state === 'paused' ? '已连接，网页采集已暂停' :
      state === 'unsupported' ? errors.browser_control_unsupported :
        errors[detail] || '尚未连接；未读取网页信息，请先启动桌面端并检查配对';
  statusEl.style.color = state === 'enabled' ? '#22c55e' : '#f59e0b';
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes.kewuBridgeStatus?.newValue) return;
  const status = changes.kewuBridgeStatus.newValue;
  showStatus(status.state, status.detail);
});
document.getElementById('savePairingBtn').addEventListener('click', async () => {
  try {
    const {token,endpoint} = validatePairing();
    await chrome.storage.local.set({kewuBridgeToken:token,kewuBridgeEndpoint:endpoint.toString()});
    await refreshStatus();
    await chrome.runtime.sendMessage({type:'sync-now'});
  } catch (error) { statusEl.textContent = error.message; }
});
document.getElementById('syncBtn').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({type:'sync-now'}); await refreshStatus();
});
void (async () => {
  const config = await chrome.storage.local.get(['kewuBridgeToken','kewuBridgeEndpoint']);
  tokenEl.value = config.kewuBridgeToken || ''; endpointEl.value = config.kewuBridgeEndpoint || endpointEl.value;
  await refreshStatus();
})();
