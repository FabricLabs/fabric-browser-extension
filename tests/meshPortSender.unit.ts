'use strict';

import assert from 'assert';
import { isOffscreenMeshSender } from '../src/utils/meshPortSender';

const ID = 'abcdefghijklmnopabcdefghijklmnop';
const OFFSCREEN = `chrome-extension://${ID}/background/offscreen.html`;

describe('isOffscreenMeshSender', function () {
  it('accepts the offscreen document of this extension', function () {
    assert.strictEqual(isOffscreenMeshSender({ id: ID, url: OFFSCREEN }, ID, OFFSCREEN), true);
    assert.strictEqual(isOffscreenMeshSender({ id: ID, url: `${OFFSCREEN}?x=1#y` }, ID, OFFSCREEN), true);
  });

  it('refuses content scripts, tabs, other pages, and other extensions', function () {
    assert.strictEqual(isOffscreenMeshSender({ id: ID, url: 'https://evil.example/', tab: { id: 1 } }, ID, OFFSCREEN), false);
    assert.strictEqual(isOffscreenMeshSender({ id: ID, url: OFFSCREEN, tab: { id: 1 } }, ID, OFFSCREEN), false);
    assert.strictEqual(isOffscreenMeshSender({ id: ID, url: `chrome-extension://${ID}/popup.html` }, ID, OFFSCREEN), false);
    assert.strictEqual(isOffscreenMeshSender({ id: 'other', url: OFFSCREEN }, ID, OFFSCREEN), false);
    assert.strictEqual(isOffscreenMeshSender({ id: ID }, ID, OFFSCREEN), false);
    assert.strictEqual(isOffscreenMeshSender(null, ID, OFFSCREEN), false);
    assert.strictEqual(isOffscreenMeshSender({ id: ID, url: 'not a url' }, ID, OFFSCREEN), false);
  });
});
