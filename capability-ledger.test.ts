import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CapabilityAudit } from './capability-audit.ts';
import { CapabilityLedger } from './capability-ledger.ts';
import { capabilityDigest, normalizeCapability, CapabilityDenied, type NormalizedCapability } from './capability.ts';
import * as stateModule from './capability-state.ts';

function setup(start = 1000) {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-ledger-'));
    const work = join(root, 'work');
    mkdirSync(work);
    const directory = join(root, 'state');
    const auditPath = join(root, 'audit.jsonl');
    let now = start;
    const clock = () => now;
    const audit = new CapabilityAudit(auditPath, { clock });
    const options = { directory, audit, clock, lockTimeoutMs: 1000, lockRetryMs: 1 };
    const ledger = new CapabilityLedger(options);
    // The ticket is keyed on the access, so tests that need a different ticket vary the grant rather than its budget.
    const capability = (overrides: Record<string, unknown> = {}, access: { cwd?: string; read?: string[] } = {}) => normalizeCapability({
        ...(access.read ? { fs: { read: access.read, write: [] } } : {}),
        runtime: { cwd: access.cwd ?? work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30, ...overrides },
    });
    return {
        root, work, directory, auditPath, audit, ledger, clock, capability,
        set(value: number) { now = value; },
        advance(milliseconds: number) { now += milliseconds; },
        reopen: () => new CapabilityLedger(options),
        auditLines: (type?: string) => readFileSync(auditPath, 'utf8').trimEnd().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(record => !type || record.type === type),
        remove: () => rmSync(root, { recursive: true, force: true }),
    };
}

test('issues tasks and debits the task budget inside the reservation', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 2, runtimeSeconds: 100 });
        assert.match(task.id, /^task-[0-9a-f]{16}$/);
        assert.deepEqual(task.redemptions, {});
        const reservation = await space.ledger.reserve(task.id, space.capability());
        const reserved = await space.ledger.read(reservation.executionId);
        assert.equal(reserved?.state, 'reserved');
        assert.equal(reserved?.stage, 'reserved');
        assert.equal(reserved?.expiresAt, 61_000);
        const file = JSON.parse(readFileSync(join(space.directory, 'ledger.json'), 'utf8'));
        assert.equal(file.tasks[task.id].remainingUses, 1);
        assert.equal(file.tasks[task.id].remainingRuntimeSeconds, 70);
    } finally { space.remove(); }
});

test('does not let two reservations consume the last use', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 1, runtimeSeconds: 100 });
        const capability = space.capability();
        const results = await Promise.allSettled([
            space.ledger.reserve(task.id, capability),
            space.ledger.reserve(task.id, capability),
        ]);
        assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
        const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
        assert.equal((rejected.reason as CapabilityDenied).code, 'budget-uses');
        assert.equal((await space.ledger.listRunning(task.id)).length, 1);
    } finally { space.remove(); }
});

test('one ticket is one access: ttl, uses and maxRuntime cannot reset or raise its limit', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 5, runtimeSeconds: 1000 });
        await space.ledger.reserve(task.id, space.capability());
        await assert.rejects(space.ledger.reserve(task.id, space.capability()), (error: CapabilityDenied) => error.code === 'budget-uses');
        // Neither a longer lifetime nor a larger self-declared use budget changes the identity of the access, and the
        // limit recorded by the first reservation still applies.
        await assert.rejects(space.ledger.reserve(task.id, space.capability({ ttlSeconds: 61 })), (error: CapabilityDenied) => error.code === 'budget-uses');
        await assert.rejects(space.ledger.reserve(task.id, space.capability({ uses: 1000 })), (error: CapabilityDenied) => error.code === 'budget-uses');
        // A different access is a different ticket and is counted separately.
        await space.ledger.reserve(task.id, space.capability({}, { read: [space.work] }));
    } finally { space.remove(); }
});

test('refuses reservations for a closed task and revokes what was reserved', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 3, runtimeSeconds: 100 });
        const reserved = await space.ledger.reserve(task.id, space.capability());
        // A second, different access: the same ticket would be refused by its own use limit.
        await space.ledger.reserve(task.id, space.capability({}, { read: [space.work] }));
        const revoked = await space.ledger.closeTask(task.id, 'task-end');
        assert.equal(revoked.length, 2);
        assert.ok(revoked.includes(reserved.executionId));
        assert.equal((await space.ledger.read(reserved.executionId))?.state, 'revoked');
        await assert.rejects(space.ledger.reserve(task.id, space.capability()), (error: CapabilityDenied) => error.code === 'task-closed');
        assert.deepEqual(await space.ledger.closeTask(task.id), []);
        assert.ok(space.auditLines('task-close').length >= 1);
        assert.ok(space.auditLines('revoke').length >= 2);
    } finally { space.remove(); }
});

