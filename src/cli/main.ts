#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hookResponse, parseHook } from '../agents/adapters.js';
import { dataHome, VERSION } from '../core/config.js';
import { parseArgs, type Args } from './args.js';
import { exportCommit, exportPatch } from '../core/export.js';
import { compareTurns } from '../core/compare.js';
import { htmlReport, prReport, sessionOf, sessionReport, withPrSection } from '../core/report.js';
import { formatStats, statsCard, turnStats } from '../core/stats.js';
import { autoClean, compactWorkspaces, diskUsage, prunable, pruneWorkspaces } from '../core/du.js';
import { formatBlame, formatBytes, formatConfigFiles, formatDiskUsage, formatMarks, formatPlan, formatRecoverTarget, formatRestoreResult, formatStatus, formatSteps, formatTime, formatTurns } from '../core/format.js';
import { install, uninstall } from '../agents/install.js';
import { shellArg } from '../core/quote.js';
import { pendingForeignRoots, record } from '../core/recorder.js';
import { changedFiles, runAsTurn } from '../core/run.js';
import { blameFile } from '../core/blame.js';
import { turnWarning } from '../core/warnings.js';
import { applyRestore, findRecoverable, planRestore, redoTarget, undoTarget, type Operation } from '../core/restore.js';
import { Store } from '../core/store.js';
import type { Agent, HookEvent, Turn } from '../core/types.js';

const USAGE = `Turnback ${VERSION} - undo for AI coding agents.
Hooks record turns, including shell changes and untracked/gitignored files.
Snapshots live in ~/.turnback; restore changes files, not the conversation.

Usage:
  turnback <command> [arguments] [options]

Setup:
  install <agent|all>            Install hooks and MCP (user level by default)
  uninstall <agent|all>          Remove Turnback hooks and MCP
  Agents: claude, codex, gemini, cursor, opencode, antigravity

History:
  list                          List recent turns with prompts and changed files
  diff <turn>                   Show a turn's changes as a patch
  steps <turn>                  List the edits and shell commands in a turn
  log <file|folder>              Find turns that changed a path
  search <text>                 Search prompts, commands, and paths
  blame <file> [-L <start>,<end>] Show which turn wrote each line
  compare <turnA> <turnB>        Compare the results of two turns

Restore and checkpoints:
  undo                          Return to before the latest turn
  redo                          Return to before the last restore or undo
  restore <turn|mark|snapshot>   Return to a turn's start or a saved checkpoint
  recover <file|folder>         Find and restore missing or changed files
  mark <label>                  Save a named checkpoint of the workspace
  marks                         List named checkpoints
  Undo, redo, restore, and recover only show a plan unless --yes is given.

Commands, reports, and storage:
  run [--label <text>] -- <command...>  Record any command as an undoable turn
  report [--session <id>] [--html [--out <file>]]  Summarize a session
  report --pr [--base <branch>] [--apply]  Print or add AI provenance to a PR
  stats [--days <n>] [--svg <file>]  Show activity (default: 7 days)
  ui [--port <n>] [--no-open]    Open the read-only timeline in a browser
  export <turn...> [--out <file.patch>]  Export turns as a patch
  export <turn...> --commit [--message <text>]  Commit turns to your Git repo
  status                        Show coverage and failed or skipped snapshots
  du [--prune [--yes] | --compact]  Show or clean storage across workspaces
  gc                            Remove expired turns and pack snapshots
  mcp                           Start the stdio MCP server

Options (where supported):
  --dry-run                     Preview a restore without changing files
  --yes                         Apply a restore or confirm du --prune
  --json                        Print raw data instead of text
  --path <p>                    Restore only this path; repeat for more paths
  --before-step <n>             Restore to just before a step from steps <turn>
  --project                     Install/uninstall in this project's config
  --no-mcp                      Install hooks without MCP
  --help, -h, help              Show this help
  --version, -v, version        Print the installed version

Quick start:
  turnback install codex --project
  turnback list
  turnback undo --dry-run
  turnback undo --yes
  turnback run -- npm run codegen

Commands and all options:
  https://github.com/MFaizR77/turnback/blob/main/guide/COMMANDS.md`;

const CLI = fileURLToPath(import.meta.url);

function output(value: unknown): void {
  process.stdout.write(typeof value === 'string' ? value + '\n' : JSON.stringify(value, null, 2) + '\n');
}

const configFiles = (args: Args, heading: string, files: string[], root: string) =>
  args.flags.has('--json') ? files : formatConfigFiles(heading, files, root);

