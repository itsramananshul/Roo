export const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'textarea',
  'checkbox',
  'radio',
  'combobox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'switch',
  'slider',
  'spinbutton',
  'option',
  'treeitem',
  'listbox',
  'DisclosureTriangle',
  'ColorWell',
])

export const SKIP_ROLES: ReadonlySet<string> = new Set([
  'none',
  'presentation',
  'LineBreak',
  'InlineTextBox',
  'StaticText',
  'text',
])

export const ROOT_ROLES: ReadonlySet<string> = new Set([
  'RootWebArea',
  'WebArea',
])

export const VALUE_ROLES: ReadonlySet<string> = new Set([
  'textbox',
  'searchbox',
  'textarea',
  'combobox',
  'spinbutton',
  'slider',
])

export const IFRAME_ROLES: ReadonlySet<string> = new Set([
  'Iframe',
  'iframe',
  // <iframe role="presentation"> or role="none"
  'IframePresentational',
])

/**
 * Roles a frame can have in place of an iframe role: the page's own, as in
 * <iframe role="dialog">, or that of <object> and <embed>. The accessibility
 * tree shows such a frame as an element with nothing in it.
 */
export const POSSIBLE_FRAME_ROLES: ReadonlySet<string> = new Set([
  'PluginObject',
  'EmbeddedObject',
  'alertdialog',
  'application',
  'article',
  'banner',
  'complementary',
  'contentinfo',
  'dialog',
  'document',
  'figure',
  'form',
  'group',
  'main',
  'navigation',
  'region',
  'search',
  'tabpanel',
])
