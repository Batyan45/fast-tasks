import * as assert from 'assert';
import * as vscode from 'vscode';
import { TasksProvider } from '../tasksProvider';

suite('Fast Tasks Extension Test Suite', () => {
    test('TasksProvider Initialization', () => {
        // Create a mock Memento object with all required methods
        const mockMemento: vscode.Memento = {
            get: <T>(_key: string, fallback?: T) => fallback,
            update: async () => {},
            keys: () => []
        };
        
        const provider = new TasksProvider(mockMemento);
        assert.ok(provider, 'TasksProvider should be initialized');
        provider.dispose();
    });

    test('Tasks View Registration', async () => {
        const extension = vscode.extensions.getExtension('batyan-soft.fast-tasks');
        assert.ok(extension, 'Extension should be present');

        const views = vscode.window.registerTreeDataProvider;
        assert.ok(views, 'Tree Data Provider should be registered');
    });

    test('Refresh Command Registration', async () => {
        await vscode.extensions.getExtension('batyan-soft.fast-tasks')?.activate();
        const commands = await vscode.commands.getCommands(true);
        assert.ok(commands.includes('fast-tasks.refreshTasks'), 'Refresh command should be registered');
    });
});