test('walks the state machine and rejects invalid transitions', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 2, runtimeSeconds: 100 });
        const capability = space.capability();
        const reservation = await space.ledger.reserve(task.id, capability);
        await assert.rejects(space.ledger.consume(reservation.executionId), (error: CapabilityDenied) => error.code === 'invalid-transition');
        await space.ledger.activate(reservation.executionId, capability);
        await assert.rejects(space.ledger.activate(reservation.executionId, capability), (error: CapabilityDenied) => error.code === 'invalid-transition');
        await assert.rejects(space.ledger.consume(reservation.executionId), (error: CapabilityDenied) => error.code === 'invalid-transition');
        await space.ledger.beginSpawn(reservation.executionId);
        await space.ledger.markStarted(reservation.executionId, 1234, 77);
        assert.equal(await space.ledger.consume(reservation.executionId, { exitCode: 0 }), true);
        assert.equal(await space.ledger.consume(reservation.executionId), false);
        assert.equal(await space.ledger.revoke(reservation.executionId), false);
        assert.equal((await space.ledger.read(reservation.executionId))?.exitCode, 0);
        assert.equal(space.auditLines('finish').length, 1);
        assert.equal(space.auditLines('reserve').length, 1);
    } finally { space.remove(); }
});

test('refuses a capability whose digest or policy version is not current', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 3, runtimeSeconds: 100 });
        const capability = space.capability();
        const reservation = await space.ledger.reserve(task.id, capability);
        await assert.rejects(space.ledger.activate(reservation.executionId, { ...capability, digest: 'sha256:' + '0'.repeat(64) }), (error: CapabilityDenied) => error.code === 'digest-mismatch');
        await assert.rejects(space.ledger.activate(reservation.executionId, { ...capability, runtime: { ...capability.runtime, uses: 9 } }), (error: CapabilityDenied) => error.code === 'digest-mismatch');
        assert.equal((await space.ledger.revoke(reservation.executionId, 'manual')), true);
        assert.equal((await space.ledger.revoke(reservation.executionId, 'manual')), false);

        const old = normalizeCapability({ runtime: { cwd: space.work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } });
        await space.ledger.changePolicy(2);
        await assert.rejects(space.ledger.reserve(task.id, old), (error: CapabilityDenied) => error.code === 'policy-version');
        // The policy version is not part of the ticket's identity, so the counter recorded for this access still
        // applies after the change: a new policy does not hand out another use of the same access.
        const sameAccess = normalizeCapability({ runtime: { cwd: space.work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } }, 2);
        await assert.rejects(space.ledger.reserve(task.id, sameAccess), (error: CapabilityDenied) => error.code === 'budget-uses');
        mkdirSync(join(space.work, 'current'));
        const current = normalizeCapability({ fs: { read: [join(space.work, 'current')] }, runtime: { cwd: space.work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } }, 2);
        await space.ledger.reserve(task.id, current);
        await assert.rejects(space.ledger.changePolicy(2), (error: CapabilityDenied) => error.code === 'policy-version');
        await assert.rejects(space.ledger.changePolicy(1), (error: CapabilityDenied) => error.code === 'policy-version');
        assert.equal(space.auditLines('policy-change').length, 1);
        assert.equal(await space.ledger.currentPolicyVersion(), 2);
    } finally { space.remove(); }
});

test('revokes expired reservations and reports what recovery had to decide', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 10, runtimeSeconds: 1000 });
        // Each reservation needs its own access so the per-ticket use limit does not apply.
        const access = (name: string) => { const path = join(space.work, name); mkdirSync(path); return { read: [path] }; };
        const short = space.capability({ ttlSeconds: 1, maxRuntimeSeconds: 1 }, access('short'));
        const reserved = await space.ledger.reserve(task.id, short);
        space.advance(1001);
        await assert.rejects(space.ledger.activate(reserved.executionId, short), (error: CapabilityDenied) => error.code === 'expired');

        const prepared = await space.ledger.reserve(task.id, space.capability({ ttlSeconds: 30, maxRuntimeSeconds: 30 }, access('prepared')));
        await space.ledger.activate(prepared.executionId, prepared.capability);
        const spawning = await space.ledger.reserve(task.id, space.capability({ ttlSeconds: 31, maxRuntimeSeconds: 29 }, access('spawning')));
        await space.ledger.activate(spawning.executionId, spawning.capability);
        await space.ledger.beginSpawn(spawning.executionId);
        const started = await space.ledger.reserve(task.id, space.capability({ ttlSeconds: 32, maxRuntimeSeconds: 28 }, access('started')));
        await space.ledger.activate(started.executionId, started.capability);
        await space.ledger.beginSpawn(started.executionId);
        await space.ledger.markStarted(started.executionId, 4321, 777);

        const reopened = space.reopen();
        const report = await reopened.recover();
        assert.equal(report.recovered.length, 4);
        assert.deepEqual(report.recovered.map(entry => entry.outcome).sort(), ['consumed', 'consumed', 'revoked', 'revoked']);
        assert.equal((await space.ledger.read(reserved.executionId))?.reason, 'expired');
        assert.equal((await space.ledger.read(prepared.executionId))?.reason, 'recovered-not-started');
        assert.equal((await space.ledger.read(spawning.executionId))?.reason, 'recovered-unknown');
        assert.equal((await space.ledger.read(started.executionId))?.state, 'consumed');
        const file = JSON.parse(readFileSync(join(space.directory, 'ledger.json'), 'utf8'));
        assert.equal(file.tasks[task.id].remainingUses, 6);
        // The process that may still run is owed a cleanup from the same commit that ended its record: a crash before
        // it is reaped cannot forget it.
        assert.deepEqual(file.cleanup, { [started.executionId]: { executionId: started.executionId, pid: 4321, startTicks: 777 } });
        assert.equal(space.auditLines('recover').length, 4);
        reopened.close();
        assert.deepEqual(await space.reopen().recover(), { recovered: [] });
    } finally { space.remove(); }
});

