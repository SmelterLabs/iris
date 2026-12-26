import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';
import { installContextMenu, registerMenuArea } from './lib/contextMenu.svelte';
import { stepEndlessAnimations } from './lib/endlessMotion';
import { followKeyboardInset } from './lib/keyboardInset';
import { editableArea, selectionArea } from './lib/contextMenus/editable';
import { registerServiceWorker } from './lib/serviceWorker';

const target = document.getElementById('app');
if (!target) {
  throw new Error('Root #app mount element not found');
}

// Right-click shows the Iris menu of what was clicked, never the webview's own.
installContextMenu();
registerMenuArea(editableArea);
registerMenuArea(selectionArea);

followKeyboardInset();
registerServiceWorker();
stepEndlessAnimations();

mount(App, { target });
