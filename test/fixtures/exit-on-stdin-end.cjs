// Test preload (NODE_OPTIONS=--require): the process exits by itself when its stdin closes,
// so a test can stop a headless worker it spawned by ending the pipe, without a signal.
process.stdin.on('end', () => process.exit(0));
process.stdin.on('error', () => process.exit(0));
process.stdin.resume();
