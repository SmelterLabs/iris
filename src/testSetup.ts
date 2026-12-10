/**
 * Runs before every test file. jsdom lacks a few browser calls that mounted components
 * go through; they are filled in here so each test file does not have to.
 */
if (typeof Element !== 'undefined') {
  // A list item that changes place under Svelte's `animate:` directive asks for its
  // running animations, and a moved sidebar row is scrolled back into view.
  Element.prototype.getAnimations ??= () => [];
  Element.prototype.scrollIntoView ??= () => {};
}