test('fails closed when the ledger is corrupt, the clock regresses or the lock is held', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 1, runtimeSeconds: 100 });
        writeFileSync(join(space.directory, 'ledger.json'), '{');
        // A document that cannot be parsed stays broken; it is named apart from a read that failed only this time.
        await assert.rejects(space.ledger.reserve(task.id, space.capability()), (error: CapabilityDenied) => error.code === 'ledger-corrupt');
        assert.ok(space.auditLines('deny').some(record => record.reason === 'ledger-corrupt'));
    } finally { space.remove(); }

    const clockSpace = setup();
    try {
        const task = await clockSpace.ledger.openTask({ uses: 2, runtimeSeconds: 100 });
        const capability = clockSpace.capability();
        const reservation = await clockSpace.ledger.reserve(task.id, capability);
        await clockSpace.ledger.activate(reservation.executionId, capability);
        await clockSpace.ledger.beginSpawn(reservation.executionId);
        await clockSpace.ledger.markStarted(reservation.executionId, 321, 11);
        // The clock going backwards is a clock fault, not a ledger fault: the records whose deadlines were computed from
        // the future are ended, the clock is re-based, and the very same process keeps working.
        clockSpace.set(999);
        await clockSpace.ledger.openTask({ uses: 1, runtimeSeconds: 1 });
        assert.equal((await clockSpace.ledger.read(reservation.executionId))?.state, 'revoked');
        assert.equal((await clockSpace.ledger.read(reservation.executionId))?.reason, 'clock-regression');
        assert.ok(clockSpace.auditLines('recover').some(record => String(record.state) === 'rebased'));
        const next = await clockSpace.ledger.openTask({ uses: 1, runtimeSeconds: 1 });
        assert.equal(next.remainingUses, 1);
    } finally { clockSpace.remove(); }

    const lockSpace = setup();
    try {
        writeFileSync(join(lockSpace.directory, 'ledger.lock'), JSON.stringify({ pid: 999999, at: Date.now() }));
        const ledger = new CapabilityLedger({ directory: lockSpace.directory, audit: lockSpace.audit, clock: lockSpace.clock, lockTimeoutMs: 30, lockRetryMs: 1 });
        await assert.rejects(ledger.openTask({ uses: 1, runtimeSeconds: 100 }), (error: CapabilityDenied) => error.code === 'ledger-locked');
        assert.equal(readFileSync(join(lockSpace.directory, 'ledger.lock'), 'utf8').includes('999999'), true);
    } finally { lockSpace.remove(); }
});

test('refuses to reserve when the audit cannot be written', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 1, runtimeSeconds: 100 });
        space.audit.close();
        await assert.rejects(space.ledger.reserve(task.id, space.capability()), (error: CapabilityDenied) => error.code === 'audit-unavailable');
        assert.deepEqual(await space.ledger.listRunning(), []);
    } finally { space.remove(); }
});

test('rejects malformed task budgets and execution arguments', async () => {
    const space = setup();
    try {
        await assert.rejects(space.ledger.openTask({ uses: 0, runtimeSeconds: 10 }), (error: CapabilityDenied) => error.code === 'invalid-capability');
        await assert.rejects(space.ledger.openTask({ uses: 1, runtimeSeconds: 1.5 }), (error: CapabilityDenied) => error.code === 'invalid-capability');
        const task = await space.ledger.openTask({ uses: 1, runtimeSeconds: 100 });
        const reservation = await space.ledger.reserve(task.id, space.capability());
        await space.ledger.activate(reservation.executionId, reservation.capability);
        await space.ledger.beginSpawn(reservation.executionId);
        await assert.rejects(space.ledger.markStarted(reservation.executionId, 0, 1), (error: CapabilityDenied) => error.code === 'spawn-failed');
        await assert.rejects(space.ledger.revoke(reservation.executionId, 'bad\nreason'), (error: CapabilityDenied) => error.code === 'invalid-transition');
    } finally { space.remove(); }
});