/** Hook entry point: always answers "allow", whatever happens while recording. */
async function runHook(agent: Agent, eventName?: string): Promise<void> {
  let response = hookResponse(agent, eventName);
  try {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const payload = JSON.parse(raw || '{}');
    response = hookResponse(agent, payload.hook_event_name ?? eventName);
    const event = parseHook(agent, payload, process.cwd(), eventName);
    if (event) {
      const foreign = event.kind === 'turn-end' ? pendingForeignRoots(event) : [];
      record(event);
      if (needsWarm(event)) warmInBackground(event.cwd);
      if (event.kind === 'turn-end') {
        const warning = turnWarning(event, foreign);
        if (warning) response = hookResponse(agent, payload.hook_event_name ?? eventName, warning);
      }
    }
  } catch (e) {
    logHookError(e);
  }
  if (response) process.stdout.write(response + '\n');
}

/** Warm at session start, or at a turn start while the workspace has no snapshot (Antigravity has no session hook). */
function needsWarm(event: HookEvent): boolean {
  if (event.kind === 'session-start') return true;
  return event.kind === 'turn-start' && !new Store(event.cwd).latestRef();
}

function runRestore(store: Store, operation: Operation, args: Args): void {
  const step = args.values.get('--before-step');
  const n = Number(step);
  if (args.flags.has('--before-step') || step !== undefined && (!step.trim() || !Number.isSafeInteger(n) || n < 1)) {
    throw new Error('--before-step must be a step number from turnback steps <turn>');
  }
  const target = operation === 'undo' ? undoTarget(store)
    : operation === 'redo' ? redoTarget(store)
    : step !== undefined && args.positional[0] ? store.stepRef(args.positional[0], n)
    : args.positional[0];
  if (!target) throw new Error(operation === 'restore' ? 'Missing target turn or snapshot' : `Nothing to ${operation}`);
  const paths = args.paths.length ? args.paths : undefined;
  const turnId = step !== undefined ? args.positional[0] ?? '' : target;
  const turn = operation === 'redo' ? undefined : store.findTurn(turnId);
  applyPlan(store, operation, target, paths, planTitle(store, operation, target, args.positional[0], step), args, isAgentTurn(turn));
}

const isAgentTurn = (turn?: Turn) => !!turn && turn.agent !== 'manual';

/** `turnback run [--label <text>] -- <command...>`: record any command as one turn. */
function runCommand(rest: string[]): void {
  let split = rest.indexOf('--');
  if (split < 0) {
    split = 0;
    while (rest[split] === '--label' && rest[split + 1] !== undefined) split += 2;
  }
  const own = parseArgs(rest.slice(0, split));
  const argv = rest.slice(split + (rest[split] === '--' ? 1 : 0));
  if (!argv[0] || argv[0].startsWith('-') || own.flags.has('--label')) {
    process.stderr.write('Usage: turnback run [--label <text>] -- <command...>\n');
    process.exitCode = 2;
    return;
  }
  const cwd = process.cwd();
  const result = runAsTurn(cwd, argv, own.values.get('--label'));
  const summary = changedFiles(cwd, result.turn);
  const lines = [];
  if (result.endError) lines.push(`turnback: the end of this turn was not recorded (${result.endError}); see turnback status.`);
  if (result.unprotected) lines.push(`turnback: the files before this command were not saved (${result.unprotected}); see turnback status.`);
  if (summary) {
    lines.push(`turnback: recorded as turn #${summary.index}: ${summary.files} ${summary.files === 1 ? 'file' : 'files'} changed. Undo with: turnback undo --yes`);
  }
  if (lines.length) process.stderr.write(lines.join('\n') + '\n');
  process.exitCode = result.status;
}

/** Print a restore plan, then apply it when `--yes` is given. */
function applyPlan(store: Store, operation: Operation, target: string, paths: string[] | undefined, title: string, args: Args, agentTurn: boolean): void {
  const plan = planRestore(store, target, paths);
  const json = args.flags.has('--json');
  const dryRun = args.flags.has('--dry-run');
  const yes = args.flags.has('--yes');
  const planData = { target, scope: plan.scope, actions: plan.actions, skippedLarge: plan.skippedLarge };

  if (dryRun || !yes) {
    output(json ? planData : formatPlan(title, plan, false));
    if (!dryRun && !json) output('Use --yes to apply this plan.');
    return;
  }

  if (!json) output(formatPlan(title, plan, true));
  const result = applyRestore(store, target, { paths, token: plan.token, operation });
  if (json) {
    output({
      ...planData,
      applied: result.applied,
      failed: result.failed,
      safety: result.safety,
      ...(agentTurn ? { note: 'Agent conversation context is not restored; tell the agent what changed.' } : {}),
    });
  } else {
    output(formatRestoreResult(result, operation, agentTurn));
  }
  if (result.failed.length) process.exitCode = 1;
}

