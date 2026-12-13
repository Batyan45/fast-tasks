import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { AdditionalTasks } from '../additionalTasks';
import { TaskItem, TasksProvider } from '../tasksProvider';

suite('Additional task files', () => {
    let first: vscode.WorkspaceFolder;
    let second: vscode.WorkspaceFolder;
    let source: AdditionalTasks;
    const files: vscode.Uri[] = [];
    const key = 'includeAdditionalTasksFiles';
    const config = (folder: vscode.WorkspaceFolder): vscode.WorkspaceConfiguration =>
        vscode.workspace.getConfiguration('fast-tasks', folder.uri);
    const patterns = (folder: vscode.WorkspaceFolder, value?: string[]): Thenable<void> =>
        config(folder).update(key, value, vscode.ConfigurationTarget.WorkspaceFolder);
    const write = async (folder: vscode.WorkspaceFolder, name: string, text: string): Promise<vscode.Uri> => {
        const uri = vscode.Uri.joinPath(folder.uri, '.vscode', name);
        const existing = files.some(file => file.toString() === uri.toString());
        await fs.writeFile(uri.fsPath, text, { flag: existing ? 'w' : 'wx' });
        if (!existing) { files.push(uri); }
        return uri;
    };

    suiteSetup(function () {
        const workspace = vscode.workspace.workspaceFile;
        const folders = vscode.workspace.workspaceFolders;
        if (!workspace || !path.basename(path.dirname(workspace.fsPath)).startsWith('fast-tasks-tests-') ||
            folders?.length !== 2 || folders.some(folder => path.dirname(folder.uri.fsPath) !== path.dirname(workspace.fsPath))) {
            return this.skip();
        }
        [first, second] = folders;
    });

    setup(async () => {
        await patterns(first, ['.vscode/extra-*.json', '.vscode/extra-one.json']);
        await patterns(second, []);
        source = new AdditionalTasks(() => {});
    });

    teardown(async () => {
        source.dispose();
        for (const uri of files.splice(0)) { await vscode.workspace.fs.delete(uri); }
        await patterns(first);
        await patterns(second);
    });

    test('JSONC tasks retain metadata and selection identity when moved', async () => {
        const entry = {
            label: 'Build', type: 'shell', command: 'echo hello', hide: true,
            icon: { id: 'rocket', color: 'charts.green' }, view: { parentLabel: 'Tools' }
        };
        const uri = await write(first, 'extra-one.json', `{ // user tasks
            "tasks": [
                ${JSON.stringify(entry)},
            ],
        }`);
        const tasks = await source.load();
        assert.strictEqual(tasks.length, 1);
        const [task] = tasks;
        assert.ok(task.execution instanceof vscode.ShellExecution);
        assert.strictEqual(task.execution.commandLine, 'echo hello');
        const info = source.getInfo(task)!;
        assert.strictEqual(info.line, 2);
        assert.strictEqual(info.uri.toString(), uri.toString());
        assert.deepStrictEqual(info.definition.icon, entry.icon);
        assert.strictEqual(info.definition.hide, true);
        assert.deepStrictEqual({ ...info.definition.view as object }, entry.view);
        await write(first, 'extra-one.json', JSON.stringify({ tasks: [{ ...entry, label: 'New' }, entry] }));
        const moved = (await source.load())[1];
        assert.strictEqual(source.getInfo(moved)?.id, info.id);
        assert.strictEqual(source.getInfo(moved)?.line, 0);
        const copy = new vscode.Task(task.definition, first, task.name, task.source, task.execution);
        assert.strictEqual(source.getInfo(copy)?.id, info.id);
    });

    test('Saved selection, group, Edit and status follow one file across a reorder', async () => {
        const run = {
            label: 'Local check', type: 'process', command: process.execPath,
            args: ['-e', 'process.exit(0)'], options: { env: { ELECTRON_RUN_AS_NODE: '1' } },
            presentation: { reveal: 'never', close: true }, view: { parentLabel: 'Local' }
        };
        const file = await write(first, 'extra-one.json', JSON.stringify({ tasks: [run] }));
        const [original] = await source.load();
        const saved = [source.getInfo(original)!.id];
        await write(first, 'extra-two.json', JSON.stringify({ tasks: [run] }));
        await write(first, 'extra-one.json', JSON.stringify({ tasks: [{ ...run, label: 'Other' }, run] }, null, 2));
        const provider = new TasksProvider({
            get: <T>(): T => saved as T, keys: () => [], update: async () => {}
        });
        const selected = async (): Promise<TaskItem> => {
            const [folder] = await provider.getChildren();
            assert.strictEqual(folder?.label, first.name);
            const groups = await provider.getChildren(folder);
            assert.deepStrictEqual(groups.map(item => item.label), ['Local']);
            const children = await provider.getChildren(groups[0]);
            assert.deepStrictEqual(children.map(item => item.label), ['Local check']);
            assert.ok(children[0] instanceof TaskItem);
            return children[0];
        };
        let listener: vscode.Disposable | undefined;
        try {
            const item = await selected();
            await provider.editTask(item);
            const editor = vscode.window.activeTextEditor;
            assert.strictEqual(editor?.document.uri.toString(), file.toString());
            assert.ok(editor.document.lineAt(editor.selection.active.line).text.includes('"Local check"'));
            const finished = new Promise<void>(resolve => {
                listener = vscode.tasks.onDidEndTaskProcess(event => {
                    if (event.execution.task.definition.id === saved[0]) {
                        resolve();
                    }
                });
            });
            await provider.runTask(item.task!);
            await finished;
            assert.match(String((await selected()).description), /^Success .*extra-one\.json$/);
        } finally {
            listener?.dispose();
            provider.dispose();
            if (vscode.window.activeTextEditor?.document.uri.toString() === file.toString()) {
                await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
            }
        }
    });

    test('Scoped patterns keep equal labels distinct and disable cleanly', async () => {
        const content = '{"tasks":[{"label":"Same","type":"process","command":"echo","args":["ok"]}]}';
        await write(first, 'extra-one.json', content);
        await write(first, 'extra-two.json', content);
        await write(second, 'extra-one.json', content);
        assert.strictEqual((await source.load()).length, 2);
        await patterns(second, ['.vscode/extra-one.json']);
        const tasks = await source.load();
        assert.strictEqual(tasks.length, 3);
        assert.strictEqual(new Set(tasks.map(task => source.getInfo(task)?.id)).size, 3);
        assert.strictEqual(tasks[2].scope, second);
        await patterns(first, []);
        await patterns(second, []);
        assert.deepStrictEqual(await source.load(), []);
        assert.strictEqual(source.getInfo(tasks[0]), undefined);
    });

    test('Rejects partial execution, malformed entries and ambiguous labels without hiding valid files', async () => {
        await write(first, 'extra-broken.json', '{');
        const run = { type: 'process', command: 'echo', args: ['ok'] };
        const duplicate = await write(first, 'extra-duplicate.json',
            `{"tasks": [{}], "tasks": [${JSON.stringify({ label: 'Wrong location', ...run })}]}`);
        const file = await write(first, 'extra-one.json', JSON.stringify({
            options: { env: { GLOBAL: 'yes' } },
            tasks: [
                null, { label: 'Provider', type: 'npm', command: 'echo' },
                { label: 'Compound', ...run, dependsOn: ['Other'] },
                { label: 'Duplicate', ...run }, { label: 'Duplicate', ...run },
                { label: 'Invalid', ...run, args: [1] },
                { label: 'Valid', ...run, options: { env: { LOCAL: 'yes' } } }
            ]
        }));
        const tasks = await source.load();
        assert.deepStrictEqual(tasks.map(task => task.name), ['Valid']);
        assert.ok(vscode.languages.getDiagnostics(duplicate).some(issue => issue.message.includes('single tasks array')));
        const warnings = vscode.languages.getDiagnostics(file).filter(issue => issue.source === 'Fast Tasks');
        assert.ok(warnings.some(issue => issue.message.includes('dependencies')));
        const execution = tasks[0].execution;
        assert.ok(execution instanceof vscode.ProcessExecution);
        assert.deepStrictEqual(execution.args, ['ok']);
        assert.deepStrictEqual(execution.options?.env, { GLOBAL: 'yes', LOCAL: 'yes' });
        assert.strictEqual(execution.options?.cwd, first.uri.fsPath);
    });

    test('File changes invalidate discovery, and the task identity survives native execution', async function () {
        this.timeout(15000);
        source.dispose();
        let notify: () => void;
        const changed = new Promise<void>(resolve => { notify = resolve; });
        source = new AdditionalTasks(() => notify());
        assert.deepStrictEqual(await source.load(), []);
        await write(first, 'extra-run.json', JSON.stringify({ tasks: [{
            label: 'Process smoke test', type: 'process', command: process.execPath,
            args: ['-e', 'process.exit(0)'], options: { env: { ELECTRON_RUN_AS_NODE: '1' } },
            presentation: { reveal: 'never', close: true }
        }] }));
        await changed;
        const [task] = await source.load();
        const id = source.getInfo(task)!.id;
        let complete: (code: number | undefined) => void;
        const ended = new Promise<number | undefined>(resolve => { complete = resolve; });
        const listener = vscode.tasks.onDidEndTaskProcess(event => {
            if (source.getInfo(event.execution.task)?.id === id) { complete(event.exitCode); }
        });
        try {
            await vscode.tasks.executeTask(task);
            assert.strictEqual(await ended, 0);
        } finally {
            listener.dispose();
        }
    });
});
