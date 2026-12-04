import { dueSince } from '../catchup/dueSince';
import { nextInstant } from '../core/search';
import type { CronSchedule, Options } from '../core/types';

type TimerHandle = unknown;

export interface ScheduleOptions extends Options {
    now?: () => number;
    setTimer?: (callback: () => void, delayMs: number) => TimerHandle;
    clearTimer?: (handle: TimerHandle) => void;
    lastRunAt?: number;
    catchUp?: boolean;
    maxCatchUp?: number;
    preventOverlap?: boolean;
    onError?: (error: unknown, firedAt: number) => void;
    onSkip?: (firedAt: number) => void;
    onExhausted?: () => void;
}

export interface CronRunner {
    nextAt(): number | null;
    stop(): void;
}

const MAX_DELAY = 2_147_483_647;

export function scheduleCron(
    schedule: CronSchedule,
    handler: (firedAt: number) => void | PromiseLike<void>,
    options: ScheduleOptions = {}
): CronRunner {
    const now = options.now ?? Date.now;
    const setTimer = options.setTimer ?? ((callback, delay) => setTimeout(callback, delay));
    const clearTimer =
        options.clearTimer ?? ((handle: TimerHandle) => clearTimeout(handle as never));

    let handle: TimerHandle | undefined;
    let target: number | null = null;
    let lastRunAt = options.lastRunAt ?? now();
    let stopped = false;
    let running = 0;
    let exhausted = false;

    const report = (error: unknown, firedAt: number): void => {
        if (options.onError !== undefined) options.onError(error, firedAt);
        else
            setTimer(() => {
                throw error;
            }, 0);
    };

    const finish = (): void => {
        const onExhausted = options.onExhausted;
        if (!exhausted || running > 0 || onExhausted === undefined) return;

        exhausted = false;
        queueMicrotask(() => {
            if (stopped) return;
            try {
                onExhausted();
            } catch (error) {
                report(error, lastRunAt);
            }
        });
    };

    const settle = (): void => {
        running -= 1;
        finish();
    };

    const invoke = (firedAt: number): void => {
        if (options.preventOverlap === true && running > 0) {
            if (options.onSkip !== undefined) options.onSkip(firedAt);
            return;
        }

        try {
            const result = handler(firedAt) as unknown;
            if (typeof (result as PromiseLike<void> | undefined)?.then === 'function') {
                running += 1;
                Promise.resolve(result).then(settle, error => {
                    settle();
                    report(error, firedAt);
                });
            }
        } catch (error) {
            report(error, firedAt);
        }
    };

    const arm = (): void => {
        if (stopped) return;
        target = nextInstant(schedule, lastRunAt, options);
        if (target === null) {
            exhausted = true;
            finish();
            return;
        }
        handle = setTimer(fire, Math.max(0, Math.min(target - now(), MAX_DELAY)));
    };

    function fire(): void {
        if (stopped) return;
        const current = now();

        if (target !== null && current < target) {
            handle = setTimer(fire, Math.min(target - current, MAX_DELAY));
            return;
        }

        if (options.catchUp === true) {
            const result = dueSince(schedule, { lastRunAt }, current, options);
            for (const firedAt of result.due) {
                if (stopped) break;
                invoke(firedAt);
            }
            lastRunAt = result.state.lastRunAt;
        } else if (target !== null) {
            invoke(target);
            lastRunAt = Math.max(target, current);
        }

        arm();
    }

    arm();

    return {
        nextAt: () => target,
        stop: () => {
            stopped = true;
            target = null;
            if (handle !== undefined) clearTimer(handle);
        },
    };
}
