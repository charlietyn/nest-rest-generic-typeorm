import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = process.cwd();

function run(cwd: string, ...args: string[]): { code: number; output: string } {
  try {
    const output = execFileSync(process.execPath, [join(cwd, 'scripts/core-sync.mjs'), ...args], { encoding: 'utf8', stdio: 'pipe' });
    return { code: 0, output };
  } catch (error) {
    const { status, stdout, stderr } = error as { status: number; stdout: string; stderr: string };
    return { code: status, output: stdout + stderr };
  }
}

describe('core-sync', () => {
  let directory: string;
  let source: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'core-sync-'));
    source = join(directory, 'source');
    for (const path of ['src/core', 'scripts/core-sync.mjs', 'core.lock.json', 'package.json']) {
      cpSync(join(root, path), join(source, path), { recursive: true });
    }
  });
  afterEach(() => rmSync(directory, { recursive: true }));

  it('accepts this repository', () => {
    expect(run(root, '--check').code).toBe(0);
  });

  it('notices changed, missing and extra files', () => {
    expect(run(source, '--check').code).toBe(0);
    appendFileSync(join(source, 'src/core/ast.ts'), '// changed\n');
    rmSync(join(source, 'src/core/values.ts'));
    writeFileSync(join(source, 'src/core/extra.ts'), '');
    const { code, output } = run(source, '--check');
    expect(code).toBe(1);
    expect(output).toMatch(/ast\.ts/);
    expect(output).toMatch(/values\.ts/);
    expect(output).toMatch(/extra\.ts/);
  });

  it('copies the core to another library and follows its removals', () => {
    const target = join(directory, 'target');
    mkdirSync(target);
    cpSync(join(root, 'package.json'), join(target, 'package.json'));
    writeFileSync(join(source, 'src/core/old.ts'), '');
    run(source, '--write');
    expect(run(source, '--to', target).code).toBe(0);
    rmSync(join(source, 'src/core/old.ts'));
    run(source, '--write');
    expect(run(source, '--to', target).code).toBe(0);
    expect(existsSync(join(target, 'src/core/old.ts'))).toBe(false);
    expect(readFileSync(join(target, 'core.lock.json'))).toEqual(readFileSync(join(source, 'core.lock.json')));
    expect(run(target, '--check').code).toBe(0);
  });

  it('never overwrites edits made in the target', () => {
    const target = join(directory, 'target');
    mkdirSync(target);
    cpSync(join(root, 'package.json'), join(target, 'package.json'));
    run(source, '--to', target);
    appendFileSync(join(target, 'src/core/ast.ts'), '// local\n');
    const { code, output } = run(source, '--to', target);
    expect(code).toBe(1);
    expect(output).toContain('has local changes');
    expect(run(source, '--to', source).code).toBe(1);
    expect(run(source, '--to', directory).code).toBe(1);
  });
});
