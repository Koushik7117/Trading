import { connect, createServer, type Server } from "node:net";

// A loopback port is released by the OS even if the worker crashes.
export const WORKER_LOCK_PORT = 47_612;

export function acquireWorkerLock(port = WORKER_LOCK_PORT): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", (error: NodeJS.ErrnoException) => {
      reject(
        error.code === "EADDRINUSE"
          ? new Error("Another worker is already running on this computer.")
          : error,
      );
    });
    server.listen(port, "127.0.0.1", () => {
      server.unref();
      resolve(server);
    });
  });
}

export function isWorkerLockHeld(port = WORKER_LOCK_PORT): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" });
    const finish = (held: boolean): void => {
      socket.destroy();
      resolve(held);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(1_000, () => finish(false));
  });
}
