import { describe, expect, it } from 'vitest';
import { parseCron } from '../cron/parse';
import { at, isoAll } from '../testUtils';
import { scheduleCron, type CronRunner } from './index';

function harness(start: number) {
    let now = start;
    const timers = new Map<number, { fireAt: number; callback: () => void }>();
    let nextId = 1;

    return {
        options: {
            now: () => now,
            setTimer: (callback: () => void, delay: number) => {
                const id = nextId++;
                timers.set(id, { fireAt: now + delay, callback });
                return id;
            },
            clearTimer: (handle: unknown) => {
                timers.delete(handle as number);
            },
        },
        advanceTo(target: number) {
            for (let guard = 0; guard < 10_000; guard += 1) {
                let earliest: { id: number; fireAt: number; callback: () => void } | undefined;
                for (const [id, timer] of timers) {
                    if (earliest === undefined || timer.fireAt < earliest.fireAt) {
                        earliest = { id, ...timer };
                    }
                }
                if (earliest === undefined || earliest.fireAt > target) break;
                timers.delete(earliest.id);
                now = Math.max(now, earliest.fireAt);
                earliest.callback();
            }
            now = target;
        },
        freezeTo(target: number) {
            now = target;
        },
        pending: () => timers.size,
    };
}

const START = at('2026-01-01T00:00:00Z');

