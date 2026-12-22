import type { SemanticRole } from './types';

export function mapAtspiRole(rawRole: string): SemanticRole {
  switch (rawRole.trim().toLowerCase()) {
    case 'push button':
    case 'button':
      return 'button';
    case 'toggle button':
    case 'check box':
      return 'checkbox';
    case 'entry':
    case 'password text':
    case 'text':
      return 'textField';
    case 'link':
      return 'link';
    case 'menu item':
    case 'check menu item':
    case 'radio menu item':
      return 'menuItem';
    case 'page tab':
      return 'tab';
    case 'radio button':
      return 'radio';
    case 'list item':
    case 'tree item':
    case 'table cell':
      return 'listItem';
    case 'combo box':
      return 'comboBox';
    case 'scroll bar':
      return 'scrollBar';
    case 'label':
    case 'paragraph':
    case 'heading':
    case 'caption':
    case 'static':
    case 'section':
      return 'text';
    case 'frame':
    case 'dialog':
    case 'window':
    case 'alert':
      return 'window';
    default:
      return 'other';
  }
}
