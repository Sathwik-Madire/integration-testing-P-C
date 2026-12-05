'use strict';

const fs = require('fs');
const path = require('path');

// One logo file serves Studio and these standalone pages.
const LOGO_FILE = path.join(__dirname, '..', '..', '..', '..', '..', 'apps', 'studio', 'web', 'public', 'truviq-logo.png');

/** The Truviq logo as an <img> on a white chip (the artwork is black), or '' when the file is missing. Embedded as a data: URL so the page stays self-contained. */
function logoHtml() {
  try {
    const src = 'data:image/png;base64,' + fs.readFileSync(LOGO_FILE).toString('base64');
    return `<img class="brand-logo" src="${src}" alt="Truviq Systems">`;
  } catch {
    return '';
  }
}

const LOGO_CSS = '.brand-logo { margin-left: auto; height: 44px; width: auto; background: #fff; border-radius: 4px; padding: 3px 10px; }';

module.exports = { logoHtml, LOGO_CSS };