test('rejects a forged capability even when its digest was recomputed', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 5, runtimeSeconds: 1000 });
        const base = space.capability();
        const forge = (change: (core: Record<string, unknown>) => void) => {
            const core: Record<string, unknown> = {
                policyVersion: base.policyVersion,
                fs: { read: [...base.fs.read], write: [...base.fs.write] },
                net: base.net,
                secret: [],
                runtime: { ...base.runtime },
            };
            change(core);
            return { ...core, digest: capabilityDigest(core as never) } as NormalizedCapability;
        };
        await assert.rejects(space.ledger.reserve(task.id, forge(core => { (core.fs as { write: string[] }).write = ['/']; })), (error: CapabilityDenied) => error.code === 'invalid-capability');
        await assert.rejects(space.ledger.reserve(task.id, forge(core => { (core.runtime as { uses: number }).uses = 1_000_000; })), (error: CapabilityDenied) => error.code === 'invalid-capability');
        await assert.rejects(space.ledger.reserve(task.id, forge(core => { core.extra = true; })), (error: CapabilityDenied) => error.code === 'invalid-capability');
        assert.deepEqual(await space.ledger.listRunning(task.id), []);
    } finally { space.remove(); }
});

test('runs recovery once per owner and refuses a second live owner', async () => {
    const space = setup();
    try {
        await space.ledger.openTask({ uses: 1, runtimeSeconds: 100 });
        assert.deepEqual(await space.ledger.recover(), { recovered: [] });
        // A retry inside the same process is a no-op with the same report: a caller that failed after recovery must be
        // able to finish the remaining startup work instead of being locked out.
        assert.deepEqual(await space.ledger.recover(), { recovered: [] });
        space.ledger.close();

        const first = space.reopen();
        const second = space.reopen();
        try {
            await first.recover();
            await assert.rejects(second.recover(), (error: CapabilityDenied) => error.code === 'ledger-owned');
            first.close();
            assert.deepEqual(await second.recover(), { recovered: [] });
        } finally { first.close(); second.close(); }
    } finally { space.remove(); }
});

test('a backwards clock ends only the records created in the future', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 3, runtimeSeconds: 100 });
        // Created before the step: its deadline is still ahead, so the step is no reason to revoke it.
        const authorization = await space.ledger.openAuthorization(task.id, space.capability({}, { read: [space.work] }));
        space.advance(5_000);
        // Created while the clock was ahead: its deadline was computed from a time nobody has any more.
        const reservation = await space.ledger.reserve(task.id, space.capability());
        await space.ledger.activate(reservation.executionId, space.capability());
        await space.ledger.beginSpawn(reservation.executionId);
        await space.ledger.markStarted(reservation.executionId, 101, 7);
        space.set(1_000);
        // The step is repaired inside the first transaction that notices it instead of blocking every later operation.
        const next = await space.ledger.openTask({ uses: 1, runtimeSeconds: 1 });
        assert.equal(next.remainingUses, 1);
        assert.equal((await space.ledger.read(reservation.executionId))?.state, 'revoked');
        assert.equal((await space.ledger.read(reservation.executionId))?.reason, 'clock-regression');
        // A record created before the step keeps its own window: the authorization is settled normally.
        assert.equal((await space.ledger.settleAuthorization(authorization.authorizationId, 'consumed')).state, 'consumed');
        // The repair is one pass: later transactions at the same time do not report the same step again.
        await space.ledger.openTask({ uses: 1, runtimeSeconds: 1 });
        await space.ledger.openTask({ uses: 1, runtimeSeconds: 1 });
        assert.equal(space.auditLines('recover').filter(record => String(record.reason).includes('clock-regression')).length, 1);
        const document = JSON.parse(readFileSync(join(space.directory, 'ledger.json'), 'utf8'));
        assert.equal(document.clock, 1_000);
    } finally { space.remove(); }
});

test('a clock regression reaches the executor notification with the ids it revoked', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 3, runtimeSeconds: 100 });
        space.advance(5_000);
        const reservation = await space.ledger.reserve(task.id, space.capability());
        await space.ledger.activate(reservation.executionId, space.capability());
        await space.ledger.beginSpawn(reservation.executionId);
        await space.ledger.markStarted(reservation.executionId, 101, 7);
        const seen: { ids: readonly string[]; reason: string }[] = [];
        const unsubscribe = space.ledger.onRevoked((ids, reason) => seen.push({ ids, reason }));
        space.set(1_000);
        // A task close in the same transaction revokes nothing of its own. The notification must still carry the id the
        // clock regression ended, which is only possible if a transaction collects what it revoked in one place.
        assert.deepEqual(await space.ledger.closeTask(task.id, 'task-end'), []);
        assert.deepEqual(seen, [{ ids: [reservation.executionId], reason: 'clock-regression' }]);
        // Settling an authorization is not an execution revocation and must not wake the execution subscribers.
        const other = await space.ledger.openTask({ uses: 1, runtimeSeconds: 10 });
        const authorization = await space.ledger.openAuthorization(other.id, space.capability({}, { read: [space.work] }));
        assert.equal((await space.ledger.settleAuthorization(authorization.authorizationId, 'consumed')).state, 'consumed');
        assert.equal(seen.length, 1);
        unsubscribe();
    } finally { space.remove(); }
});

