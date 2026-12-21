// Apply the saved theme before first paint to avoid a flash of the wrong colours.
(function () {
  var t = localStorage.getItem('spurgeon-theme') || 'system';
  if (t === 'system') t = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = t;
})();
