import { ChildProcess, spawn } from 'child_process';
import { mkdtempSync } from 'fs';
import { rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { assertNotAlreadyRunningArc, findBrowserExecutable } from './browserExecutable';
import { CdpConnection } from './CdpConnection';

const DEVTOOLS_WS_PATTERN = /DevTools listening on (ws:\/\/\S+)/;
const LAUNCH_TIMEOUT_MS = 20 * 1000;
export const PROFILE_DIR_PREFIX = 'kindle-signin-';

/** Pure parsing logic split out from waitForDevToolsUrl() below so it's
 * unit-testable without spawning a real browser process. Chrome/Edge/
 * Chromium print a line like `DevTools listening on ws://127.0.0.1:PORT/
 * devtools/browser/<uuid>` to stderr once remote debugging is ready. */
export function extractDevToolsUrl(stderrText: string): string | undefined {
  return DEVTOOLS_WS_PATTERN.exec(stderrText)?.[1];
}

export interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Unix timestamp in seconds, or a negative number for a session
   * cookie with no fixed expiry - matches Electron's
   * `CookiesSetDetails.expirationDate` field directly. */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface CdpPage {
  navigate: (url: string) => Promise<void>;
  onFrameNavigated: (listener: (url: string) => void) => void;
  getCookies: () => Promise<CdpCookie[]>;
}

/**
 * Launches and drives a real, separate Chrome/Edge/Chromium/Brave
 * process via the Chrome DevTools Protocol (see CdpConnection.ts) -
 * not a window or webview embedded in Obsidian's own Electron process.
 * This is a deliberate architectural choice, not the first one tried:
 * both an embedded `remote.BrowserWindow` and an embedded `<webview>`
 * were tried and abandoned first, because Amazon's sign-in flow
 * includes a cross-origin hop (read.amazon.<tld> to
 * www.amazon.<tld>/ap/signin) that gets silently redirected to the
 * system's default browser by something outside this plugin's control
 * - confirmed via live diagnostic logging showing `will-navigate`
 * firing with no matching `did-navigate` afterwards, and independently
 * corroborated by another Obsidian Kindle plugin (x5gtrn/kindle-bridge)
 * hitting and documenting the identical symptom. A genuinely separate
 * browser process has no relationship to Obsidian's own
 * window/webContents policies at all, so that escape cannot happen to
 * it by construction.
 *
 * Ported (MIT license, adapted/trimmed to only what sign-in needs)
 * from x5gtrn/kindle-bridge's CdpBrowser.ts.
 */
export class CdpBrowser {
  private readonly exitListeners = new Set<(code: number | null) => void>();

  private constructor(
    private readonly childProcess: ChildProcess,
    private readonly connection: CdpConnection
  ) {
    this.childProcess.on('exit', (code) => {
      this.exitListeners.forEach((listener) => listener(code));
    });
  }

  /**
   * Every launch gets a throwaway profile in the OS temp directory,
   * deleted once the browser exits. A persistent profile grows to
   * hundreds of MB (caches, components, extensions) and holds sign-in
   * data, while Amazon asks for credentials again anyway.
   */
  static launch = async (): Promise<CdpBrowser> => {
    const executablePath = findBrowserExecutable();
    assertNotAlreadyRunningArc(executablePath);
    const userDataDir = mkdtempSync(join(tmpdir(), PROFILE_DIR_PREFIX));
    const args = [
      `--user-data-dir=${userDataDir}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ];

    const childProcess = spawn(executablePath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    // 'close' (not 'exit') so helper processes holding the pipes are gone too.
    childProcess.once('close', () => {
      rm(userDataDir, { recursive: true, force: true, maxRetries: 3 }).catch((error) =>
        console.error('Kindle: failed to delete the temporary browser profile', error)
      );
    });
    try {
      const webSocketDebuggerUrl = await waitForDevToolsUrl(childProcess, executablePath);
      const connection = await CdpConnection.connect(webSocketDebuggerUrl);
      return new CdpBrowser(childProcess, connection);
    } catch (error) {
      // Chrome has already started by this point - if connecting to it
      // then fails, the process would otherwise leak silently.
      childProcess.kill();
      throw error;
    }
  };

  /** Fires if the browser process exits on its own (e.g. the user
   * closes the window) after a successful launch. */
  onExit(listener: (code: number | null) => void): void {
    this.exitListeners.add(listener);
  }

  async newPage(): Promise<CdpPage> {
    // Prefer the tab the browser opened itself (our `about:blank` launch
    // arg) over creating a new one: some browsers (e.g. Dia) don't show
    // CDP-created targets in their UI, leaving the user on a blank tab
    // while navigation happens invisibly.
    const { targetInfos } = await this.connection.send<{
      targetInfos: { targetId: string; type: string }[];
    }>('Target.getTargets');
    const existing = targetInfos.find((target) => target.type === 'page');
    const targetId =
      existing?.targetId ??
      (
        await this.connection.send<{ targetId: string }>('Target.createTarget', {
          url: 'about:blank',
        })
      ).targetId;
    const { sessionId } = await this.connection.send<{ sessionId: string }>(
      'Target.attachToTarget',
      { targetId, flatten: true }
    );

    await this.connection.send('Page.enable', {}, sessionId);
    await this.connection.send('Network.enable', {}, sessionId);

    const connection = this.connection;

    // The user may finish signing in on a different tab than the one we
    // navigated (some browsers, e.g. Dia, open it beside their own main
    // tab). Watch every page target so sign-in is detected wherever it
    // happens; frame events are already delivered unfiltered by session.
    connection.on('Target.attachedToTarget', (params) => {
      const { sessionId: attachedSession, targetInfo } = params as {
        sessionId: string;
        targetInfo?: { type?: string };
      };
      if (targetInfo?.type === 'page' && attachedSession !== sessionId) {
        void connection.send('Page.enable', {}, attachedSession).catch(() => undefined);
      }
    });
    await connection.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
    for (const target of targetInfos) {
      if (target.type === 'page' && target.targetId !== targetId) {
        const attached = await connection.send<{ sessionId: string }>(
          'Target.attachToTarget',
          {
            targetId: target.targetId,
            flatten: true,
          }
        );
        await connection.send('Page.enable', {}, attached.sessionId).catch(() => undefined);
      }
    }
    return {
      navigate: async (url: string) => {
        await connection.send('Page.navigate', { url }, sessionId);
      },
      // Only one page is ever open per CdpBrowser instance (a fresh
      // process is launched per sign-in), so events aren't filtered by
      // sessionId.
      onFrameNavigated: (listener: (url: string) => void) => {
        connection.on('Page.frameNavigated', (params) => {
          const frame = (params as { frame?: { url?: string; parentId?: string } }).frame;
          if (frame?.url && !frame.parentId) {
            listener(frame.url);
          }
        });
      },
      getCookies: async () => {
        // Browser-wide (Storage domain), not tied to one tab's session.
        const result = await connection.send<{ cookies: CdpCookie[] }>('Storage.getCookies');
        return result.cookies;
      },
    };
  }

  close(): void {
    this.connection.close();
    this.childProcess.kill();
  }
}

/** Caps how much of the child process's stdout/stderr is echoed back in
 * a failure message - just enough to diagnose why launch failed
 * without dumping unbounded output into a Notice. */
const DIAGNOSTIC_OUTPUT_LIMIT = 2000;

function waitForDevToolsUrl(
  childProcess: ChildProcess,
  executablePath: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    let stderrBuffer = '';
    let combinedBuffer = '';

    const cleanup = () => {
      clearTimeout(timeoutHandle);
      childProcess.stdout?.off('data', onStdoutData);
      childProcess.stderr?.off('data', onStderrData);
      childProcess.off('error', onError);
      childProcess.off('exit', onExit);
    };

    const describeFailure = (reason: string): Error => {
      const output = combinedBuffer.trim().slice(0, DIAGNOSTIC_OUTPUT_LIMIT);
      return new Error(
        `${reason} (launched "${executablePath}")` +
          (output.length > 0 ? ` - output: ${output}` : ' - no output was produced.')
      );
    };

    const timeoutHandle = setTimeout(() => {
      cleanup();
      reject(describeFailure('Timed out waiting for the browser to start.'));
    }, LAUNCH_TIMEOUT_MS);

    const onStdoutData = (chunk: Buffer) => {
      combinedBuffer += chunk.toString();
    };
    const onStderrData = (chunk: Buffer) => {
      const text = chunk.toString();
      stderrBuffer += text;
      combinedBuffer += text;
      const url = extractDevToolsUrl(stderrBuffer);
      if (url) {
        cleanup();
        resolve(url);
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(
        describeFailure(`Browser exited before becoming ready (code ${code ?? 'unknown'}).`)
      );
    };

    childProcess.stdout?.on('data', onStdoutData);
    childProcess.stderr?.on('data', onStderrData);
    childProcess.on('error', onError);
    childProcess.on('exit', onExit);
  });
}