test('a settle records what the entry did, even after the permit window closed', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 2, runtimeSeconds: 100 });
        const authorization = await space.ledger.openAuthorization(task.id, space.capability({}, { read: [space.work] }));
        // The window is a property of issuing the permit, not a limit on the work: an entry that ran past it still
        // succeeded, and renaming its outcome to "revoked" would make the log disagree with what happened.
        space.advance(61_000);
        const settled = await space.ledger.settleAuthorization(authorization.authorizationId, 'consumed');
        assert.deepEqual(settled, { changed: true, state: 'consumed' });
        assert.equal(JSON.parse(readFileSync(join(space.directory, 'ledger.json'), 'utf8')).authorizations[authorization.authorizationId].reason, 'settled');
    } finally { space.remove(); }
});

test('recovery names a permit nobody settled, and a lapsed one as expired', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 2, runtimeSeconds: 100 });
        // One permit keeps its window, the other lapses; both were left unsettled by the process that died.
        const live = await space.ledger.openAuthorization(task.id, space.capability({ ttlSeconds: 60 }));
        const lapsed = await space.ledger.openAuthorization(task.id, space.capability({ ttlSeconds: 1, maxRuntimeSeconds: 1 }));
        space.advance(5_000);
        const reopened = space.reopen();
        try {
            await reopened.recover();
            const document = JSON.parse(readFileSync(join(space.directory, 'ledger.json'), 'utf8'));
            assert.equal(document.authorizations[live.authorizationId].reason, 'recovered-unsettled');
            assert.equal(document.authorizations[lapsed.authorizationId].reason, 'expired');
        } finally { reopened.close(); }
    } finally { space.remove(); }
});

test('an authorization stores only the digest of the capability it names', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 2, runtimeSeconds: 100 });
        const capability = space.capability({}, { read: [space.work] });
        await space.ledger.openAuthorization(task.id, capability);
        const document = JSON.parse(readFileSync(join(space.directory, 'ledger.json'), 'utf8'));
        const [record] = Object.values(document.authorizations) as Record<string, unknown>[];
        assert.equal(record!.digest, capability.digest);
        assert.equal('capability' in record!, false);
    } finally { space.remove(); }
});

test('a long idle period expires records but never ends the ledger', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 2, runtimeSeconds: 100 });
        const reservation = await space.ledger.reserve(task.id, space.capability());
        // More than a day passes between two runs: elapsed time is real, so the reservation is expired and the ledger
        // keeps working. It must never become permanently unusable for having been idle.
        space.advance(25 * 60 * 60 * 1000);
        assert.equal((await space.ledger.read(reservation.executionId))?.state, 'reserved');
        const next = await space.ledger.openTask({ uses: 1, runtimeSeconds: 1 });
        assert.equal(next.remainingUses, 1);
        const reopened = space.reopen();
        const report = await reopened.recover();
        assert.deepEqual(report.recovered.map(entry => entry.reason), ['expired']);
        assert.equal((await reopened.openTask({ uses: 1, runtimeSeconds: 1 })).remainingUses, 1);
        reopened.close();
    } finally { space.remove(); }
});

test('the stored capability is the validated snapshot, not the caller object', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 2, runtimeSeconds: 100 });
        const request = space.capability();
        const reservation = await space.ledger.reserve(task.id, request);
        request.runtime.uses = 99;
        const record = await space.ledger.read(reservation.executionId);
        assert.equal(record?.capability.runtime.uses, 1);
        assert.equal(record?.capability.digest, capabilityDigest(record!.capability));
    } finally { space.remove(); }
});

test('the owner record carries a start time and a live owner with a different one is taken over', async () => {
    const space = setup();
    try {
        await space.ledger.recover();
        const owner = JSON.parse(readFileSync(join(space.directory, 'owner.json'), 'utf8'));
        assert.equal(owner.pid, process.pid);
        assert.equal(Number.isSafeInteger(owner.startTicks), true);
        // A recycled pid that no longer matches the recorded start time must not keep the ledger locked.
        assert.equal(typeof owner.scope, 'string');
        writeFileSync(join(space.directory, 'owner.json'), JSON.stringify({ ...owner, startTicks: owner.startTicks - 1, at: 0 }));
        const reopened = space.reopen();
        try { assert.deepEqual(await reopened.recover(), { recovered: [] }); }
        finally { reopened.close(); }
    } finally { space.remove(); }
});

test('recovery closes the tasks that a previous process left open', async () => {
    const space = setup();
    try {
        const open = await space.ledger.openTask({ uses: 1, runtimeSeconds: 100 });
        const reopened = space.reopen();
        try {
            await reopened.recover();
            assert.notEqual((await reopened.readTask(open.id))?.closedAt, undefined);
            assert.equal((await reopened.readTask(open.id))?.closeReason, 'recovered');
        } finally { reopened.close(); }
    } finally { space.remove(); }
});

test('unknown fields and wrongly typed timestamps make the ledger corrupt', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 1, runtimeSeconds: 100 });
        const reservation = await space.ledger.reserve(task.id, space.capability());
        const file = JSON.parse(readFileSync(join(space.directory, 'ledger.json'), 'utf8'));
        file.executions[reservation.executionId].startedAt = 'soon';
        writeFileSync(join(space.directory, 'ledger.json'), JSON.stringify(file));
        await assert.rejects(space.reopen().currentPolicyVersion(), /corrupt/);
        const again = JSON.parse(readFileSync(join(space.directory, 'ledger.json'), 'utf8'));
        delete again.executions[reservation.executionId].startedAt;
        again.executions[reservation.executionId].unexpected = 1;
        writeFileSync(join(space.directory, 'ledger.json'), JSON.stringify(again));
        await assert.rejects(space.reopen().currentPolicyVersion(), /corrupt/);
    } finally { space.remove(); }
});

