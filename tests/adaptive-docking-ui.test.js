const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8');
const styles = fs.readFileSync(path.join(root, 'renderer', 'styles.css'), 'utf8');
const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');

test('trusted bridge carries collapse state to main and dock state back to renderer', () => {
  assert.match(preload, /setWindowCollapsed:\s*\(collapsed\)\s*=>\s*ipcRenderer\.send\('window:set-collapsed'/);
  assert.match(preload, /'window:dock-state'/);
  assert.match(main, /onTrusted\('window:set-collapsed'/);
  assert.match(main, /send\('window:dock-state'/);
  assert.match(renderer, /volyxLens\.setWindowCollapsed\(collapsed\)/);
  assert.match(renderer, /volyxLens\.on\('window:dock-state'/);
});

test('native dragging stays free and docking auto-fits only after user movement settles', () => {
  assert.match(main, /require\('\.\/src\/window-docking'\)/);
  assert.match(main, /require\('\.\/src\/window-auto-fit'\)/);
  assert.match(main, /dockSideForIntent/);
  assert.match(main, /railCenter/);
  assert.match(main, /win\.setBounds\(nextBounds/);
  assert.match(main, /screen\.getDisplayNearestPoint/);
  assert.match(main, /if \(process\.platform === 'linux'\) \{[\s\S]*?win\.on\('move',[\s\S]*?Date\.now\(\) < programmaticMoveUntil[\s\S]*?sameBounds\(bounds, lastAppliedDockBounds\)[\s\S]*?windowAutoFit\?\.beginManualMove\(\)[\s\S]*?windowAutoFit\?\.recordMove\(screen\.getCursorScreenPoint\(\)\)/);
  assert.match(main, /sameBounds\(bounds, lastAppliedDockBounds\)\) \{[\s\S]*?windowAutoFit\?\.cancel\(\);[\s\S]*?return;/, 'returning to the docked position cancels a pending fit');
  assert.match(main, /win\.on\('will-move',[\s\S]*windowAutoFit\?\.beginManualMove\(\)/);
  assert.match(main, /win\.on\('moved',[\s\S]*windowAutoFit\?\.recordMove\(screen\.getCursorScreenPoint\(\)\)/);
  assert.match(main, /lastAppliedDockBounds = \{ \.\.\.nextBounds \}/);
  assert.match(main, /programmaticMoveUntil = Date\.now\(\) \+ 150;[\s\S]*?win\.setBounds\(nextBounds, false\)/);
  assert.match(main, /linuxMoveTrackingReady = true;\n\s*rendererHasLoaded = true;/, 'Linux move tracking starts only after initial docking');
  assert.match(main, /win\.on\('close',[\s\S]*windowAutoFit\?\.cancel\(\)/);
  assert.match(main, /function fitWindowToMovedEdge\(anchor\)[\s\S]*if \(windowDock\.collapsed \|\| !anchor\) return;/);
  assert.match(main, /fitWindowToMovedEdge\(anchor\)[\s\S]*screen\.getDisplayNearestPoint\(anchor\)[\s\S]*dockSideForIntent\(\{ point: anchor, workArea: display\.workArea \}\)/);
  assert.match(main, /applyDockBounds\(\{ side, collapsed: false, anchor, targetDisplay: display \}\)/);
  assert.match(main, /function applyDockBounds[\s\S]*windowAutoFit\?\.cancel\(\)/);
  assert.match(main, /AUTO_FIT_DELAY_MS\s*=\s*400/);
  assert.match(main, /if \(!sameBounds\(currentBounds, nextBounds\)\) \{\s*programmaticMoveUntil[\s\S]*?win\.setBounds\(nextBounds, false\);/);
  assert.match(main, /onTrusted\('window:set-collapsed',[\s\S]*dockSideForIntent[\s\S]*applyDockBounds\(\{ side, collapsed: nextCollapsed, anchor \}\)/);
  assert.match(main, /did-finish-load[\s\S]*side:\s*windowDock\.side[\s\S]*collapsed:\s*windowDock\.collapsed/);
});

test('hide and show both resolve fresh edge intent from the visible rail position', () => {
  assert.match(main, /dockIntentPoint/);
  assert.match(main, /dockSideForIntent/);
  assert.match(
    main,
    /onTrusted\('window:set-collapsed',[\s\S]*dockIntentPoint\(\{[\s\S]*collapsed:\s*windowDock\.collapsed[\s\S]*dockSideForIntent\([\s\S]*applyDockBounds\(\{ side, collapsed: nextCollapsed, anchor \}\)/
  );
});

test('final dock bounds select the same display as the visible rail anchor', () => {
  assert.match(
    main,
    /function applyDockBounds[\s\S]*const resolvedAnchor[\s\S]*screen\.getDisplayNearestPoint\(resolvedAnchor\)[\s\S]*dockBounds\(\{ workArea: display\.workArea/
  );
});

test('renderer reload preserves a freely dragged expanded window', () => {
  assert.match(main, /let rendererHasLoaded = false;/);
  assert.match(
    main,
    /if \(!rendererHasLoaded\)[\s\S]*else if \(windowDock\.collapsed\) \{\s*applyDockBounds\(windowDock\);\s*\} else \{\s*publishDockState\(\);\s*\}\s*linuxMoveTrackingReady = true;\s*rendererHasLoaded = true;/
  );
});

test('renderer has explicit four-edge layouts and inward panel ordering', () => {
  assert.match(html, /id="app"[^>]*data-dock="top"/);
  for (const side of ['top', 'bottom', 'left', 'right']) {
    assert.match(styles, new RegExp(`#app\\[data-dock="${side}"\\]`));
  }
  assert.match(styles, /#app\[data-dock="bottom"\][\s\S]*flex-direction:\s*column-reverse/);
  assert.match(styles, /#app\[data-dock="left"\][\s\S]*flex-direction:\s*row/);
  assert.match(styles, /#app\[data-dock="right"\][\s\S]*flex-direction:\s*row-reverse/);
  assert.match(styles, /#app\[data-dock="left"\][\s\S]*#toolbar[\s\S]*flex-direction:\s*column/);
  assert.match(styles, /#app\[data-dock="right"\][\s\S]*#toolbar[\s\S]*flex-direction:\s*column/);
});

test('the expanded panel keeps a transparent scrollbar track instead of a bright native strip', () => {
  // The track staying transparent is what this test protects. The thumb used to be
  // transparent at rest too, which read as a truncated answer on Windows (VR-35), so
  // the thumb assertion now checks the resting and hover tokens instead.
  assert.match(styles, /#panel\s*\{[^}]*scrollbar-width:\s*thin[^}]*scrollbar-color:\s*var\(--sb-thumb\) transparent/);
  assert.match(styles, /#panel::\-webkit-scrollbar-track\s*\{[^}]*background:\s*transparent/);
  assert.match(styles, /#panel::\-webkit-scrollbar-thumb\s*\{[^}]*background:\s*var\(--sb-thumb\)/);
  assert.match(styles, /#panel:hover::\-webkit-scrollbar-thumb,\s*#panel:focus-within::\-webkit-scrollbar-thumb\s*\{[^}]*background:\s*var\(--sb-thumb-hover\)/);
});

test('the toolbar and its grip are drag targets while interactive controls stay no-drag', () => {
  assert.match(html, /class="tb-grab"[^>]*aria-hidden="true"/);
  assert.match(styles, /\.tb-grab\s*\{\s*-webkit-app-region:\s*drag/);
  assert.match(styles, /\.tb-grab[^}]*cursor:\s*grab/);
  assert.match(styles, /#toolbar\s*\{\s*-webkit-app-region:\s*drag/);
  assert.match(styles, /\.no-drag, button, input, textarea\s*\{\s*-webkit-app-region:\s*no-drag/);
});

test('opening a modal expands a collapsed native window and closing restores it', () => {
  assert.match(main, /let modalRestoreCollapsed = null/);
  assert.match(main, /const modalStateWasKnown = rendererModalStateReported[\s\S]*!modalStateWasKnown \|\| !uiModalOpen/);
  assert.match(main, /modalRestoreCollapsed === null[\s\S]*modalRestoreCollapsed = windowDock\.collapsed/);
  assert.match(
    main,
    /onTrusted\('ui:modal-state',[\s\S]*if \(windowDock\.collapsed[\s\S]*dockIntentPoint\([\s\S]*dockSideForIntent\([\s\S]*applyDockBounds\(\{ side, collapsed: false, anchor \}\)/
  );
  assert.match(main, /onTrusted\('ui:modal-state',[\s\S]*modalRestoreCollapsed === true[\s\S]*applyDockBounds\(\{ collapsed: true, anchor \}\)/);
});
