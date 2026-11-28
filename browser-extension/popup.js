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
    const {token,endpoint} = validatePairing();
    const response = await fetch(new URL('/health',endpoint), {headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(5000)});
    if (!response.ok) throw new Error(response.status === 401 ? '密钥无效，请重新配对' : '桌面端连接失败');
    statusEl.textContent = '已配对并连接'; statusEl.style.color = '#22c55e';
  } catch (error) { statusEl.textContent = error.message || '请先启动桌面端并完成配对'; statusEl.style.color = '#f59e0b'; }
}
document.getElementById('savePairingBtn').addEventListener('click', async () => {
  try {
    const {token,endpoint} = validatePairing();
    await chrome.storage.local.set({kewuBridgeToken:token,kewuBridgeEndpoint:endpoint.toString()});
    await refreshStatus();
    chrome.runtime.sendMessage({type:'sync-now'});
  } catch (error) { statusEl.textContent = error.message; }
});
document.getElementById('syncBtn').addEventListener('click', async () => {
  chrome.runtime.sendMessage({type:'sync-now'}); await refreshStatus();
});
void (async () => {
  const config = await chrome.storage.local.get(['kewuBridgeToken','kewuBridgeEndpoint']);
  tokenEl.value = config.kewuBridgeToken || ''; endpointEl.value = config.kewuBridgeEndpoint || endpointEl.value;
  await refreshStatus();
})();
