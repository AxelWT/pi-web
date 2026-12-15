import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { io } from "socket.io-client";

const require = createRequire(import.meta.url);
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function ptyAvailable() {
  if (process.platform === "win32") return false;
  try {
    const pkgRoot = dirname(require.resolve("node-pty/package.json"));
    return (
      existsSync(join(pkgRoot, "prebuilds", `${process.platform}-${process.arch}`)) ||
      existsSync(join(pkgRoot, "build", "Release"))
    );
  } catch {
    return false;
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startPtyServer(env = {}) {
  const port = await freePort();
  const token = "test-token";
  const child = spawn(process.execPath, [join(repoRoot, "bin", "pty-server.js")], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PTY_PORT: String(port),
      PTY_HOST: "127.0.0.1",
      PTY_CWD: repoRoot,
      PTY_SHELL: "/bin/sh",
      PTY_AUTH_TOKEN: token,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`pty-server did not start: ${stderr}`)), 5000);
    child.stderr.on("data", (d) => { stderr += d; });
    child.stdout.on("data", (d) => {
      if (String(d).includes("pty-server started")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`pty-server exited early (${code}): ${stderr}`));
    });
  });
  return {
    port,
    token,
    stop() {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    },
  };
}

function connectClient(port, token) {
  return new Promise((resolve, reject) => {
    const socket = io(`http://127.0.0.1:${port}`, {
      path: "/socket.io",
      transports: ["websocket"],
      reconnection: false,
      auth: { token },
    });
    const chunks = [];
    socket.on("data", (d) => chunks.push(String(d)));
    socket.text = () => chunks.join("");
    const timer = setTimeout(() => reject(new Error("connect timeout")), 5000);
    socket.on("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.on("connect_error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function waitForText(socket, pattern, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = socket.text().match(pattern);
    if (match) return match;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${pattern}; tail: ${JSON.stringify(socket.text().slice(-300))}`);
}

async function shellPid(socket) {
  socket.emit("input", "echo PID=$$\r");
  const match = await waitForText(socket, /PID=(\d+)/);
  return match[1];
}

const skip = !ptyAvailable() || process.platform === "win32";

test("handshake keeps a socket.io default heartbeat tolerance", { skip }, async () => {
  const server = await startPtyServer();
  try {
    const res = await fetch(`http://127.0.0.1:${server.port}/socket.io/?EIO=4&transport=polling`);
    const body = await res.text();
    const handshake = JSON.parse(body.slice(body.indexOf("{")));
    assert.equal(handshake.pingInterval, 25000);
    assert.equal(handshake.pingTimeout, 20000);
  } finally {
    server.stop();
  }
});

test("reattaches to the same shell and replays output missed while disconnected", { skip }, async () => {
  const server = await startPtyServer({ PTY_SESSION_GRACE_MS: "5000" });
  try {
    const first = await connectClient(server.port, server.token);
    const pidBefore = await shellPid(first);

    // Produce output after the socket is gone, so it has to come from the
    // replay buffer on reattach.
    first.emit("input", "(sleep 0.8; echo LATE-MARKER) &\r");
    await new Promise((r) => setTimeout(r, 150));
    first.close();
    await new Promise((r) => setTimeout(r, 1200));

    const second = await connectClient(server.port, server.token);
    const pidAfter = await shellPid(second);
    assert.equal(pidAfter, pidBefore, "reattached to the same shell process");
    assert.match(second.text(), /LATE-MARKER/, "output produced while disconnected is replayed");
    second.close();
  } finally {
    server.stop();
  }
});

test("starts a fresh shell once the grace window expires", { skip }, async () => {
  const server = await startPtyServer({ PTY_SESSION_GRACE_MS: "400" });
  try {
    const first = await connectClient(server.port, server.token);
    const pidBefore = await shellPid(first);
    first.close();
    await new Promise((r) => setTimeout(r, 1000));

    const second = await connectClient(server.port, server.token);
    const pidAfter = await shellPid(second);
    assert.notEqual(pidAfter, pidBefore, "expired session is replaced by a new shell");
    second.close();
  } finally {
    server.stop();
  }
});
