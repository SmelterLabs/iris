import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';
import { installContextMenu, registerMenuArea } from './lib/contextMenu.svelte';
import { editableArea, selectionArea } from './lib/contextMenus/editable';

const target = document.getElementById('app');
if (!target) {
  throw new Error('Root #app mount element not found');
}

// Right-click shows the Iris menu of what was clicked, never the webview's own.
installContextMenu();
registerMenuArea(editableArea);
registerMenuArea(selectionArea);

mount(App, { target });
