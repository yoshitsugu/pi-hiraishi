import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicWrite, PrivateDirectory, readStored, writeJsonFile } from './capability-state.ts';
import { identityName, ownIdentity } from './capability-proc.ts';
import { CapabilityDenied } from './capability.ts';

function setup() {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-state-'));
    const state = join(root, 'state');
    mkdirSync(state, { mode: 0o700 });
    const directory = new PrivateDirectory(state);
    return {
        root, state, directory,
        remove: () => rmSync(root, { recursive: true, force: true }),
    };
}

test('a write that cannot be published leaves no temporary behind and keeps its error code', () => {
    const space = setup();
    try {
        // The rename cannot replace a directory, so the write fails after the temporary has been written.
        mkdirSync(join(space.state, 'document'));
        assert.throws(() => atomicWrite(space.directory, 'document', '{}', 'ledger-unavailable', 'Cannot write'),
            (error: CapabilityDenied) => error.code === 'ledger-unavailable' && error.message.startsWith('Cannot write'));
        assert.deepEqual(readdirSync(space.state).filter(name => name.startsWith('.tmp-')), []);
        // A whole-document write reports its own code and the temporary is gone there too.
        assert.throws(() => writeJsonFile(space.directory, 'document', { a: 1 }),
            (error: CapabilityDenied) => error.code === 'journal-unavailable');
        assert.deepEqual(readdirSync(space.state).filter(name => name.startsWith('.tmp-')), []);
    } finally { space.directory.close(); space.remove(); }
});

test('stored metadata is reported as ok, missing or unreadable, never as absent when it cannot be parsed', () => {
    const space = setup();
    try {
        atomicWrite(space.directory, 'a.json', JSON.stringify({ value: 1 }), 'ledger-unavailable', 'Cannot write');
        assert.deepEqual(readStored(space.directory, 'a.json', value => value as { value: number }), { state: 'ok', value: { value: 1 } });
        assert.deepEqual(readStored(space.directory, 'b.json', value => value), { state: 'missing' });
        writeFileSync(join(space.state, 'c.json'), '{ not json');
        assert.equal(readStored(space.directory, 'c.json', value => value).state, 'unreadable');
        writeFileSync(join(space.state, 'd.json'), JSON.stringify({ value: 'wrong' }));
        const rejected = readStored(space.directory, 'd.json', value => {
            if ((value as { value?: unknown }).value !== 1) throw new Error('invalid document');
            return value;
        });
        assert.equal(rejected.state, 'unreadable');
        // The valid document on disk is not replaced by an empty one.
        assert.equal(readFileSync(join(space.state, 'a.json'), 'utf8'), '{"value":1}');
    } finally { space.directory.close(); space.remove(); }
});

test('temporaries left by a dead writer are reclaimed when the directory is opened again', () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-tmp-'));
    const stateDir = join(root, 'state');
    mkdirSync(stateDir, { mode: 0o700 });
    try {
        const own = ownIdentity();
        const names = {
            dead: `.tmp-${identityName({ ...own, startTicks: own.startTicks! + 1 })}-${'ab'.repeat(6)}`,
            live: `.tmp-${identityName(own)}-${'cd'.repeat(6)}`,
            // A writer in another PID namespace or host cannot be judged from here, whatever its pid is.
            elsewhere: `.tmp-${identityName({ pid: 999_999, startTicks: 1, scope: '0'.repeat(16) })}-${'ef'.repeat(6)}`,
        };
        for (const name of Object.values(names)) writeFileSync(join(stateDir, name), 'half');
        const directory = new PrivateDirectory(stateDir);
        try {
            const left = readdirSync(stateDir);
            assert.equal(left.includes(names.dead), false);
            assert.equal(left.includes(names.live), true);
            assert.equal(left.includes(names.elsewhere), true);
        } finally { directory.close(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
});

