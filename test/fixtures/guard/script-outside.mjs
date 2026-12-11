// Step 5 fixture (not part of npm test): a --script run (like the long tests) that tries an outside
// connection through fetch and catches the error. The runner must fail it.
await fetch('http://guard-fixture.example/').catch(() => {});
console.log('script finished');
