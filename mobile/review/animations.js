const labels = {
  Idle: 'Standing by',
  Wave: 'Greeting',
  Walk: 'Walking',
  Think: 'Thinking',
  Call: 'Calling',
  ReadLedger: 'Checking books',
  Paint: 'Painting',
  Code: 'Coding',
  Write: 'Writing',
  Listen: 'Listening',
  Present: 'Presenting',
  Celebrate: 'Celebrating',
};
const frame = document.querySelector('iframe');
const picker = document.getElementById('clips');
let current = new URLSearchParams(location.search).get('clip');
if (!Object.hasOwn(labels, current)) current = 'Idle';
function select(name) {
  current = name;
  const url = new URL(location.href);
  url.searchParams.set('clip', name);
  history.replaceState(null, '', url);
  document.getElementById('pose').textContent = labels[name];
  picker
    .querySelectorAll('button')
    .forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.clip === name)));
  frame.contentWindow?.chintuStage?.play(name);
}
for (const [name, label] of Object.entries(labels)) {
  const button = document.createElement('button');
  button.textContent = label;
  button.dataset.clip = name;
  button.onclick = () => select(name);
  picker.append(button);
}
window.addEventListener('message', (event) => {
  if (event.origin !== location.origin || event.source !== frame.contentWindow) return;
  if (event.data?.type === 'chintu-stage-unavailable') {
    document.getElementById('rendererStatus').textContent =
      'Showing still poses. Live animation requires WebGL 2.';
  }
  select(current);
});
select(current);
