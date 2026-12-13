import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { buildTaskView } from '../taskView';
import { TaskItem, TasksProvider } from '../tasksProvider';

suite('Task view', () => {
    const entry = (label: string, view?: unknown, source = 'first') => ({
        label, view, source, item: new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None)
    });

    test('Labels, identifiers and virtual groups are local to the source file', () => {
        const children = new WeakMap<vscode.TreeItem, vscode.TreeItem[]>();
        const parent = entry('Build', { parentLabel: 'Web', identifier: 'web-build' });
        const other = entry('Build', { parentLabel: 'Web' }, 'second');
        const alias = entry('Watch', { parentId: 'web-build' });
        const unrelated = entry('Watch', { parentId: 'web-build' }, 'second');
        const roots = buildTaskView([alias, parent, other, unrelated], children);
        assert.deepStrictEqual(roots.map(item => item.label), ['Web', 'Web', 'Watch']);
        assert.deepStrictEqual(children.get(roots[0]), [parent.item]);
        assert.deepStrictEqual(children.get(roots[1]), [other.item]);
        assert.deepStrictEqual(children.get(parent.item), [alias.item]);
        assert.strictEqual(roots[2], unrelated.item);
    });

    test('Invalid, ambiguous, missing and circular links leave their tasks visible', () => {
        const children = new WeakMap<vscode.TreeItem, vscode.TreeItem[]>();
        const entries = [
            entry('Loop', { parentId: 'Loop' }),
            entry('A', { identifier: 'alias', parentId: 'B' }),
            entry('B', { parentId: 'alias' }),
            entry('One', { identifier: 'duplicate' }),
            entry('Two', { identifier: 'duplicate' }),
            entry('Ambiguous', { parentId: 'duplicate' }),
            entry('Orphan', { parentId: 'Filtered' }),
            entry('Conflict', { parentLabel: 'Folder', parentId: 'One' }),
            entry('Invalid', { parentId: 5, parentLabel: '  ' })
        ];
        const descendant = entry('Child', { parentId: 'A' });
        const roots = buildTaskView([descendant, ...entries], children);
        assert.deepStrictEqual(roots, entries.map(task => task.item));
        assert.deepStrictEqual(children.get(entries[1].item), [descendant.item]);
    });

    test('Workspace tree resolves local labels, filters before nesting and preserves task commands', async function () {
        const workspace = vscode.workspace.workspaceFile;
        const folders = vscode.workspace.workspaceFolders;
        if (!workspace || !path.basename(path.dirname(workspace.fsPath)).startsWith('fast-tasks-tests-') ||
            folders?.length !== 2) {
            return this.skip();
        }
        const [first, second] = folders;
        const files: string[] = [];
        const providers: TasksProvider[] = [];
        const config = vscode.workspace.getConfiguration('fast-tasks');
        const oldFlat = config.inspect<boolean>('flatList')?.workspaceValue;
        const create = (selectedTasks: string[]): TasksProvider => {
            const provider = new TasksProvider({
                get: <T>(): T => selectedTasks as T, keys: () => [], update: async () => {}
            });
            providers.push(provider);
            return provider;
        };
        const write = async (folder: vscode.WorkspaceFolder, tasks: object[]): Promise<void> => {
            const file = path.join(folder.uri.fsPath, '.vscode', 'tasks.json');
            await fs.mkdir(path.dirname(file), { recursive: true });
            await fs.writeFile(file, JSON.stringify({
                version: '2.0.0', tasks: tasks.map(task => ({ type: 'shell', command: 'echo ok', ...task }))
            }), { flag: 'wx' });
            files.push(file);
        };
        try {
            await write(first, [
                { label: 'Build', view: { parentLabel: 'Web' } },
                { label: 'Watch', view: { parentId: 'Build' } },
                { label: 'Hidden', hide: true },
                { label: 'Orphan', view: { parentId: 'Hidden' } }
            ]);
            await write(second, [{ label: 'Build' }, { label: 'Hidden' }]);
            for (let i = 0; i < 50; i++) {
                if ((await vscode.tasks.fetchTasks()).filter(task => task.name === 'Build').length === 2) {
                    break;
                }
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            const provider = create([]);
            const roots = await provider.getChildren();
            const folderA = roots.find(item => item.label === first.name);
            const folderB = roots.find(item => item.label === second.name);
            assert.ok(folderA && folderB);
            const items = await provider.getChildren(folderA);
            assert.deepStrictEqual(items.map(item => item.label).sort(), ['Orphan', 'Web']);
            const [parent] = await provider.getChildren(items.find(item => item.label === 'Web'));
            assert.ok(parent instanceof TaskItem);
            assert.strictEqual(parent.label, 'Build');
            assert.strictEqual(parent.command?.arguments?.[0], parent.task);
            assert.strictEqual(parent.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
            assert.deepStrictEqual((await provider.getChildren(parent)).map(item => item.label), ['Watch']);
            assert.deepStrictEqual((await provider.getChildren(folderB)).map(item => item.label).sort(), ['Build', 'Hidden']);

            await config.update('flatList', true, vscode.ConfigurationTarget.Workspace);
            const flat = await provider.getChildren();
            assert.ok(flat.some(item => item.label === `${second.name} / Build`));
            assert.ok(flat.some(item => item.label === 'Web'));
            const filtered = await create([`${first.name}:Watch`]).getChildren();
            assert.deepStrictEqual(filtered.map(item => item.label), [`${first.name} / Watch`]);
        } finally {
            providers.forEach(provider => provider.dispose());
            for (const file of files) {
                await fs.unlink(file);
            }
            await config.update('flatList', oldFlat, vscode.ConfigurationTarget.Workspace);
        }
    });
});
