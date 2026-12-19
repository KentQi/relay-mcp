import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import net from 'node:net';
import {
  currentWindowsPrincipal,
  isNativeWindows,
  windowsPowerShellEnv,
  windowsPowerShellPath,
} from './windows-security.mjs';

const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\';
const BRIDGE_START_TIMEOUT_MS = 20_000;
const BRIDGE_STDERR_LIMIT = 16 * 1024;

const activeProxies = new Set();
let exitHookInstalled = false;
const installExitHook = () => {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const proxy of activeProxies) {
      try { proxy.kill(); } catch { /* ignore */ }
    }
    activeProxies.clear();
  });
};

// Node/libuv creates each named-pipe listening instance with the Windows
// default pipe security descriptor, which is not restricted to the current
// principal. The bridge below owns the named pipe with an explicit protected
// DACL for the current user SID and forwards authenticated connections to a
// loopback TCP listener that only accepts a per-server random bridge token.
//
// The pipe handle is opened with PipeOptions.Asynchronous and both directions
// use overlapped ReadAsync/WriteAsync. A blocking synchronous read holds the
// pipe file object lock and stalls every write on the same handle, so the
// server-to-client direction would never be delivered while a read is pending.
const PIPE_BRIDGE_SOURCE = [
  'using System;',
  'using System.IO;',
  'using System.IO.Pipes;',
  'using System.Net.Sockets;',
  'using System.Security.AccessControl;',
  'using System.Security.Principal;',
  'using System.Text;',
  'using System.Threading;',
  'using System.Threading.Tasks;',
  'public static class RelayWinPipeBridge {',
  '  private const int LINGER_MS = 2000;',
  '  private static NamedPipeServerStream CreatePipe(string pipeName, PipeSecurity security) {',
  '    return new NamedPipeServerStream(pipeName, PipeDirection.InOut, NamedPipeServerStream.MaxAllowedServerInstances, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 65536, 65536, security);',
  '  }',
  '  public static void Run() {',
  '    string pipeName = Environment.GetEnvironmentVariable("RELAY_COLLAB_PIPE_NAME");',
  '    string sid = Environment.GetEnvironmentVariable("RELAY_COLLAB_PIPE_SID");',
  '    string token = Environment.GetEnvironmentVariable("RELAY_COLLAB_PIPE_TOKEN");',
  '    int port = Int32.Parse(Environment.GetEnvironmentVariable("RELAY_COLLAB_PIPE_PORT"));',
  '    SecurityIdentifier owner = new SecurityIdentifier(sid);',
  '    PipeSecurity security = new PipeSecurity();',
  '    security.SetAccessRuleProtection(true, false);',
  '    security.AddAccessRule(new PipeAccessRule(owner, PipeAccessRights.FullControl, AccessControlType.Allow));',
  '    bool first = true;',
  '    int consecutiveFailures = 0;',
  '    NamedPipeServerStream pipe = null;',
  '    while (true) {',
  '      try {',
  '        if (pipe == null) pipe = CreatePipe(pipeName, security);',
  '        if (first) { Console.Out.WriteLine("READY"); Console.Out.Flush(); first = false; }',
  '        pipe.WaitForConnection();',
  '      } catch (Exception ex) {',
  '        // A client may connect and disconnect before ConnectNamedPipe runs;',
  '        // that instance is discarded and the loop keeps serving new clients.',
  '        Console.Error.WriteLine("BRIDGE_LOOP_ERROR " + ex.GetType().Name + " " + ex.Message);',
  '        try { if (pipe != null) pipe.Dispose(); } catch (Exception) { }',
  '        pipe = null;',
  '        consecutiveFailures += 1;',
  '        if (consecutiveFailures > 100) throw;',
  '        Thread.Sleep(20);',
  '        continue;',
  '      }',
  '      consecutiveFailures = 0;',
  '      NamedPipeServerStream connected = pipe;',
  '      pipe = null;',
  '      // Arm the next listening instance before the worker can answer, so a',
  '      // one-shot client that reconnects after a response never observes a',
  '      // gap with zero listening pipe instances (which surfaces as ENOENT).',
  '      try {',
  '        pipe = CreatePipe(pipeName, security);',
  '      } catch (Exception ex) {',
  '        Console.Error.WriteLine("BRIDGE_LOOP_ERROR " + ex.GetType().Name + " " + ex.Message);',
  '      }',
  '      Thread worker = new Thread(delegate() { Bridge(connected, port, token); });',
  '      worker.IsBackground = true;',
  '      worker.Start();',
  '    }',
  '  }',
  '  private static void Bridge(NamedPipeServerStream pipe, int port, string token) {',
  '    TcpClient tcp = null;',
  '    try {',
  '      tcp = new TcpClient();',
  '      tcp.Connect("127.0.0.1", port);',
  '      NetworkStream net = tcp.GetStream();',
  '      byte[] tokenBytes = Encoding.ASCII.GetBytes(token + "\\n");',
  '      net.Write(tokenBytes, 0, tokenBytes.Length);',
  '      net.Flush();',
  '      int ok1 = net.ReadByte();',
  '      int ok2 = net.ReadByte();',
  '      int ok3 = net.ReadByte();',
  '      if (ok1 != 79 || ok2 != 75 || ok3 != 10) return;',
  '      Task toCoordinator = Pump(pipe, net);',
  '      Task toClient = Pump(net, pipe);',
  '      Task finished = Task.WaitAny(toCoordinator, toClient) == 0 ? toCoordinator : toClient;',
  '      if (finished == toCoordinator) {',
  '        // The named-pipe client closed: tell the coordinator and let any',
  '        // in-flight coordinator bytes drain before the handles are disposed.',
  '        try { tcp.Client.Shutdown(SocketShutdown.Send); } catch (Exception) { }',
  '        try { toClient.Wait(LINGER_MS); } catch (Exception) { }',
  '      } else {',
  '        // The coordinator finished its response: keep the pipe open briefly',
  '        // so the client can read the buffered bytes and close its side.',
  '        try { toCoordinator.Wait(LINGER_MS); } catch (Exception) { }',
  '      }',
  '    } catch (Exception) {',
  '      // Bridge failures surface to the client as a closed pipe.',
  '    } finally {',
  '      try { pipe.Dispose(); } catch (Exception) { }',
  '      try { if (tcp != null) tcp.Close(); } catch (Exception) { }',
  '    }',
  '  }',
  '  private static Task Pump(Stream from, Stream to) {',
  '    return Task.Run(async () => {',
  '      byte[] buffer = new byte[8192];',
  '      try {',
  '        int read;',
  '        while ((read = await from.ReadAsync(buffer, 0, buffer.Length)) > 0) {',
  '          await to.WriteAsync(buffer, 0, read);',
  '        }',
  '      } catch (Exception) {',
  '        // A disposed or broken endpoint ends this direction.',
  '      }',
  '    });',
  '  }',
  '}',
].join('\n');

