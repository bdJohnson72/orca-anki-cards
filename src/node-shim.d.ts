// The worker runs in Node (trusted-worker); the Orca typings carry no @types/node, so this declares
// only what anki.ts and the fake AnkiConnect call.
declare module 'node:http' {
  export class Agent {
    constructor(options?: { keepAlive?: boolean; maxSockets?: number })
    destroy(): void
  }
  type Res = {
    setEncoding(enc: string): void
    on(event: 'data', cb: (chunk: string) => void): void
    on(event: 'end', cb: () => void): void
    on(event: 'error', cb: (e: Error) => void): void
  }
  type Req = {
    setTimeout(ms: number, cb: () => void): void
    destroy(error?: Error): void
    on(event: 'error', cb: (e: Error) => void): void
    on(event: 'data', cb: (chunk: unknown) => void): void
    on(event: 'end', cb: () => void): void
    end(body?: string): void
  }
  export function request(
    url: string,
    options: { method: string; headers: Record<string, string>; agent?: false | Agent },
    cb: (res: Res) => void
  ): Req
  export function createServer(handler: (req: Req, res: { writeHead(code: number, headers: Record<string, string>): void; end(body: string): void }) => void): {
    listen(port: number, host: string, cb: () => void): void
    close(cb: () => void): void
    address(): { port: number }
  }
}
declare module 'node:net' {
  type Socket = {
    setEncoding(enc: string): void
    on(event: 'data', cb: (chunk: string) => void): void
    on(event: 'error', cb: (e: Error) => void): void
    write(data: string): void
    end(data?: string): void
    destroy(): void
  }
  export function createServer(handler: (socket: Socket) => void): {
    listen(port: number, host: string, cb: () => void): void
    close(cb: () => void): void
    address(): { port: number }
  }
}
declare const Buffer: { byteLength(s: string): number }
declare namespace NodeJS {
  interface ErrnoException extends Error {
    code?: string
  }
}

declare module 'node:fs' {
  export function readdirSync(path: string): string[]
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function statSync(path: string): { isDirectory(): boolean }
}
declare module 'node:path' {
  export function join(...parts: string[]): string
  export function relative(from: string, to: string): string
}
declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string
}
