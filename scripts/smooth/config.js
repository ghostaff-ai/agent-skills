/**
 * .agents/smooth.config.json of the repo the command runs in: its app, how to
 * sign in, and the flows. The format is in skills/smooth-app/SKILL.md.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const CONFIG = '.agents/smooth.config.json';
const ACTIONS = ['launch', 'tap', 'link', 'key', 'scroll'];

/** From the working directory, never from this file: consumers run it through a symlink into a copy. */
const repoRoot = (cwd = process.cwd()) =>
  execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }).trim();

/** Everything that would make a flow impossible to play, in words; empty when it is fine. */
const problemsOf = (config, root) => {
  const problems = [];
  const need = (ok, text) => ok || problems.push(text);
  need(/^[\w.]+$/.test(config.package || ''), 'package: the Android package of the build to measure');
  need(config.commands?.build && config.commands?.device, 'commands: `build` and `device`, what an agent types for each');
  need(config.pages && fs.existsSync(path.join(root, config.pages)), 'pages: an existing folder with one page per flow');
  if (config.login) {
    need(config.login.signedOut, 'login.signedOut: a testID only the sign-in screen shows');
    need(config.login.flow && fs.existsSync(path.join(root, config.login.flow)), `login.flow: ${config.login.flow} does not exist`);
  }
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
      const kinds = Object.keys(step.do || {});
      need(/^[a-z0-9-]+$/.test(step.name || ''), `${name}/${step.name}: a step's name is lowercase letters, digits and dashes`);
      need(kinds.length === 1 && ACTIONS.includes(kinds[0]), `${name}/${step.name}: one of ${ACTIONS.join(', ')}`);
      need(step.seconds > 0, `${name}/${step.name}: seconds to record`);
    }
    for (const file of flow.code || []) need(fs.existsSync(path.join(root, file)), `${name}: ${file} does not exist`);
  }
  return problems;
};

const loadConfig = (root = repoRoot()) => {
  const config = JSON.parse(fs.readFileSync(path.join(root, CONFIG), 'utf8'));
  const problems = problemsOf(config, root);
  if (problems.length) throw new Error(`${CONFIG}:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
  return config;
};

module.exports = { loadConfig, problemsOf, repoRoot };
