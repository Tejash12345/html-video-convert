// `settings` are the export settings a template starts with.
export const TEMPLATES = [
  {
    id: 'launch-title',
    name: 'Launch title',
    about: 'Big headline behind opening shutters',
    settings: { shape: 'landscape', duration: 6 }
  },
  {
    id: 'countdown',
    name: 'Film countdown',
    about: 'Leader with a sweep and a last word',
    settings: { shape: 'landscape', duration: 6.5 }
  },
  {
    id: 'quote',
    name: 'Read-along quote',
    about: 'Words light up at reading speed',
    settings: { shape: 'vertical', duration: 5.5 }
  },
  {
    id: 'bar-chart',
    name: 'Bar chart',
    about: 'Five bars that grow and count',
    settings: { shape: 'square', duration: 4 }
  },
  {
    id: 'terminal',
    name: 'Terminal typing',
    about: 'Commands typed out with answers',
    settings: { shape: 'landscape', duration: 9 }
  },
  {
    id: 'lower-third',
    name: 'Lower third',
    about: 'Name bar on a transparent background',
    settings: { shape: 'landscape', duration: 6.5, format: 'webm', transparent: true }
  }
];

export const BLANK_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>My animation</title>
<style>
:root {
  --background: #1d2b53; /* Background */
  --text: #ffffff; /* Text */
}

body {
  height: 100vh;
  margin: 0;
  display: grid;
  place-items: center;
  background: var(--background);
  color: var(--text);
  font: 700 12vmin system-ui, sans-serif;
}

h1 { font-size: 1em; animation: arrive 1s ease-out both; }
@keyframes arrive { from { opacity: 0; transform: translateY(0.6em); } }
</style>
</head>
<body>
<h1 data-edit="Text">Hello</h1>
</body>
</html>
`;

export async function loadTemplate(id) {
  const response = await fetch(`/templates/${id}.html`);
  if (!response.ok) throw new Error('This template did not load. Check your connection and try again.');
  return response.text();
}
