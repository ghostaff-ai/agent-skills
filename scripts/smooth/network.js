#!/usr/bin/env node
/**
 * Stands between the app on an emulator and the test server on this computer: it
 * counts what each step asked for and, for the «slow network» plays, makes every
 * answer arrive late and no faster than a poor connection.
 *
 * The test server is on the same computer and answers at once, so an app whose
 * waits are round trips looks quick on any emulator. The emulator's own `-netdelay`
 * and `-netspeed` shape its Ethernet and cellular interfaces only; the app reaches
 * the server through `adb reverse`, which goes over adb and through neither. So the
 * reversed ports (`reversePorts` in the config) are pointed at this instead, which
 * passes everything on to the real port.
 *
 *   node scripts/smooth/network.js serve --log FILE --ports 54321,9099 [--round-trip MS] [--kbps N]
 *
 * It runs as a process of its own, because measure.js sleeps with its hands full,
 * and ends when the one that started it does. Any protocol passes: it carries
 * bytes. FILE gets one line with the ports it listens on, then one per event:
 * `<ms> r 1` a request, `<ms> u <bytes>` sent by the app, `<ms> d <bytes>` handed to it.
 *
 * A request is an HTTP/1 request line from the app once the server has answered the
 * last one. A connection that speaks anything else (HTTP/2, a socket after its
 * upgrade) counts once, when it opens: its bytes are still counted.
 *
 * Slow means: each direction is held half of `roundTripMs`, a new connection one
 * round trip more (its handshake), and all connections together move at `kbps`
 * each way. One link, like a phone's.
 */
const { spawn: spawnChild } = require('child_process');
const fs = require('fs');
const net = require('net');

const HOST = '127.0.0.1';
/** Small enough that two answers on one link take turns. */
const PIECE = 4096;
const SLOW_KEYS = ['roundTripMs', 'kbps'];

const sleep = (seconds) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);

const isRequestLine = (chunk) => /^[A-Z]{3,9} \S/.test(chunk.subarray(0, 12).toString('latin1'));

/** The config's `network`, as what a slow play does to the wire; null when it only counts. */
const slowOf = (network) => {
  if (!network || !SLOW_KEYS.some((key) => network[key] > 0)) return null;
  return { roundTripMs: network.roundTripMs || 0, kbps: network.kbps || 0 };
};

/**
 * Carries what `from` says to `to`, in order and with its end: late by `holdMs`, and no faster
 * than the link, which every connection shares. `link.free` is when it is next idle.
 */
const carry = (from, to, { holdMs, msPerByte, link, delivered = () => {} }) => {
  const queue = [];
  let timer = null;
  let last = 0;
  const hand = (piece) => {
    if (piece === null) return to.end();
    to.write(piece);
    return delivered(piece.length);
  };
  const drain = () => {
    timer = null;
    while (queue.length && queue[0].at <= Date.now()) hand(queue.shift().piece);
    if (queue.length) timer = setTimeout(drain, queue[0].at - Date.now());
  };
  const push = (piece, extraMs = 0) => {
    const now = Date.now();
    link.free = Math.max(now, link.free) + (piece ? piece.length * msPerByte : 0);
    last = Math.max(last, link.free + holdMs + extraMs);
    if (!queue.length && last <= now) return hand(piece);
    queue.push({ at: last, piece });
    if (!timer) timer = setTimeout(drain, queue[0].at - now);
    return undefined;
  };
  from.on('end', () => push(null));
  return {
    send: (chunk, extraMs) => {
      if (!msPerByte) return push(chunk, extraMs);
      for (let at = 0; at < chunk.length; at += PIECE) push(chunk.subarray(at, at + PIECE), at === 0 ? extraMs : 0);
      return undefined;
    },
    stop: () => clearTimeout(timer),
  };
};

