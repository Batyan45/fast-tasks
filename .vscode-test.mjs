import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '@vscode/test-cli';

const directory = mkdtempSync(join(tmpdir(), 'fast-tasks-tests-'));
process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
const folders = ['first', 'second'].map(path => {
    mkdirSync(join(directory, path));
    return { path };
});
const workspaceFolder = join(directory, 'tests.code-workspace');
writeFileSync(workspaceFolder, JSON.stringify({ folders }));

export default defineConfig({
    files: 'out/test/**/*.test.js',
    workspaceFolder,
    mocha: { timeout: 20000 },
    useInstallation: process.env.VSCODE_TEST_EXECUTABLE
        ? { fromPath: process.env.VSCODE_TEST_EXECUTABLE }
        : undefined,
});
