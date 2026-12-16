import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createShutdownHandler } from "../src/shutdown";

describe("createShutdownHandler", () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const exit = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("runs steps in order and exits 0", async () => {
        const order: string[] = [];
        const shutdown = createShutdownHandler({
            timeoutMs: 1000,
            logger,
            exit,
            steps: [
                async () => order.push("worker"),
                async () => order.push("server"),
                async () => order.push("db"),
            ],
        });

        await shutdown.handle("SIGTERM");

        expect(order).toEqual(["worker", "server", "db"]);
        expect(exit).toHaveBeenCalledExactlyOnceWith(0);
        expect(shutdown.isShuttingDown()).toBe(true);
    });

    it("forces exit(1) when a step hangs past the timeout", async () => {
        const shutdown = createShutdownHandler({
            timeoutMs: 1000,
            logger,
            exit,
            steps: [() => new Promise(() => {})],
        });

        void shutdown.handle("SIGTERM");
        await vi.advanceTimersByTimeAsync(999);
        expect(exit).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(exit).toHaveBeenCalledExactlyOnceWith(1);
        expect(logger.error).toHaveBeenCalledWith({ timeoutMs: 1000 }, expect.stringContaining("timed out"));
    });

    it("forces exit(1) on a second signal", async () => {
        const shutdown = createShutdownHandler({
            timeoutMs: 10_000,
            logger,
            exit,
            steps: [() => new Promise(() => {})],
        });

        void shutdown.handle("SIGINT");
        await shutdown.handle("SIGINT");

        expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    });

    it("exits 1 when a step throws, without waiting for the timeout", async () => {
        const later = vi.fn();
        const shutdown = createShutdownHandler({
            timeoutMs: 1000,
            logger,
            exit,
            steps: [async () => { throw new Error("close failed"); }, later],
        });

        await shutdown.handle("SIGTERM");
        await vi.advanceTimersByTimeAsync(5000);

        expect(later).not.toHaveBeenCalled();
        expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    });
});
