import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { TasksProvider } from '../tasksProvider';

const state: vscode.Memento = {
    keys: () => [],
    get: <T>(_key: string, fallback?: T) => fallback,
    update: async () => {}
};

suite('Task completion', () => {
    const task = new vscode.Task({ type: 'shell' }, vscode.TaskScope.Workspace, 'Wait', 'Workspace');
    let provider: TasksProvider;

    setup(() => { provider = new TasksProvider(state); });
    teardown(() => provider.dispose());

    function start(execution: vscode.TaskExecution): void {
        provider['taskStatusMap'].set(task.name, { isActive: true, execution });
    }

    test('Stop via Ctrl+C overrides exit 0 only for that execution', async () => {
        const sent: [string, boolean][] = [];
        const execution = {
            task,
            terminal: { sendText: (text: string, newline: boolean) => sent.push([text, newline]) },
            terminate: () => assert.fail('Unexpected termination')
        };
        start(execution);
        await provider.stopTask(provider['createTaskItem'](task));
        assert.deepStrictEqual(sent, [['\x03', false]]);
        provider['onTaskEnded']({ execution, exitCode: 0 });
        assert.strictEqual(provider['createTaskItem'](task).description, 'Stopped');

        const outcomes = [[0, 'Success'], [1, 'Failed (1)'], [130, 'Failed (130)'], [undefined, 'Stopped']] as const;
        for (const [exitCode, expected] of outcomes) {
            const next = { task, terminate: () => {} };
            start(next);
            provider['onTaskEnded']({ execution: next, exitCode });
            assert.strictEqual(provider['createTaskItem'](task).description, expected);
        }
    });

    test('Terminate fallback and delayed end cannot overwrite a restart', async () => {
        let terminated = false;
        const old = { task, terminate: () => { terminated = true; } };
        start(old);
        await provider.stopTask(provider['createTaskItem'](task));
        assert.ok(terminated);
        const current = { task, terminate: () => {} };
        start(current);
        provider['onTaskEnded']({ execution: old, exitCode: undefined });
        assert.strictEqual(provider['createTaskItem'](task).description, 'Running...');
        provider['onTaskEnded']({ execution: current, exitCode: 1 });
        provider['onTaskEnded']({ execution: old, exitCode: 0 });
        assert.strictEqual(provider['createTaskItem'](task).description, 'Failed (1)');
    });

    test('A failed stop does not mask a subsequent process failure', async () => {
        const execution = { task, terminate: () => { throw new Error('Already gone'); } };
        const active = { isActive: true, execution };
        provider['taskStatusMap'].set(task.name, active);
        await assert.rejects(provider['requestStop'](active), /Already gone/);
        provider['onTaskEnded']({ execution, exitCode: 2 });
        assert.strictEqual(provider['createTaskItem'](task).description, 'Failed (2)');
    });
});

suite('Edit user task', () => {
    for (const file of ['settings.json', 'tasks.json']) {
        test(`Open exact user definition in ${file} for tasks reported as Workspace`, async function () {
            if (vscode.env.remoteName) { this.skip(); }
            const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fast-tasks-user-'));
            const storage = vscode.Uri.file(path.join(dir, 'globalStorage', 'test'));
            const provider = new TasksProvider(state, storage);
            const label = 'User shell example';
            const filePath = path.join(dir, file);
            try {
                const tasks = '{\n// User tasks\n"tasks": [\n{"label": "User shell example", "type": "shell", "command": "echo hi"},\n]}';
                await fs.writeFile(filePath, file === 'settings.json' ? `{"tasks": ${tasks}}` : tasks);
                provider['processTaskDefinitions']({ tasks: [{ label }] }, vscode.TaskScope.Global);
                const task = new vscode.Task({ type: 'shell' }, vscode.TaskScope.Workspace, label, 'Workspace');
                await provider.editTask(provider['createTaskItem'](task));
                const editor = vscode.window.activeTextEditor;
                assert.strictEqual(editor?.document.uri.fsPath, filePath);
                assert.strictEqual(editor?.selection.active.line, 3);
            } finally {
                provider.dispose();
                if (vscode.window.activeTextEditor?.document.uri.fsPath === filePath) {
                    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
                }
                await fs.rm(dir, { recursive: true, force: true });
            }
        });
    }
});