/** `turn "<prompt>" (<agent>, <time>)`, or the turn ID when it has no prompt. */
function describeTurn(turn: Turn): string {
  const prompt = turn.entries.find(e => e.kind === 'turn-start')?.prompt;
  return `turn ${prompt ? JSON.stringify(prompt) : turn.id} (${turn.agent}, ${formatTime(turn.time)})`;
}

/** First line of a restore plan: what is being undone, named by its prompt when there is one. */
function planTitle(store: Store, operation: Operation, target: string, requested?: string, step?: string): string {
  const describe = (id: string) => {
    const turn = store.findTurn(id);
    return turn && describeTurn(turn);
  };
  if (operation === 'undo') return `Undo ${describe(target) ?? target}`;
  if (operation === 'redo') return 'Redo: return to the files as they were before the last restore';
  if (step !== undefined && requested) return `Restore ${describe(requested) ?? requested} to just before step ${step}`;
  const turn = describe(target);
  if (turn) return `Restore to the start of ${turn}`;
  return store.marks().some(m => m.label === target) ? `Restore to mark ${JSON.stringify(target)}` : `Restore to ${target}`;
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h' || command === 'help') return output(USAGE);
  if (command === 'run') return runCommand(rest);
  const args = parseArgs(rest);

  if (command === '--version' || command === '-v' || command === 'version') return output(VERSION);
  if (command === 'hook') return runHook(args.positional[0] as Agent, args.positional[1]);
  if (command === 'mcp') return (await import('../mcp/server.js')).serveMcp();

  const store = new Store(process.cwd());
  switch (command) {
    case 'warm':
      store.warm();
      store.gcIfDue();
      autoClean();
      return;
    case 'install':
      output(configFiles(args, 'Installed Turnback in',
        install(args.positional[0] ?? 'all', args.flags.has('--project'), store.root, CLI, !args.flags.has('--no-mcp')), store.root));
      warmInBackground(store.root);
      return;
    case 'uninstall':
      output(configFiles(args, 'Removed Turnback from', uninstall(args.positional[0] ?? 'all', args.flags.has('--project'), store.root), store.root));
      return;
    case 'list': {
      const turns = store.turns().map(t => store.summarize(t));
      output(args.flags.has('--json') ? turns : formatTurns(turns));
      return;
    }
    case 'status':
      output(args.flags.has('--json') ? store.status() : formatStatus(store.status()));
      return;
    case 'gc':
      output(store.gc({ compact: true }));
      return;
    case 'du':
      return diskUsageCommand(args);
    case 'steps': {
      const id = args.positional[0];
      if (!id) throw new Error('Missing turn id');
      const steps = store.steps(id);
      output(args.flags.has('--json') ? steps : formatSteps(steps));
      return;
    }
    case 'log': {
      const target = args.positional[0];
      if (!target) throw new Error('Missing file or folder');
      const history = store.fileHistory(path.resolve(target));
      if (args.flags.has('--json')) output(history);
      else output(history.length ? formatTurns(history) : `No recorded turn changed ${target}.`);
      return;
    }
    case 'mark': {
      const mark = store.mark(args.positional.join(' '));
      output(`Marked ${JSON.stringify(mark.label)} (${mark.ref}). Restore it with: turnback restore ${shellArg(mark.label)} --dry-run`);
      return;
    }
    case 'marks': {
      const marks = store.marks();
      output(args.flags.has('--json') ? marks : formatMarks(marks));
      return;
    }
    case 'ui': {
      const value = args.values.get('--port');
      const port = Number(value ?? 0);
      if (args.flags.has('--port') || value !== undefined && !value.trim() || !Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error('--port must be a whole number from 0 to 65535');
      }
      const { startUi } = await import('../ui/server.js');
      const ui = await startUi(store, port);
      output(`Turnback UI: ${ui.url}\nRead-only. Press Ctrl+C to stop.`);
      if (!args.flags.has('--no-open')) openBrowser(ui.url);
      return;
    }
    case 'export': {
      const ids = args.positional;
      if (args.flags.has('--commit')) {
        const result = exportCommit(store, ids, args.values.get('--message'));
        const skipped = result.ignored.length ? ` Skipped ignored: ${result.ignored.join(', ')}.` : '';
        output(`Committed ${result.paths.length} files as ${result.commit.slice(0, 12)}.${skipped}`);
        return;
      }
      const patch = exportPatch(store, ids);
      const out = args.values.get('--out');
      if (out) {
        writeFileSync(path.resolve(out), patch);
        output(`Wrote ${out}. Apply it with: git apply ${shellArg(out) ?? out}`);
      } else process.stdout.write(patch);
      return;
    }
    case 'search': {
      const turns = store.searchTurns(args.positional.join(' '));
      if (args.flags.has('--json')) output(turns);
      else output(turns.length ? formatTurns(turns) : 'No matching turns.');
      return;
    }
    case 'compare': {
      const [a, b] = args.positional;
      if (!a || !b) throw new Error('Usage: turnback compare <turnA> <turnB>');
      const c = compareTurns(store, a, b);
      if (args.flags.has('--json')) return output(c);
      output([
        `A: ${c.a}`, `B: ${c.b}`,
        `Only A: ${c.onlyA.join(', ') || '-'}`, `Only B: ${c.onlyB.join(', ') || '-'}`,
        `Both, different: ${c.both.join(', ') || '-'}`, `Both, same: ${c.same.join(', ') || '-'}`,
        '', c.patch,
      ].join('\n'));
      return;
    }
    case 'blame': {
      const file = args.positional[0];
      if (!file) throw new Error('Missing file or folder');
      let lines = blameFile(store, path.resolve(file));
      const range = args.values.get('-L');
      if (range !== undefined) {
        const m = /^(\d+),(\d+)$/.exec(range);
        if (!m || Number(m[1]) < 1 || Number(m[1]) > Number(m[2])) throw new Error('-L needs <start>,<end> with 1 ≤ start ≤ end');
        if (lines.length && Number(m[1]) > lines.length) throw new Error(`${file} has ${lines.length} ${lines.length === 1 ? 'line' : 'lines'}`);
        lines = lines.filter(l => l.line >= Number(m[1]) && l.line <= Number(m[2]));
      }
      if (args.flags.has('--json')) {
        output(lines.map(({ turn, ...l }) => ({ ...l, turn: turn && { id: turn.id, agent: turn.agent, time: turn.time, prompt: turn.prompt } })));
        return;
      }
      output(formatBlame(lines, new Map(store.turns().map((t, i) => [t.id, i + 1]))));
      return;
    }
    case 'stats': {
      const days = Number(args.values.get('--days') ?? 7);
      if (!Number.isInteger(days) || days < 1) throw new Error('--days must be a whole number of days, 1 or more');
      const stats = turnStats(store, days);
      const svg = args.values.get('--svg');
      if (svg) {
        writeFileSync(svg, statsCard(stats));
        output(`Wrote ${svg}. Open it in a browser to share a screenshot.`);
        return;
      }
      output(args.flags.has('--json') ? stats : formatStats(stats));
      return;
    }
    case 'report': {
      if (args.flags.has('--pr')) return prReportCommand(store, args);
      const session = args.values.get('--session');
      if (!args.flags.has('--html')) return output(sessionReport(store, session));
      const html = htmlReport(store, session);
      const id = session ?? sessionOf(store.turns()[0].id);
      const out = args.values.get('--out') ?? `turnback-report-${id.replace(/[^\w.-]+/g, '_')}.html`;
      writeFileSync(path.resolve(out), html);
      output(`Wrote ${out}`);
      return;
    }
    case 'diff': {
      const id = args.positional[0];
      if (!id) throw new Error('Missing turn id');
      output(store.turnDiff(id, true).diff);
      return;
    }
    case 'restore':
    case 'undo':
    case 'redo':
      runRestore(store, command, args);
      return;
    case 'recover': {
      const file = args.positional[0];
      if (!file) throw new Error('Missing file or folder');
      const abs = path.resolve(file);
      const found = findRecoverable(store, abs);
      if (!found) {
        output(`No snapshot has a version of ${file} that differs from the file on disk.`);
        process.exitCode = 1;
        return;
      }
      const mark = store.marks().find(m => m.ref === found.ref);
      const before = found.entry.kind === 'baseline' ? 'just before ' : '';
      const from = found.turn ? `${before}${describeTurn(found.turn)}`
        : mark ? `mark ${JSON.stringify(mark.label)}`
        : `the snapshot of ${formatTime(found.entry.time)}`;
      const what = formatRecoverTarget(store.workspace.relative(abs)!, found.paths);
      applyPlan(store, 'restore', found.ref, found.paths.map(rel => store.workspace.abs(rel)), `Recover ${what} from ${from}`, args, isAgentTurn(found.turn));
      return;
    }
    default:
      output(USAGE);
      process.exitCode = 2;
  }
}

