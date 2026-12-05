import { spawn } from 'node:child_process';

let stopping = false;
let currentChild = null;

process.on('SIGINT', () => {
  stopping = true;
  console.log('\n>>> Stopping loop (Ctrl+C)...');
  if (currentChild) {
    currentChild.kill('SIGINT');
  }
  process.exit(0);
});

function runOnce() {
  return new Promise((resolve) => {
    currentChild = spawn('node', ['src/index.js'], {
      stdio: 'inherit',
      shell: false,
    });
    currentChild.on('exit', (code) => {
      currentChild = null;
      resolve(code);
    });
  });
}

async function main() {
  let run = 1;
  while (!stopping) {
    console.log(`\n========== RUN #${run} ==========`);
    await runOnce();
    if (stopping) break;
    run++;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

main();
