const invite = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
const state = document.querySelector('#state');
const code = document.querySelector('#code');
const waiting = document.querySelector('#waiting');
const retry = document.querySelector('#retry');
let deadline;

async function pair() {
  retry.hidden = true;
  state.classList.remove('error');
  if (!/^[a-f0-9]{48}$/.test(invite)) {
    state.textContent = '请在电脑控制面板生成新的二维码并扫码。';
    return;
  }
  try {
    if (!deadline) {
      state.textContent = '正在验证二维码…';
      const response = await fetch('./claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invite }),
      });
      const result = await response.json();
      if (!response.ok) {
        state.textContent = result.error || '配对失败，请重新扫码。';
        state.classList.add('error');
        retry.hidden = response.status < 500 && response.status !== 429;
        return;
      }
      code.textContent = result.code;
      deadline = Date.now() + 180_000;
    }
    state.textContent = '请在电脑上核对数字，确认后允许这部手机连接。';
    waiting.hidden = false;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      const response = await fetch('./pair/complete', { method: 'POST' });
      if (response.ok) return location.replace('./');
      // The desktop returns 401 until the user approves the pending grant.
      if (![401, 409].includes(response.status)) throw new Error();
    }
    waiting.hidden = true;
    code.textContent = '';
    state.textContent = '确认超时，请在电脑上生成新的二维码并扫码。';
    state.classList.add('error');
  } catch {
    waiting.hidden = true;
    state.classList.add('error');
    state.textContent = '暂时连不上电脑，请检查网络后重试。';
    retry.hidden = false;
  }
}
retry.addEventListener('click', pair);
void pair();
