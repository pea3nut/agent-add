import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'smol-toml';
import yaml from 'yaml';
import { splitFrontmatter } from '../../src/utils/frontmatter.js';

const execFileAsync = promisify(execFile);
const bin = path.resolve(__dirname, '../../bin/agent-add.js');
const skill = path.resolve(__dirname, '../fixtures/skill/my-skill');

describe('Codex portable assets (real subprocess)', () => {
  let root: string, project: string, home: string, temporary: string, command: string, agent: string;
  let env: NodeJS.ProcessEnv;
  const run = (args: string[]) => execFileAsync(process.execPath, [bin, '--host', 'codex', ...args], { cwd: project, env });
  const assets = () => ['--skill', skill, '--command', command, '--sub-agent', agent];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-add-codex-'));
    [project, home, temporary] = ['project', 'home', 'tmp'].map((name) => path.join(root, name));
    for (const directory of [project, home, temporary]) fs.mkdirSync(directory);
    env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(root, 'custom-codex'),
      TMPDIR: temporary, TMP: temporary, TEMP: temporary };
    command = path.join(root, 'review.md');
    agent = path.join(root, 'runner.md');
    fs.writeFileSync(command, '---\ndescription: Review changes\nargument-hint: <path>\n---\nReview $ARGUMENTS.\n');
    fs.writeFileSync(agent, '---\ndescription: Test runner\nmodel: inherit\nreadonly: true\nagent-add/cursor/model: auto\n---\nReport results.\n');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it.each(['project', 'user'])('installs and reinstalls all three assets in %s scope', async (scope) => {
    const manifest = path.join(root, 'pack.json');
    fs.writeFileSync(manifest, JSON.stringify({ name: 'test/pack', assets: [
      { type: 'skill', source: skill }, { type: 'command', source: command }, { type: 'subAgent', source: agent },
    ] }));
    const args = scope === 'user' ? ['--global', ...assets()] : ['--pack', manifest];
    const result = await run(args);
    expect(result.stdout).toContain('3 written');
    expect(result.stdout).toContain('Converted to skill; invoke with $review');
    const destination = scope === 'user' ? home : project;
    const converted = path.join(destination, '.agents/skills/review');
    const content = fs.readFileSync(path.join(converted, 'SKILL.md'), 'utf8');
    expect(splitFrontmatter(content).metadata).toEqual({ name: 'review', description: 'Review changes' });
    expect(content).toContain('Argument hint: <path>');
    expect(content).toContain('Review $ARGUMENTS.');
    expect(yaml.parse(fs.readFileSync(path.join(converted, 'agents/openai.yaml'), 'utf8')))
      .toEqual({ policy: { allow_implicit_invocation: false } });
    expect(fs.readFileSync(path.join(destination, '.agents/skills/my-skill/SKILL.md'), 'utf8'))
      .toBe(fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf8'));
    const agentRoot = scope === 'user' ? env.CODEX_HOME! : path.join(project, '.codex');
    const native = parse(fs.readFileSync(path.join(agentRoot, 'agents/runner.toml'), 'utf8'));
    expect(native).not.toHaveProperty('model');
    expect(native).not.toHaveProperty('readonly');
    expect(native.developer_instructions).toContain('Report results.');
    expect(native.developer_instructions).toContain('Do not create, edit, delete, or otherwise modify files.');
    expect((await run(args)).stdout).toContain('3 exists');
    expect((await run([...args, '--overwrite'])).stdout).toContain('3 overwritten');
    expect(fs.readFileSync(path.join(converted, 'SKILL.md'), 'utf8')).toBe(content);
    expect(fs.readdirSync(temporary)).toEqual([]);
  });

  it.each(['command', 'agent'])('blocks all writes for invalid %s metadata', async (type) => {
    fs.writeFileSync(type === 'command' ? command : agent, type === 'command'
      ? '---\nallowed-tools: Bash\n---\nReview changes.\n'
      : '---\ndescription: Runner\nreadonly: "true"\n---\nReport results.\n');
    await expect(run([...assets(), '--overwrite'])).rejects.toMatchObject({ code: 1,
      stdout: expect.stringContaining(type === 'command' ? 'allowed-tools' : 'readonly must be a boolean') });
    expect(fs.existsSync(path.join(project, '.agents'))).toBe(false);
    expect(fs.existsSync(path.join(project, '.codex'))).toBe(false);
    expect(fs.readdirSync(temporary)).toEqual([]);
  });

  it('protects a native Skill with the same name until explicitly overwritten', async () => {
    const native = path.join(root, 'review');
    fs.cpSync(skill, native, { recursive: true });
    const args = ['--skill', native, '--command', command];
    await expect(run(args)).rejects.toMatchObject({ code: 1,
      stdout: expect.stringContaining('Different sources share the same asset name') });
    expect(fs.existsSync(path.join(project, '.agents'))).toBe(false);
    expect((await run([...args, '--overwrite'])).stdout).toContain('1 overwritten');
    expect(fs.readFileSync(path.join(project, '.agents/skills/review/SKILL.md'), 'utf8')).toContain('Review $ARGUMENTS.');
  });
});
