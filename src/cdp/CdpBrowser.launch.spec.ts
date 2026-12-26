import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import { existsSync } from 'fs';

import { CdpBrowser, PROFILE_DIR_PREFIX } from './CdpBrowser';

jest.mock('child_process', () => ({ spawn: jest.fn() }));
jest.mock('./browserExecutable', () => ({
  findBrowserExecutable: () => '/fake/browser',
  assertNotAlreadyRunningArc: (): void => undefined,
}));

describe('CdpBrowser.launch', () => {
  it('uses a temporary profile and deletes it once the browser closes', async () => {
    let profileDir = '';
    (spawn as jest.Mock).mockImplementation((_path: string, args: string[]) => {
      profileDir = args[0].replace('--user-data-dir=', '');
      expect(existsSync(profileDir)).toBe(true);
      const child = Object.assign(new EventEmitter(), { kill: jest.fn() });
      setImmediate(() => {
        child.emit('exit', 1);
        child.emit('close', 1);
      });
      return child;
    });

    await expect(CdpBrowser.launch()).rejects.toThrow('Browser exited before becoming ready');

    expect(profileDir).toContain(PROFILE_DIR_PREFIX);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(existsSync(profileDir)).toBe(false);
  });
});