const PIPE_BRIDGE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$source = @"',
  ...PIPE_BRIDGE_SOURCE.split('\n'),
  '"@',
  'Add-Type -TypeDefinition $source -ReferencedAssemblies @("System.dll", "System.Core.dll")',
  '[RelayWinPipeBridge]::Run()',
].join('\n');

const bridgeTokenMatches = (expected, actual) => {
  const expectedBytes = Buffer.from(expected, 'utf8');
  const actualBytes = Buffer.from(actual, 'utf8');
  return expectedBytes.length === actualBytes.length
    && timingSafeEqual(expectedBytes, actualBytes);
};

export const createWindowsNamedPipeServer = async ({
  pipeAddress,
  onConnection,
}) => {
  if (!isNativeWindows()) {
    throw new Error('Windows named pipe bridge requires native Windows');
  }
  if (
    typeof pipeAddress !== 'string'
    || !pipeAddress.startsWith(WINDOWS_PIPE_PREFIX)
    || !/^[A-Za-z0-9._-]+$/.test(pipeAddress.slice(WINDOWS_PIPE_PREFIX.length))
  ) {
    throw new Error('Windows named pipe address is invalid');
  }
  if (typeof onConnection !== 'function') {
    throw new TypeError('Windows named pipe bridge requires a connection handler');
  }
  const pipeName = pipeAddress.slice(WINDOWS_PIPE_PREFIX.length);
  const debug = process.env.RELAY_COLLAB_PIPE_DEBUG === '1';
  const principal = await currentWindowsPrincipal();
  const bridgeToken = randomBytes(32).toString('hex');
  const trackedSockets = new Set();
  let proxyChild = null;
  let closeCalled = false;
  let restartTimer = null;
  const stopProxy = () => {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (!proxyChild) return;
    const child = proxyChild;
    proxyChild = null;
    activeProxies.delete(child);
    try { child.kill(); } catch { /* ignore */ }
  };
  const server = net.createServer((socket) => {
    trackedSockets.add(socket);
    socket.on('close', () => trackedSockets.delete(socket));
    let buffer = '';
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 256) {
        socket.destroy();
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      socket.removeListener('data', onData);
      const line = buffer.slice(0, newline);
      if (!bridgeTokenMatches(bridgeToken, line)) {
        if (debug) process.stderr.write('[relay-pipe-proxy] bridge token mismatch\n');
        socket.destroy();
        return;
      }
      socket.write('OK\n');
      onConnection(socket);
    };
    socket.on('data', onData);
    socket.on('error', () => { /* bridge disconnects are handled by the caller */ });
  });
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ host: '127.0.0.1', port: 0 });
  }).catch((error) => {
    throw error;
  });
  const port = server.address()?.port;
  if (!Number.isInteger(port) || port <= 0) {
    await new Promise((resolve) => server.close(() => resolve())).catch(() => {});
    throw new Error('Windows named pipe bridge failed to reserve a loopback port');
  }
  const encoded = Buffer.from(PIPE_BRIDGE_SCRIPT, 'utf16le').toString('base64');
  const launchBridgeChild = () => {
    let stdout = '';
    let stderr = '';
    const child = spawn(
      windowsPowerShellPath(),
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        encoded,
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: windowsPowerShellEnv({
          RELAY_COLLAB_PIPE_NAME: pipeName,
          RELAY_COLLAB_PIPE_SID: principal.sid,
          RELAY_COLLAB_PIPE_PORT: String(port),
          RELAY_COLLAB_PIPE_TOKEN: bridgeToken,
        }),
      },
    );
    proxyChild = child;
    installExitHook();
    activeProxies.add(child);
    child.unref();
    child.stdout.unref?.();
    child.stderr.unref?.();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-BRIDGE_STDERR_LIMIT);
      if (debug || chunk.includes('BRIDGE_LOOP_ERROR')) {
        process.stderr.write(`[relay-pipe-bridge] ${chunk}`);
      }
    });
    child.on('error', () => {});
    child.stdout.on('error', () => {});
    child.stderr.on('error', () => {});
    child.stdin?.on?.('error', () => {});
    const ready = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('Windows named pipe bridge did not become ready'));
      }, BRIDGE_START_TIMEOUT_MS);
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off('exit', onExit);
        child.off('error', onError);
        child.off('error', onIgnoredError);
        child.stdout.off('data', onData);
        if (error) reject(error);
        else resolve();
      };
      const onIgnoredError = () => {};
      const onExit = (code, signal) => finish(new Error(
        `Windows named pipe bridge exited before ready (${code ?? signal}): ${stderr.trim()}`,
      ));
      const onError = (error) => finish(error);
      const onData = () => {
        if (/(^|\r?\n)READY\r?\n/.test(stdout)) finish(null);
      };
      child.once('exit', onExit);
      child.once('error', onError);
      child.on('error', onIgnoredError);
      child.stdout.on('data', onData);
      onData();
    });
    const exited = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal, stderr }));
    });
    return { child, ready, exited };
  };
  const scheduleRestart = (delayMs) => {
    if (closeCalled) return;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (closeCalled) return;
      const next = launchBridgeChild();
      next.ready.then(() => {
        superviseBridge(next);
      }, (error) => {
        if (closeCalled) return;
        if (proxyChild === next.child) {
          proxyChild = null;
          activeProxies.delete(next.child);
          try { next.child.kill(); } catch { /* ignore */ }
        }
        process.stderr.write(`[relay-pipe-proxy] bridge restart failed: ${error?.message || error}\n`);
        scheduleRestart(500);
      });
    }, delayMs);
    restartTimer.unref?.();
  };
  const superviseBridge = (current) => {
    void current.exited.then(({ code, signal, stderr }) => {
      if (closeCalled || proxyChild !== current.child) return;
      proxyChild = null;
      activeProxies.delete(current.child);
      process.stderr.write(
        `[relay-pipe-proxy] bridge exited unexpectedly (${code ?? signal}), restarting: ${stderr.trim()}\n`,
      );
      scheduleRestart(250);
    });
  };
  const cleanup = async () => {
    stopProxy();
    for (const socket of trackedSockets) socket.destroy();
    await new Promise((resolve) => server.close(() => resolve())).catch(() => {});
  };
  const initial = launchBridgeChild();
  try {
    await initial.ready;
  } catch (error) {
    await cleanup();
    throw error;
  }
  superviseBridge(initial);
  // Wrap close so the bridge process stays alive for in-flight connections and
  // is terminated as soon as the socket server finishes closing.
  const originalClose = server.close.bind(server);
  server.close = (callback) => {
    if (closeCalled) {
      if (callback) queueMicrotask(() => callback());
      return server;
    }
    closeCalled = true;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    const closing = originalClose((error) => {
      stopProxy();
      if (callback) callback(error);
    });
    for (const socket of trackedSockets) socket.destroy();
    return closing;
  };
  return server;
};