/** One listener per port, each passing on to the same port of this computer. Answers the ports it listens on. */
const serve = async ({ ports, log, roundTripMs = 0, kbps = 0 }) => {
  const fd = fs.openSync(log, 'a');
  const note = (kind, count) => fs.writeSync(fd, `${Date.now()} ${kind} ${count}\n`);
  const holdMs = roundTripMs / 2;
  const msPerByte = kbps > 0 ? 8 / kbps : 0;
  const links = { up: { free: 0 }, down: { free: 0 } };
  const listening = {};
  const servers = await Promise.all(ports.map((port) => new Promise((resolve, reject) => {
    // Half open: an app that has said everything still gets the answer that is on its way, late.
    const server = net.createServer({ allowHalfOpen: true }, (app) => {
      const real = net.connect({ port, host: HOST, allowHalfOpen: true });
      [app, real].forEach((socket) => socket.setNoDelay(true));
      // The server's first word lets the app ask again; a connection's first word is a request whatever it speaks.
      let answered = true;
      let first = true;
      let http = false;
      const up = carry(app, real, { holdMs, msPerByte, link: links.up });
      const down = carry(real, app, { holdMs, msPerByte, link: links.down, delivered: (bytes) => note('d', bytes) });
      app.on('data', (chunk) => {
        note('u', chunk.length);
        if (answered) {
          if (first) http = isRequestLine(chunk);
          if (first || (http && isRequestLine(chunk))) note('r', 1);
          answered = false;
        }
        up.send(chunk, first ? roundTripMs : 0);
        first = false;
      });
      real.on('data', (chunk) => {
        answered = true;
        down.send(chunk, 0);
      });
      const close = () => {
        up.stop();
        down.stop();
        app.destroy();
        real.destroy();
      };
      // An end is carried in its turn; an error or a close without one takes both down.
      app.on('error', close);
      real.on('error', close);
      app.on('close', () => real.writableEnded || close());
      real.on('close', () => app.writableEnded || close());
    });
    server.on('error', reject);
    server.listen(0, HOST, () => {
      listening[port] = server.address().port;
      resolve(server);
    });
  })));
  fs.writeSync(fd, `ports ${JSON.stringify(listening)}\n`);
  return { ports: listening, close: () => servers.forEach((server) => server.close()) };
};

/**
 * Starts it beside this process and waits until it listens. `slow` is `slowOf`'s, or null to count only.
 * Answers where each port is now, and how to stop it.
 */
const startProxy = ({ ports, log, slow }, spawn = spawnChild) => {
  fs.rmSync(log, { force: true });
  const args = [__filename, 'serve', '--log', log, '--ports', ports.join(',')];
  if (slow) args.push('--round-trip', String(slow.roundTripMs), '--kbps', String(slow.kbps));
  // The channel is how it learns that we are gone.
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const stop = () => {
    child.kill();
    child.disconnect?.();
    child.unref?.();
  };
  for (let tries = 0; tries < 50; tries += 1) {
    const said = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').match(/^ports (.+)\n/) : null;
    if (said) return { ports: JSON.parse(said[1]), log, stop };
    sleep(0.1);
  }
  stop();
  throw new Error(`The network proxy did not start listening for ${ports.join(', ')}: see its error above`);
};

/** Per step, what passed between `at` and `until` (this computer's clock, ms): requests, and KB both ways together. */
const countsOf = (log, steps) => {
  const events = log.split('\n').map((line) => line.split(' ')).filter(([at]) => Number(at) > 0)
    .map(([at, kind, count]) => ({ at: Number(at), kind, count: Number(count) }));
  return steps.map(({ at, until }) => {
    const mine = events.filter((event) => event.at >= at && event.at <= until);
    const sum = (...kinds) => mine.filter(({ kind }) => kinds.includes(kind)).reduce((total, { count }) => total + count, 0);
    return { requests: sum('r'), netKb: Math.round(sum('u', 'd') / 1024) };
  });
};

if (require.main === module) {
  const [command, ...argv] = process.argv.slice(2);
  const option = (name) => argv[argv.indexOf(name) + 1];
  if (command !== 'serve' || !argv.includes('--log') || !argv.includes('--ports')) {
    console.error('usage: network.js serve --log FILE --ports 54321,9099 [--round-trip MS] [--kbps N]');
    process.exit(1);
  }
  process.on('disconnect', () => process.exit(0));
  serve({
    ports: option('--ports').split(',').map(Number),
    log: option('--log'),
    roundTripMs: argv.includes('--round-trip') ? Number(option('--round-trip')) : 0,
    kbps: argv.includes('--kbps') ? Number(option('--kbps')) : 0,
  }).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { carry, countsOf, isRequestLine, serve, slowOf, startProxy };
