// Updates the grid as you type or pick a color. Without this script the form still works by reloading.
const form = document.getElementById('filter');
const search = document.getElementById('q');
const buttons = [...form.querySelectorAll('.colors button')];
let color = buttons.find((b) => b.getAttribute('aria-pressed') === 'true')?.value ?? '';
let timer;
let request;

async function update() {
  clearTimeout(timer);
  request?.abort();
  request = new AbortController();
  const { signal } = request;

  const params = new URLSearchParams();
  if (search.value.trim()) params.set('q', search.value.trim());
  if (color) params.set('color', color);
  const url = params.size ? `/?${params}` : '/';
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`Search failed: ${response.status}`);
    const page = new DOMParser().parseFromString(await response.text(), 'text/html');
    for (const id of ['count', 'results']) {
      document.getElementById(id).replaceChildren(...page.getElementById(id).childNodes);
    }
    history.replaceState(null, '', url);
  } catch (error) {
    if (!signal.aborted) location.assign(`${url}#gallery`);
  }
}

search.addEventListener('input', () => {
  clearTimeout(timer);
  timer = setTimeout(update, 200);
});
form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (buttons.includes(event.submitter)) {
    color = event.submitter.value;
    for (const b of buttons) b.setAttribute('aria-pressed', String(b === event.submitter));
  }
  update();
});