test('a transaction that changes nothing is not written', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 2, runtimeSeconds: 100 });
        const authorization = await space.ledger.openAuthorization(task.id, space.capability());
        await space.ledger.settleAuthorization(authorization.authorizationId, 'consumed');
        const file = join(space.directory, 'ledger.json');
        const inode = statSync(file).ino;
        // Re-settling a terminal authorization and clearing a cleanup record that is not there change nothing: they must
        // not take the lock, fsync the audit and rename a new ledger over the old one.
        assert.equal((await space.ledger.settleAuthorization(authorization.authorizationId, 'consumed')).changed, false);
        assert.equal(await space.ledger.clearCleanup('exec-' + '0'.repeat(16)), false);
        assert.equal(statSync(file).ino, inode);
        await space.ledger.closeTask(task.id, 'task-end');
        const closed = statSync(file).ino;
        assert.deepEqual(await space.ledger.closeTask(task.id, 'task-end'), []);
        assert.equal(statSync(file).ino, closed);
    } finally { space.remove(); }
});

test('a terminal operation still commits when the audit cannot take the revoke line, and names the record', async () => {
    const space = setup();
    let failed = false;
    const lines: { type: string; reason?: string; executionId?: string; taskId?: string }[] = [];
    const audit = {
        path: space.auditPath,
        append(record: { type: string; reason?: string; executionId?: string; taskId?: string }) {
            // The revoke line cannot be written; every later line (the fallback) can.
            if (!failed && record.type === 'revoke') { failed = true; throw new Error('audit write failed'); }
            lines.push(record);
        },
        close() { /* external */ },
    } as unknown as CapabilityAudit;
    const ledger = new CapabilityLedger({ directory: space.directory, audit, clock: space.clock, lockTimeoutMs: 200 });
    try {
        const task = await ledger.openTask({ uses: 2, runtimeSeconds: 100 });
        const reservation = await ledger.reserve(task.id, space.capability());
        // A transient audit failure must not make revocation impossible: settling and revoking are how a session recovers.
        assert.equal(await ledger.revoke(reservation.executionId, 'manual'), true);
        assert.equal((await ledger.read(reservation.executionId))?.state, 'revoked');
        // The gap is traceable: the fallback line names the record that changed without an audit line of its own.
        const fallback = lines.find(record => record.type === 'audit-failure');
        assert.equal(fallback?.executionId, reservation.executionId);
        assert.equal(String(fallback?.reason).includes('audit-unavailable'), true);
    } finally { ledger.close(); space.remove(); }
});

test('a lock that cannot be released is reported but never turns a completed operation into a failure', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 2, runtimeSeconds: 100 });
        const state = (space.ledger as unknown as { state: { unlink(name: string): void } }).state;
        const original = state.unlink.bind(state);
        state.unlink = (name: string) => {
            if (name === 'ledger.lock') throw new Error('cannot remove the lock');
            return original(name);
        };
        let reserved;
        try { reserved = await space.ledger.reserve(task.id, space.capability()); }
        finally { state.unlink = original; }
        // The reserve happened and was charged: a release failure afterwards must not invite a retry of the same work.
        assert.equal(reserved!.taskId, task.id);
        assert.equal((await space.ledger.readTask(task.id))?.remainingUses, 1);
        assert.equal((await space.ledger.read(reserved!.executionId))?.state, 'reserved');
        // The release failure has its own audit type: it is a lock problem, not a process-group cleanup.
        assert.ok(space.auditLines('lock-failure').some(record => String(record.reason).includes('lock-release')));
        assert.equal(space.auditLines('cleanup-failure').length, 0);
        try { (space.ledger as unknown as { state: { unlink(name: string): void } }).state.unlink('ledger.lock'); } catch { /* already gone */ }
    } finally { space.remove(); }
});

test('a lock this process failed to release is released on the next attempt', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 2, runtimeSeconds: 100 });
        const state = (space.ledger as unknown as { state: { unlink(name: string): void } }).state;
        const original = state.unlink.bind(state);
        let failedOnce = false;
        state.unlink = (name: string) => {
            if (name === 'ledger.lock' && !failedOnce) { failedOnce = true; throw new Error('cannot remove the lock'); }
            return original(name);
        };
        try { await space.ledger.openTask({ uses: 1, runtimeSeconds: 1 }); }
        finally { state.unlink = original; }
        // The lock that could not be removed is still ours. The next operation recognizes it and releases it instead of
        // waiting for the timeout and reporting the ledger as locked forever.
        await space.ledger.openTask({ uses: 1, runtimeSeconds: 1 });
        assert.equal(space.ledger.directory.length > 0, true);
        assert.equal((await space.ledger.readTask(task.id))?.remainingUses, 2);
    } finally { space.remove(); }
});