describe('scheduleCron', () => {
    it('fires on schedule, with the instant it was scheduled for', () => {
        const clock = harness(START);
        const fired: number[] = [];
        const runner = scheduleCron(parseCron('0 * * * *'), instant => void fired.push(instant), {
            ...clock.options,
        });

        clock.advanceTo(at('2026-01-01T03:30:00Z'));
        expect(isoAll(fired)).toEqual([
            '2026-01-01T01:00:00.000Z',
            '2026-01-01T02:00:00.000Z',
            '2026-01-01T03:00:00.000Z',
        ]);
        runner.stop();
    });

    it('stops firing once stopped', () => {
        const clock = harness(START);
        const fired: number[] = [];
        const runner = scheduleCron(parseCron('0 * * * *'), instant => void fired.push(instant), {
            ...clock.options,
        });

        clock.advanceTo(at('2026-01-01T01:30:00Z'));
        runner.stop();
        clock.advanceTo(at('2026-01-01T06:00:00Z'));
        expect(fired).toHaveLength(1);
        expect(runner.nextAt()).toBeNull();
        expect(clock.pending()).toBe(0);
    });

    it('re-arms rather than firing early when a wait is longer than a timer can hold', () => {
        const clock = harness(START);
        const fired: number[] = [];
        const runner = scheduleCron(parseCron('0 0 26 1 *'), instant => void fired.push(instant), {
            ...clock.options,
        });

        clock.advanceTo(at('2026-01-25T00:00:00Z'));
        expect(fired).toEqual([]);
        clock.advanceTo(at('2026-01-26T00:30:00Z'));
        expect(isoAll(fired)).toEqual(['2026-01-26T00:00:00.000Z']);
        runner.stop();
    });

    it('drops what it slept through, and replays it only when catch-up is on', () => {
        const asleep = harness(START);
        const missed: number[] = [];
        const runner = scheduleCron(parseCron('0 * * * *'), instant => void missed.push(instant), {
            ...asleep.options,
        });
        asleep.freezeTo(at('2026-01-01T05:30:00Z'));
        asleep.advanceTo(at('2026-01-01T05:30:00Z'));
        expect(isoAll(missed)).toEqual(['2026-01-01T01:00:00.000Z']);
        expect(runner.nextAt()).toBe(at('2026-01-01T06:00:00Z'));
        runner.stop();

        const catchingUp = harness(START);
        const caught: number[] = [];
        const catchUpRunner = scheduleCron(
            parseCron('0 * * * *'),
            instant => void caught.push(instant),
            { ...catchingUp.options, catchUp: true }
        );
        catchingUp.freezeTo(at('2026-01-01T05:30:00Z'));
        catchingUp.advanceTo(at('2026-01-01T05:30:00Z'));
        expect(isoAll(caught)).toEqual([
            '2026-01-01T01:00:00.000Z',
            '2026-01-01T02:00:00.000Z',
            '2026-01-01T03:00:00.000Z',
            '2026-01-01T04:00:00.000Z',
            '2026-01-01T05:00:00.000Z',
        ]);
        catchUpRunner.stop();
    });

    it('stops a catch-up batch the moment the handler stops the runner', () => {
        const clock = harness(START);
        const fired: number[] = [];
        const runner: CronRunner = scheduleCron(
            parseCron('0 * * * *'),
            instant => {
                fired.push(instant);
                runner.stop();
            },
            { ...clock.options, catchUp: true }
        );

        clock.freezeTo(at('2026-01-01T05:30:00Z'));
        clock.advanceTo(at('2026-01-01T05:30:00Z'));
        expect(isoAll(fired)).toEqual(['2026-01-01T01:00:00.000Z']);
        expect(clock.pending()).toBe(0);
    });

    it('reports a throwing handler instead of losing it', () => {
        const clock = harness(START);
        const errors: unknown[] = [];
        const runner = scheduleCron(
            parseCron('0 * * * *'),
            () => {
                throw new Error('boom');
            },
            { ...clock.options, onError: error => void errors.push(error) }
        );

        clock.advanceTo(at('2026-01-01T02:30:00Z'));
        expect(errors).toHaveLength(2);
        expect((errors[0] as Error).message).toBe('boom');
        runner.stop();
    });

    it('reports a rejecting handler too, and keeps going', async () => {
        const clock = harness(START);
        const errors: unknown[] = [];
        const runner = scheduleCron(
            parseCron('0 * * * *'),
            () => Promise.reject(new Error('nope')),
            {
                ...clock.options,
                onError: error => void errors.push(error),
            }
        );

        clock.advanceTo(at('2026-01-01T02:30:00Z'));
        await Promise.resolve();
        await Promise.resolve();
        expect(errors).toHaveLength(2);
        runner.stop();
    });

    it('runs a slow handler on top of itself unless told not to', () => {
        const clock = harness(START);
        const started: number[] = [];
        const runner = scheduleCron(
            parseCron('0 * * * *'),
            instant => {
                started.push(instant);
                return new Promise<void>(() => {});
            },
            { ...clock.options }
        );

        clock.advanceTo(at('2026-01-01T03:30:00Z'));
        expect(started).toHaveLength(3);
        runner.stop();
    });

    it('skips a fire while the last one is still running, and says which', async () => {
        const clock = harness(START);
        const started: number[] = [];
        const skipped: number[] = [];
        let release = (): void => {};
        const runner = scheduleCron(
            parseCron('0 * * * *'),
            instant => {
                started.push(instant);
                return new Promise<void>(resolve => {
                    release = resolve;
                });
            },
            {
                ...clock.options,
                preventOverlap: true,
                onSkip: instant => void skipped.push(instant),
            }
        );

        clock.advanceTo(at('2026-01-01T03:30:00Z'));
        expect(isoAll(started)).toEqual(['2026-01-01T01:00:00.000Z']);
        expect(isoAll(skipped)).toEqual(['2026-01-01T02:00:00.000Z', '2026-01-01T03:00:00.000Z']);

        release();
        await Promise.resolve();
        await Promise.resolve();

        clock.advanceTo(at('2026-01-01T04:30:00Z'));
        expect(isoAll(started)).toEqual(['2026-01-01T01:00:00.000Z', '2026-01-01T04:00:00.000Z']);
        runner.stop();
    });

    it('keeps arming through a skip nobody is listening for', () => {
        const clock = harness(START);
        const started: number[] = [];
        const runner = scheduleCron(
            parseCron('0 * * * *'),
            instant => {
                started.push(instant);
                return new Promise<void>(() => {});
            },
            { ...clock.options, preventOverlap: true }
        );

        clock.advanceTo(at('2026-01-01T03:30:00Z'));
        expect(isoAll(started)).toEqual(['2026-01-01T01:00:00.000Z']);
        expect(runner.nextAt()).toBe(at('2026-01-01T04:00:00Z'));
        runner.stop();
    });

    it('does not hold a synchronous handler against itself', () => {
        const clock = harness(START);
        const fired: number[] = [];
        const runner = scheduleCron(parseCron('0 * * * *'), instant => void fired.push(instant), {
            ...clock.options,
            preventOverlap: true,
        });

        clock.advanceTo(at('2026-01-01T03:30:00Z'));
        expect(fired).toHaveLength(3);
        runner.stop();
    });

    it('drops the rest of a catch-up batch rather than fanning it out', async () => {
        const clock = harness(START);
        const started: number[] = [];
        const skipped: number[] = [];
        let release = (): void => {};
        const runner = scheduleCron(
            parseCron('0 * * * *'),
            instant => {
                started.push(instant);
                return new Promise<void>(resolve => {
                    release = resolve;
                });
            },
            {
                ...clock.options,
                catchUp: true,
                preventOverlap: true,
                onSkip: instant => void skipped.push(instant),
            }
        );

        clock.freezeTo(at('2026-01-01T05:30:00Z'));
        clock.advanceTo(at('2026-01-01T05:30:00Z'));
        expect(isoAll(started)).toEqual(['2026-01-01T01:00:00.000Z']);
        expect(skipped).toHaveLength(4);

        release();
        await Promise.resolve();
        await Promise.resolve();

        clock.advanceTo(at('2026-01-01T06:30:00Z'));
        expect(isoAll(started)).toEqual(['2026-01-01T01:00:00.000Z', '2026-01-01T06:00:00.000Z']);
        runner.stop();
    });

    it('lets a rejected handler go before the next fire', async () => {
        const clock = harness(START);
        const started: number[] = [];
        const errors: unknown[] = [];
        const runner = scheduleCron(
            parseCron('0 * * * *'),
            instant => {
                started.push(instant);
                return Promise.reject(new Error('nope'));
            },
            {
                ...clock.options,
                preventOverlap: true,
                onError: error => void errors.push(error),
            }
        );

        clock.advanceTo(at('2026-01-01T01:30:00Z'));
        await Promise.resolve();
        await Promise.resolve();
        clock.advanceTo(at('2026-01-01T02:30:00Z'));
        await Promise.resolve();
        await Promise.resolve();
        expect(started).toHaveLength(2);
        expect(errors).toHaveLength(2);
        runner.stop();
    });

    it('reports the instant it will fire next', () => {
        const clock = harness(START);
        const runner = scheduleCron(parseCron('0 * * * *'), () => {}, { ...clock.options });
        expect(runner.nextAt()).toBe(at('2026-01-01T01:00:00Z'));
        runner.stop();
    });

    it('goes quiet when the schedule is exhausted', () => {
        const clock = harness(START);
        const runner = scheduleCron(parseCron('0 0 30 2 *'), () => {}, { ...clock.options });
        expect(runner.nextAt()).toBeNull();
        expect(clock.pending()).toBe(0);
        runner.stop();
    });

    it('calls onExhausted once nothing is left to arm, after scheduleCron returns', async () => {
        const clock = harness(START);
        let calls = 0;
        const runner: CronRunner = scheduleCron(
            parseCron('0 0 1 1 * 2026', { seconds: false }),
            () => {},
            {
                ...clock.options,
                onExhausted: () => {
                    calls += 1;
                    expect(runner.nextAt()).toBeNull();
                },
            }
        );
        expect(runner.nextAt()).toBeNull();
        expect(calls).toBe(0);
        await Promise.resolve();
        expect(calls).toBe(1);
    });

    it('calls onExhausted after the last occurrence has fired', async () => {
        const clock = harness(START);
        const fired: number[] = [];
        let calls = 0;
        scheduleCron(parseCron('0 0 0 1 1 * 2027'), instant => void fired.push(instant), {
            ...clock.options,
            onExhausted: () => void (calls += 1),
        });

        await Promise.resolve();
        expect(calls).toBe(0);
        clock.advanceTo(at('2027-06-01T00:00:00Z'));
        await Promise.resolve();
        expect(isoAll(fired)).toEqual(['2027-01-01T00:00:00.000Z']);
        expect(calls).toBe(1);
    });

    it('does not call onExhausted once stopped', async () => {
        const clock = harness(START);
        let calls = 0;
        const runner = scheduleCron(parseCron('0 0 30 2 *'), () => {}, {
            ...clock.options,
            onExhausted: () => void (calls += 1),
        });
        runner.stop();
        await Promise.resolve();
        expect(calls).toBe(0);
    });

    it('tracks a thenable that is not a native promise', async () => {
        const clock = harness(START);
        const errors: unknown[] = [];
        const skipped: number[] = [];
        let reject!: (error: unknown) => void;
        const thenable = {
            then(_: unknown, onRejected: (error: unknown) => void) {
                reject = onRejected;
            },
        };
        const runner = scheduleCron(parseCron('0 * * * *'), () => thenable as PromiseLike<void>, {
            ...clock.options,
            preventOverlap: true,
            onSkip: instant => void skipped.push(instant),
            onError: error => void errors.push(error),
        });

        clock.advanceTo(at('2026-01-01T02:30:00Z'));
        await Promise.resolve();
        expect(isoAll(skipped)).toEqual(['2026-01-01T02:00:00.000Z']);

        reject(new Error('boom'));
        await Promise.resolve();
        await Promise.resolve();
        expect(errors).toHaveLength(1);
        runner.stop();
    });

    it('waits for the last job to settle before calling onExhausted', async () => {
        const clock = harness(START);
        let release!: () => void;
        let calls = 0;
        scheduleCron(
            parseCron('0 0 0 1 1 * 2027'),
            () => new Promise<void>(resolve => (release = resolve)),
            { ...clock.options, onExhausted: () => void (calls += 1) }
        );

        clock.advanceTo(at('2027-06-01T00:00:00Z'));
        await Promise.resolve();
        await Promise.resolve();
        expect(calls).toBe(0);

        release();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(calls).toBe(1);
    });

    it('routes a throw from onExhausted to onError', async () => {
        const clock = harness(START);
        const errors: unknown[] = [];
        const boom = new Error('boom');
        scheduleCron(parseCron('0 0 30 2 *'), () => {}, {
            ...clock.options,
            onExhausted: () => {
                throw boom;
            },
            onError: error => void errors.push(error),
        });

        await Promise.resolve();
        expect(errors).toEqual([boom]);
    });
});
