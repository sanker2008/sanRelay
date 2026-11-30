const invite = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
const state = document.querySelector('#state');
try {
  if (!/^[a-f0-9]{48}$/.test(invite)) throw Error('请在电脑上生成新的二维码并扫码。');
  const response = await fetch('./claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ invite }),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  state.textContent = '请在电脑上核对以下数字，然后允许这部手机。';
  document.querySelector('#code').textContent = result.code;
  let approved = false;
  for (let i = 0; i < 90; i++) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    if ((await fetch('./pair/complete', { method: 'POST' })).ok) {
      approved = true;
      break;
    }
  }
  if (approved) location.replace('./');
  else throw Error('确认超时，请重新扫码。');
} catch (error) {
  state.textContent = error.message;
  document.querySelector('#code').textContent = '';
}