test('the limit for one access is the smallest it has been asked for', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 5, runtimeSeconds: 1000 });
        await space.ledger.reserve(task.id, space.capability({ uses: 3 }));
        await space.ledger.reserve(task.id, space.capability({ uses: 3 }));
        // A later request with a smaller self-declared budget lowers the limit for this access, so the third reservation
        // is refused. Fixing the limit at its first value would let it through.
        await assert.rejects(space.ledger.reserve(task.id, space.capability({ uses: 1 })), (error: CapabilityDenied) => error.code === 'budget-uses');
    } finally { space.remove(); }
});

test('every revocation subscriber is notified, including one added after another', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 2, runtimeSeconds: 100 });
        const first: string[][] = [];
        const second: string[][] = [];
        space.ledger.onRevoked(ids => first.push([...ids]));
        space.ledger.onRevoked(ids => second.push([...ids]));
        const reservation = await space.ledger.reserve(task.id, space.capability());
        await space.ledger.revoke(reservation.executionId, 'manual');
        assert.deepEqual(first, [[reservation.executionId]]);
        assert.deepEqual(second, [[reservation.executionId]]);
    } finally { space.remove(); }
});

test('a task budget is read once, from the validated copy', async () => {
    const space = setup();
    try {
        let reads = 0;
        const budget = {
            get uses() { reads += 1; return reads === 1 ? 2 : 0; },
            runtimeSeconds: 100,
        };
        const task = await space.ledger.openTask(budget);
        // The value that was checked is the value that was recorded: re-reading the caller's object would record 0.
        assert.equal(task.remainingUses, 2);
    } finally { space.remove(); }
});

test('a failed commit keeps its own error code even when the audit cannot record the refusal', async () => {
    const space = setup();
    const ledger = new CapabilityLedger({ directory: space.directory, audit: space.audit, clock: space.clock, lockTimeoutMs: 200 });
    try {
        const task = await ledger.openTask({ uses: 2, runtimeSeconds: 100 });
        const reservation = await ledger.reserve(task.id, space.capability());
        // From here the audit rejects everything and the commit fails. The operation is terminal, so the audit failure
        // is recorded as best it can be and the commit failure is what the caller must see.
        const internal = ledger as unknown as { audit: unknown; commit(doc: unknown): void };
        internal.audit = { path: space.auditPath, append() { throw new Error('audit unavailable'); }, close() { /* external */ } };
        const original = internal.commit.bind(ledger);
        internal.commit = () => { throw new CapabilityDenied('ledger-unavailable', 'cannot write the ledger'); };
        try {
            await assert.rejects(ledger.revoke(reservation.executionId, 'manual'),
                (error: CapabilityDenied) => error.code === 'ledger-unavailable' && error.message === 'cannot write the ledger');
        } finally { internal.commit = original; }
    } finally { ledger.close(); space.remove(); }
});

test('no revocation is announced when nothing was revoked', async () => {
    const space = setup();
    try {
        const seen: string[][] = [];
        const unsubscribe = space.ledger.onRevoked(ids => seen.push([...ids]));
        try {
            const task = await space.ledger.openTask({ uses: 1, runtimeSeconds: 100 });
            // Closing a task with nothing to revoke must not notify subscribers with an empty id list: an empty set is
            // not a revocation.
            assert.deepEqual(await space.ledger.closeTask(task.id, 'task-end'), []);
            assert.deepEqual(seen, []);
            // Recovery writes events (it closes the task the previous process left open) but revokes nothing, so the
            // revocation notification must still stay silent.
            const open = await space.ledger.openTask({ uses: 1, runtimeSeconds: 100 });
            assert.notEqual(open.id, undefined);
            assert.deepEqual(await space.ledger.recover(), { recovered: [] });
            assert.deepEqual(seen, []);
            await space.ledger.revokeAll('manual');
            assert.deepEqual(seen, []);
        } finally { unsubscribe(); }
    } finally { space.remove(); }
});

test('a clock repair is committed even when the transaction that noticed it is refused', async () => {
    const space = setup(2000);
    try {
        const task = await space.ledger.openTask({ uses: 2, runtimeSeconds: 200 });
        // Both records are created at t=2000, i.e. in the future of the clock that follows.
        const reservation = await space.ledger.reserve(task.id, space.capability());
        const second = await space.ledger.reserve(task.id, space.capability({}, { read: [space.work] }));
        const seen: string[][] = [];
        const unsubscribe = space.ledger.onRevoked(ids => seen.push([...ids]));
        try {
            // The clock steps back to 1500. This reserve is refused for its own reason (no uses left), but the repair
            // of the future-dated record must still be written and announced.
            space.set(1500);
            await assert.rejects(space.ledger.reserve(task.id, space.capability()), (error: CapabilityDenied) => error.code === 'budget-uses');
            assert.deepEqual(seen.flat().sort(), [reservation.executionId, second.executionId].sort());
            const stored = JSON.parse(readFileSync(join(space.directory, 'ledger.json'), 'utf8'));
            assert.equal(stored.executions[reservation.executionId].state, 'revoked');
            assert.equal(stored.executions[reservation.executionId].reason, 'clock-regression');
            assert.equal(stored.clock, 1500);
        } finally { unsubscribe(); }
    } finally { space.remove(); }
});