/** `turnback report --pr [--base <branch>] [--apply]`: provenance section for this branch's pull request. */
function prReportCommand(store: Store, args: Args): void {
  const base = args.values.get('--base') ?? defaultBase(store.root);
  const section = prReport(store, base);
  if (!args.flags.has('--apply')) return output(section.trimEnd());
  const body = gh(store.root, ['pr', 'view', '--json', 'body', '--jq', '.body']).replace(/\n$/, '');
  gh(store.root, ['pr', 'edit', '--body-file', '-'], withPrSection(body, section));
  output('Updated the pull request description with the AI provenance section.');
}

/** The remote's default branch (such as `origin/main`), or `main`. */
function defaultBase(root: string): string {
  const r = spawnSync('git', ['-C', root, 'rev-parse', '--abbrev-ref', 'origin/HEAD'], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : 'main';
}

/** Run the GitHub CLI. TURNBACK_GH_SCRIPT runs a Node script in its place, for tests. */
function gh(cwd: string, args: string[], input?: string): string {
  const script = process.env.TURNBACK_GH_SCRIPT;
  const r = script
    ? spawnSync(process.execPath, [script, ...args], { cwd, input, encoding: 'utf8', windowsHide: true })
    : spawnSync('gh', args, { cwd, input, encoding: 'utf8', windowsHide: true });
  if (r.error) throw new Error('--apply needs the GitHub CLI (gh): https://cli.github.com');
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')}: ${(r.stderr || '').trim()}`);
  return r.stdout;
}

/** `turnback du [--json] [--prune [--yes] | --compact]`: Turnback's data for every workspace. */
function diskUsageCommand(args: Args): void {
  const list = diskUsage();
  const candidates = prunable(list);
  if (args.flags.has('--compact')) {
    const { packed, before, after } = compactWorkspaces(list);
    output(`Packed ${packed} ${packed === 1 ? 'workspace' : 'workspaces'}: ${formatBytes(before)} → ${formatBytes(after)}.`);
    return;
  }
  if (args.flags.has('--prune')) {
    const bytes = formatBytes(candidates.reduce((n, u) => n + u.bytes, 0));
    const count = `${candidates.length} ${candidates.length === 1 ? 'workspace' : 'workspaces'}`;
    if (!candidates.length) return output('Nothing to remove: every workspace still exists or was used in the last 30 days.');
    if (!args.flags.has('--yes')) {
      output([`Would remove the data of ${count} (${bytes}):`,
        ...candidates.map(u => `  ${u.root ? `${u.root} (no longer exists)` : `${u.dir} (unknown workspace, last used ${u.lastActivity?.slice(0, 10) ?? 'never'})`}`),
        `Use --yes to remove ${candidates.length === 1 ? 'it' : 'them'}.`].join('\n'));
      return;
    }
    const { removed, bytes: freed } = pruneWorkspaces(candidates);
    output(`Removed the data of ${removed} ${removed === 1 ? 'workspace' : 'workspaces'} (${formatBytes(freed)}).`);
    return;
  }
  output(args.flags.has('--json') ? list : formatDiskUsage(dataHome(), list, candidates));
}

function warmInBackground(cwd: string): void {
  spawn(process.execPath, [CLI, 'warm'], { cwd, detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref();
}

/** Open a URL in the default browser; if that fails, the user opens the printed URL by hand. */
function openBrowser(url: string): void {
  const [command, argv, verbatim] = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '""', url], true]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url], false];
  spawn(command, argv, { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: verbatim }).on('error', () => {}).unref();
}

function logHookError(error: unknown): void {
  try {
    const dir = path.join(dataHome(), 'logs');
    mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    appendFileSync(path.join(dir, `${now.slice(0, 10)}.log`), `${now} ${String(error)}\n`);
  } catch { /* hooks stay fail-open */ }
}

// A reader such as head can finish before stdout drains.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE') throw error;
});

main().catch(e => {
  process.stderr.write(String(e instanceof Error ? e.message : e) + '\n');
  process.exitCode = 2;
});
