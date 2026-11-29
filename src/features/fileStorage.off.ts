'use strict';

/**
 * Release build of File Storage: page capture, the page index, and the budget
 * agent are not in this module. Webpack substitutes this file for
 * `fileStorage.ts` unless `PASSPORT_FILE_STORAGE=1`.
 */

import type { SettingsMenuItem, SettingsSectionId } from '../UIElements/settings/SettingsMenu';

export type FileStorageDisposition = 'ignore' | 'async' | 'swallow';

export function startFileStorage (_postToMesh: (msg: object) => void): void {}

export function tickFileStorage (): Promise<void> {
  return Promise.resolve();
}

export function handleFileStorageMessage (
  _message: Record<string, unknown>,
  _sendResponse: (response?: unknown) => void
): FileStorageDisposition {
  return 'ignore';
}

export function fileStorageMenuItems (): SettingsMenuItem[] {
  return [];
}

export function FileStorageSection (_props: { section: SettingsSectionId }): null {
  return null;
}
