interface ShutdownLogger {
    info(msg: string): void;
    warn(msg: string): void;
    error(obj: object, msg: string): void;
}

interface ShutdownOptions {
    // Run in order; each one starts after the previous settles.
    steps: Array<() => unknown>;
    timeoutMs: number;
    logger: ShutdownLogger;
    exit?: (code: number) => void;
}

// Graceful shutdown with a deadline. A second signal, or a step that outlives
// timeoutMs, forces exit(1). Anything the worker had claimed is then recovered by
// lease expiry, since the process is gone and cannot keep processing it.
export function createShutdownHandler({
    steps,
    timeoutMs,
    logger,
    exit = (code) => process.exit(code),
}: ShutdownOptions) {
    let shuttingDown = false;

    async function handle(signal: string): Promise<void> {
        if (shuttingDown) {
            logger.warn(`Received ${signal} during shutdown; forcing exit`);
            exit(1);
            return;
        }

        shuttingDown = true;
        logger.info(`Received ${signal}. Initiating graceful shutdown...`);

        const forceExit = setTimeout(() => {
            logger.error({ timeoutMs }, "Graceful shutdown timed out; forcing exit");
            exit(1);
        }, timeoutMs);
        forceExit.unref();

        try {
            for (const step of steps) {
                await step();
            }
            clearTimeout(forceExit);
            logger.info("Server and database connections closed cleanly.");
            exit(0);
        } catch (err) {
            clearTimeout(forceExit);
            logger.error({ err }, "Error during graceful shutdown");
            exit(1);
        }
    }

    return { handle, isShuttingDown: () => shuttingDown };
}
