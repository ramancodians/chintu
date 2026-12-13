const el = (id) => document.getElementById(id);
let awaitingOffer = false;
function showTab(results) {
  el('chat').hidden = results;
  el('results').hidden = !results;
  document.querySelector('footer').hidden = results;
  el(results ? 'resultsTab' : 'chatTab').setAttribute('aria-current', 'page');
  el(results ? 'chatTab' : 'resultsTab').removeAttribute('aria-current');
}
el('chatTab').onclick = () => showTab(false);
el('resultsTab').onclick = () => showTab(true);
function bubble(text, fromUser) {
  const item = document.createElement('div');
  item.className = 'bubble' + (fromUser ? ' user' : '');
  item.textContent = text;
  el('history').append(item);
  el('chat').scrollTop = el('chat').scrollHeight;
  return item;
}
function shareButton(text) {
  const btn = document.createElement('button');
  btn.className = 'action';
  btn.textContent = navigator.share ? 'Share result' : 'Copy result';
  btn.onclick = async () => {
    try {
      if (navigator.share) await navigator.share({ text });
      else {
        await navigator.clipboard.writeText(text);
        btn.textContent = 'Copied';
      }
    } catch (e) {
      if (e.name !== 'AbortError') btn.textContent = 'Select the text to copy';
    }
  };
  return btn;
}
function save(text) {
  el('stage').contentWindow?.chintuStage?.play('Present');
  const item = bubble(text, false);
  item.append(document.createElement('br'), shareButton(text));
  const card = document.createElement('article');
  card.append(document.createTextNode(text), document.createElement('br'), shareButton(text));
  el('saved').prepend(card);
  el('empty').hidden = true;
}
function send(value) {
  const text = value.trim();
  if (!text) return;
  el('welcome').hidden = true;
  el('chat').classList.add('in-chat');
  bubble(text, true);
  if (awaitingOffer) {
    awaitingOffer = false;
    save('Weekend offer\n\n' + text + '\n\nVisit us this weekend or message us to reserve yours.');
  } else if (/brief/i.test(text)) {
    save(
      'Daily briefing · Sample workspace\n\nTwo enquiries need replies. Your next booking is at 11:30 AM. One supplier invoice is due today.',
    );
  } else if (/offer|draft/i.test(text)) {
    awaitingOffer = true;
    el('stage').contentWindow?.chintuStage?.play('Listen');
    bubble(
      'What offer would you like customers to hear about? Include the product and price or discount.',
      false,
    );
  } else {
    bubble(
      'This browser preview has two sample jobs. Ask for a daily briefing or a shop offer. The Android app connects to your Chintu workspace for other requests.',
      false,
    );
  }
  el('message').value = '';
  el('chat').scrollTop = el('chat').scrollHeight;
}
document.querySelector('form').onsubmit = (event) => {
  event.preventDefault();
  send(el('message').value);
};
document.querySelectorAll('.prompt').forEach((button) => {
  button.onclick = () => send(button.childNodes[0].textContent);
});
