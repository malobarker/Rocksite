// Checks file sizes before a long upload starts, and shows that it is running.
const form = document.querySelector('form.panel');
const status = document.getElementById('upload-status');

form.addEventListener('submit', (event) => {
  const files = [...form.querySelectorAll('input[type="file"]')]
    .flatMap((input) => [...input.files].map((file) => ({ file, max: Number(input.dataset.maxMb) })));
  const tooBig = files.find(({ file, max }) => file.size > max * 1024 * 1024);
  if (tooBig) {
    event.preventDefault();
    status.textContent = `${tooBig.file.name} is larger than ${tooBig.max} MB. Choose a smaller one.`;
    return;
  }
  if (files.length) status.textContent = 'Uploading. Keep this page open until it finishes.';
  event.submitter.disabled = true;
});
// Coming back with the browser's back button must not leave the form stuck.
window.addEventListener('pageshow', () => {
  form.querySelectorAll('button').forEach((button) => { button.disabled = false; });
  status.textContent = '';
});