test('the audit marker for a lost line carries the record that could not be written', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 2, runtimeSeconds: 200 });
        // Fail exactly one write: the reserve line of the next reservation. A real audit is used, because the marker is
        // written by the audit itself and a fake would never latch. The write is the first thing the ledger does, so the
        // transaction is refused before it commits.
        const audit = space.audit as unknown as { writeLine: (line: string) => void };
        const original = audit.writeLine.bind(space.audit);
        let writes = 0;
        audit.writeLine = (line: string) => {
            writes += 1;
            if (writes === 1) throw new Error('disk full');
            original(line);
        };
        try {
            await assert.rejects(space.ledger.reserve(task.id, space.capability()), (error: CapabilityDenied) => error.code === 'audit-unavailable');
        } finally { audit.writeLine = original; }
        const lines = space.auditLines();
        const marker = lines.find(line => line.type === 'audit-failure');
        assert.equal(marker?.reason, 'audit-write-incomplete');
        // The context of the line that could not be written is in the marker, not only a generic "incomplete" note: the
        // audit latches after this failure, so a later line could never name it.
        assert.equal(marker?.dropped.type, 'reserve');
        assert.equal(marker?.dropped.taskId, task.id);
        assert.match(String(marker?.dropped.executionId), /^exec-[0-9a-f]{16}$/);
        assert.equal(marker?.dropped.state, 'reserved');
    } finally { space.remove(); }
});

test('availability is proved by the ledger lock and the audit, not by reading a file', async () => {
    const space = setup();
    try {
        await space.ledger.recover();
        await space.ledger.probe();
        // A lock left by another process makes the probe fail, even though the ledger itself is readable.
        writeFileSync(join(space.directory, 'ledger.lock'), JSON.stringify({ pid: 999_999 }));
        await assert.rejects(space.ledger.probe(), (error: CapabilityDenied) => error.code === 'ledger-locked');
        rmSync(join(space.directory, 'ledger.lock'), { force: true });
        await space.ledger.probe();
        // An audit whose last write failed is unavailable while the marker for that write cannot be written, and becomes
        // available again once it can.
        const audit = space.audit as unknown as { writeLine: (line: string) => void };
        const original = audit.writeLine.bind(space.audit);
        audit.writeLine = () => { throw new Error('disk full'); };
        try {
            assert.throws(() => space.audit.append({ type: 'deny', reason: 'test' }));
            assert.throws(() => space.audit.available(), /unavailable/);
        } finally { audit.writeLine = original; }
        assert.doesNotThrow(() => space.audit.available());
    } finally { space.remove(); }
});

test('a corrupt redemption key or close reason is refused, never guessed at', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 1, runtimeSeconds: 100 });
        await space.ledger.reserve(task.id, space.capability());
        const good = JSON.parse(readFileSync(join(space.directory, 'ledger.json'), 'utf8'));
        const write = (document: unknown) => {
            const { PrivateDirectory, writeJsonFile } = requireState();
            const directory = new PrivateDirectory(space.directory);
            try { writeJsonFile(directory, 'ledger.json', document); } finally { directory.close(); }
        };
        const requireState = () => {
            const { PrivateDirectory, writeJsonFile } = stateModule;
            return { PrivateDirectory, writeJsonFile };
        };
        // A redemption key is the access identity's hash: any other spelling would be silently unbounded.
        const badKey = structuredClone(good);
        badKey.tasks[task.id].redemptions = { 'not-a-hash': 1 };
        write(badKey);
        await assert.rejects(space.ledger.currentPolicyVersion(), /corrupt/);
        // A close reason is written by this package; anything that is not a string means the document is not ours.
        const badReason = structuredClone(good);
        badReason.tasks[task.id].closeReason = 42;
        write(badReason);
        await assert.rejects(space.ledger.currentPolicyVersion(), /corrupt/);
        write(good);
        assert.equal(await space.ledger.currentPolicyVersion(), 1);
    } finally { space.remove(); }
});

test('a settle records what the entry did even after the permit\'s window has closed', async () => {
    const space = setup();
    try {
        const task = await space.ledger.openTask({ uses: 1, runtimeSeconds: 100 });
        const permit = await space.ledger.openAuthorization(task.id, space.capability({ ttlSeconds: 1, maxRuntimeSeconds: 1 }));
        space.advance(60_000);
        assert.deepEqual(await space.ledger.settleAuthorization(permit.authorizationId, 'consumed'), { changed: true, state: 'consumed' });
        const stored = JSON.parse(readFileSync(join(space.directory, 'ledger.json'), 'utf8'));
        assert.equal(stored.authorizations[permit.authorizationId].state, 'consumed');
        assert.equal(space.auditLines('settle').at(-1)?.state, 'consumed');
    } finally { space.remove(); }
});
