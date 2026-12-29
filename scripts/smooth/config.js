/**
 * What the smooth-app tools play, in the repo the command runs in:
 * .agents/smooth.config.json (its app, how to sign in, its commands) and its
 * flows, each either under `flows` there or a file of its own in .agents/smooth/,
 * so two passes never edit the same one. The format is in README.md, «Smoothness passes».
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const CONFIG = '.agents/smooth.config.json';
const FLOWS = '.agents/smooth';
const ACTIONS = ['launch', 'tap', 'link', 'key', 'scroll', 'swipe'];

/** From the working directory, never from this file: consumers run it through a symlink into a copy. */
const repoRoot = (cwd = process.cwd()) =>
  execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }).trim();

const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** The flows written in the config and the ones with a file of their own, and the names that are in both. */
const flowsOf = (config, root) => {
  const dir = path.join(root, FLOWS);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((file) => file.endsWith('.json')).sort() : [];
  const own = Object.fromEntries(files.map((file) => [path.basename(file, '.json'), read(path.join(dir, file))]));
  const twice = Object.keys(own).filter((name) => name in (config.flows || {}));
  return { flows: { ...config.flows, ...own }, twice };
};

const actionProblem = (written) => {
  const { ios, ...action } = written || {};
  if (ios) {
    const problem = actionProblem(ios);
    if (problem) return `ios: ${problem}`;
  }
  const kinds = Object.keys(action);
  if (kinds.length !== 1 || !ACTIONS.includes(kinds[0])) return `one of ${ACTIONS.join(', ')}`;
  if (kinds[0] === 'scroll' && !(Number.isInteger(action.scroll) && action.scroll !== 0)) return 'scroll: how many times, negative to go up';
  if (kinds[0] === 'swipe' && !(action.swipe?.on && action.swipe?.times > 0)) return 'swipe: { "on": a testID, "times": n }';
  return null;
};

/** Everything that would make a flow impossible to play, in words; empty when it is fine. */
const problemsOf = (config, root, twice = []) => {
  const problems = [];
  const need = (ok, text) => ok || problems.push(text);
  need(/^[\w.]+$/.test(config.package || ''), 'package: the Android package of the build to measure');
  need(config.commands?.build && config.commands?.device, 'commands: `build` and `device`, what an agent types for each');
  need(config.pages && fs.existsSync(path.join(root, config.pages)), 'pages: an existing folder with one page per flow');
  if (config.login) {
    need(config.login.flow && fs.existsSync(path.join(root, config.login.flow)), `login.flow: ${config.login.flow} does not exist`);
  }
  need(!config.ready || config.ready.match, 'ready.match: the text of the log line a screen writes when it has its content');
  need(!config.where || config.where.command, 'where.command: what prints, as JSON, how long each screen made people wait');
  if (config.network) {
    need(config.reversePorts?.length > 0, 'network: it stands in front of `reversePorts`, and there are none');
    need(['roundTripMs', 'kbps'].every((key) => config.network[key] === undefined || config.network[key] >= 0), 'network: roundTripMs and kbps are numbers, either left out when the network is only counted');
  }
  need(config.memory?.floorMb === undefined || (Number.isFinite(config.memory.floorMb) && config.memory.floorMb >= 0), 'memory.floorMb: the MB of available memory under which a measurement stops, 0 for never');
  need(!config.ios || config.ios.install, 'ios.install: what puts the app, with this checkout\'s JavaScript, on a Simulator');
  twice.forEach((name) => problems.push(`${name}: in the config's flows and in ${FLOWS}/${name}.json, keep one`));
  const flows = Object.entries(config.flows || {});
  need(flows.length > 0, 'flows: none');
  for (const [name, flow] of flows) {
    need(/^[a-z0-9-]+$/.test(name), `${name}: a flow's name is lowercase letters, digits and dashes`);
    need(flow.open?.length > 0 && flow.open.every((step) => step.waitFor), `${name}: open needs a waitFor testID`);
    need(!config.login || flow.as, `${name}: as, the values the sign-in flow takes`);
    const steps = flow.steps || [];
    need(steps.length > 0, `${name}: no steps`);
    need(new Set(steps.map((step) => step.name)).size === steps.length, `${name}: two steps share a name`);
    for (const step of steps) {
      need(/^[a-z0-9-]+$/.test(step.name || ''), `${name}/${step.name}: a step's name is lowercase letters, digits and dashes`);
      const problem = actionProblem(step.do);
      need(!problem, `${name}/${step.name}: ${problem}`);
      need(step.seconds > 0, `${name}/${step.name}: seconds to record`);
    }
    for (const file of flow.code || []) need(fs.existsSync(path.join(root, file)), `${name}: ${file} does not exist`);
  }
  return problems;
};

const loadConfig = (root = repoRoot()) => {
  const written = read(path.join(root, CONFIG));
  const { flows, twice } = flowsOf(written, root);
  const config = { ...written, flows };
  const problems = problemsOf(config, root, twice);
  if (problems.length) throw new Error(`${CONFIG}:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
  return config;
};

module.exports = { loadConfig, problemsOf, repoRoot };
