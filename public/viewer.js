// Clicking a thumbnail swaps the main photo. Without this script the links open the photo instead.
const main = document.getElementById('viewer-image');
const mainLink = document.getElementById('viewer-link');
const links = [...document.querySelectorAll('.thumbs a')];

for (const link of links) {
  link.addEventListener('click', (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    main.src = link.href;
    main.width = link.dataset.width;
    main.height = link.dataset.height;
    mainLink.href = link.href;
    links.forEach((l) => l.toggleAttribute('aria-current', false));
    link.setAttribute('aria-current', 'true');
  });
}
