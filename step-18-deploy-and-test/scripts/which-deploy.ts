// `npm run deploy` alone. cf would take it as production, so it stops here instead.
console.error("Say where: npm run deploy:staging, or npm run deploy:production (only after staging is checked).");
process.exitCode = 1;
